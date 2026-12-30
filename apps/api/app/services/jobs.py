from __future__ import annotations

import asyncio
import base64
import uuid
from datetime import UTC, datetime
from typing import Any

from celery.result import AsyncResult
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetKind,
    CanvasGraph,
    CanvasNodeType,
    EffectChainNode,
    LineTake,
    MediaAsset,
    PluginCapability,
    ScriptIR,
    TimelineJSON,
    TrackType,
    TTSRequest,
)
from vox_media_worker import celery_app, ingest_audio_asset, render_timeline

from ..agents.qa_agent import run_broadcast_qa_agent
from ..models.tables import AsyncJobRow, EpisodeRow, MediaAssetRow, PluginConfigRow, RenderJobRow
from ..plugins.pipeline import PluginPipelineService, persist_media_asset_row, pull_audio_bytes
from ..plugins.registry import PluginRegistryService
from .canvas_compiler import ensure_script_line, strip_prompt_directive
from .daw_export import export_daw_bundle_zip
from .embeddings import search_media_semantic
from .media_tagging import build_asset_content_tags, build_human_asset_name
from .storage import StorageBackend


def _utc_now() -> datetime:
    return datetime.now(UTC)


def job_row_to_dto(row: AsyncJobRow) -> dict[str, Any]:
    return {
        "job_id": row.job_id,
        "job_type": row.job_type,
        "celery_task_id": row.celery_task_id,
        "project_id": row.project_id,
        "episode_id": row.episode_id,
        "status": row.status,
        "progress_pct": row.progress_pct,
        "message": row.message,
        "result": dict(row.result_json or {}),
        "error_message": row.error_message,
        "created_by": row.created_by,
        "poll_url": f"/api/v1/jobs/{row.job_id}",
        "events_url": f"/api/v1/jobs/{row.job_id}/events",
        "created_at": row.created_at.isoformat(),
        "updated_at": row.updated_at.isoformat(),
    }


async def _collect_external_fx_configs(
    session: AsyncSession,
    timeline: TimelineJSON,
    registry: PluginRegistryService,
) -> dict[str, dict[str, Any]]:
    ids: set[str] = set()
    for track in timeline.tracks:
        for node in track.effect_chain:
            if node.plugin_id:
                ids.add(node.plugin_id)
        for clip in track.clips:
            for node in clip.effect_chain:
                if node.plugin_id:
                    ids.add(node.plugin_id)
    out: dict[str, dict[str, Any]] = {}
    for pid in ids:
        row = await session.get(PluginConfigRow, pid)
        if row is not None:
            out[pid] = {
                "provider_type": row.provider_type,
                "endpoint_url": row.endpoint_url,
                "api_key": registry.decrypt_api_key(row),
                "auth_header": row.auth_header,
                "timeout_s": row.timeout_s,
            }
    return out


class AsyncJobService:
    """Unified job orchestrator dispatching CPU media jobs to Celery (or background tasks in tests)."""

    def __init__(self, app_state: Any) -> None:
        self.app_state = app_state
        self._bg_tasks: set[asyncio.Task[Any]] = set()

    def _track_task(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def create_job(
        self,
        session: AsyncSession,
        *,
        job_type: str,
        project_id: str | None = None,
        episode_id: str | None = None,
        created_by: str | None = None,
        message: str = "任务已入队",
    ) -> AsyncJobRow:
        now = _utc_now()
        row = AsyncJobRow(
            job_id=f"job-{uuid.uuid4().hex[:12]}",
            job_type=job_type,
            project_id=project_id,
            episode_id=episode_id,
            status="queued",
            progress_pct=0,
            message=message,
            result_json={},
            created_by=created_by,
            created_at=now,
            updated_at=now,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row

    async def update_job(
        self,
        job_id: str,
        *,
        status: str | None = None,
        progress_pct: int | None = None,
        message: str | None = None,
        result: dict[str, Any] | None = None,
        error_message: str | None = None,
    ) -> None:
        async with self.app_state.session_factory() as session:
            row = await session.get(AsyncJobRow, job_id)
            if row is None:
                return
            if status is not None:
                row.status = status
            if progress_pct is not None:
                row.progress_pct = max(0, min(100, progress_pct))
            if message is not None:
                row.message = message
            if result is not None:
                row.result_json = dict(result)
            if error_message is not None:
                row.error_message = error_message
            row.updated_at = _utc_now()
            session.add(row)
            await session.commit()

    async def sync_celery_job(self, session: AsyncSession, row: AsyncJobRow) -> AsyncJobRow:
        """Poll Celery AsyncResult and finalize DB rows idempotently when worker finishes."""
        if not row.celery_task_id or row.status in {"succeeded", "failed"}:
            return row

        ar = AsyncResult(row.celery_task_id, app=celery_app)
        state = ar.state

        if state == "PROGRESS":
            meta = ar.info if isinstance(ar.info, dict) else {}
            row.status = "running"
            row.progress_pct = int(meta.get("progress_pct", max(row.progress_pct, 15)))
            row.message = str(meta.get("message", "Worker 处理中"))
            row.updated_at = _utc_now()
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return row

        if state == "STARTED":
            row.status = "running"
            row.progress_pct = max(row.progress_pct, 10)
            row.message = "media-worker 已开始执行"
            row.updated_at = _utc_now()
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return row

        if state == "SUCCESS":
            res = ar.result if isinstance(ar.result, dict) else {}
            if row.job_type == "render_timeline" and "media_asset" in res:
                media = MediaAsset.model_validate(res["media_asset"])
                existing_asset = await session.get(MediaAssetRow, media.media_asset_id)
                if existing_asset is None:
                    await persist_media_asset_row(session, media)
                render_id = (row.result_json or {}).get("render_id")
                if render_id:
                    rjob = await session.get(RenderJobRow, render_id)
                    if rjob is not None:
                        rjob.status = "succeeded"
                        rjob.output_media_asset_id = media.media_asset_id
                        rjob.report_json = dict(res.get("report") or {})
                        rjob.updated_at = _utc_now()
                        session.add(rjob)
                merged = {
                    **(row.result_json or {}),
                    **res,
                    "wav_download_path": f"/api/v1/media/{media.media_asset_id}/download?format=wav",
                    "opus_download_path": (
                        f"/api/v1/media/{media.media_asset_id}/download?format=opus"
                        if media.preview_s3_key
                        else None
                    ),
                }
                row.result_json = merged
            else:
                row.result_json = {**(row.result_json or {}), **res}

            row.status = "succeeded"
            row.progress_pct = 100
            row.message = "任务已完成"
            row.updated_at = _utc_now()
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return row

        if state == "FAILURE":
            row.status = "failed"
            row.error_message = str(ar.info)
            row.message = "任务执行失败"
            row.updated_at = _utc_now()
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return row

        return row

    async def dispatch_render_job(
        self,
        session: AsyncSession,
        *,
        timeline: TimelineJSON,
        asset_keys: dict[str, str],
        project_id: str | None,
        output_name: str,
        isolate_dsp: bool = False,
        skip_loudness_norm: bool = False,
        created_by: str | None = None,
    ) -> dict[str, Any]:
        render_id = f"rnd-{uuid.uuid4().hex[:12]}"
        output_asset_id = f"asset-{uuid.uuid4().hex[:12]}"
        now = _utc_now()

        render_row = RenderJobRow(
            render_id=render_id,
            episode_id=timeline.episode_id,
            project_id=project_id,
            loudness_preset=timeline.loudness_preset.value,
            status="queued",
            created_at=now,
            updated_at=now,
        )
        session.add(render_row)

        job = await self.create_job(
            session,
            job_type="render_timeline",
            project_id=project_id,
            episode_id=timeline.episode_id,
            created_by=created_by,
            message="已投递混音渲染任务",
        )
        job.result_json = {"render_id": render_id, "output_asset_id": output_asset_id}

        settings = self.app_state.settings
        registry: PluginRegistryService = self.app_state.plugin_registry
        if settings.celery_broker_enabled:
            fx_configs = await _collect_external_fx_configs(session, timeline, registry)
            ar = celery_app.send_task(
                "vox_media_worker.render_timeline",
                kwargs={
                    "timeline_dict": timeline.model_dump(mode="json"),
                    "asset_s3_keys": asset_keys,
                    "output_asset_id": output_asset_id,
                    "output_name": output_name,
                    "project_id": project_id,
                    "isolate_dsp": isolate_dsp,
                    "skip_loudness_norm": skip_loudness_norm,
                    "external_fx_configs": fx_configs,
                },
            )
            job.celery_task_id = ar.id
            job.message = "已投递至 Celery media-worker 队列"
            session.add(job)
            await session.commit()
            await session.refresh(job)
            return job_row_to_dto(job)

        session.add(job)
        await session.commit()
        await session.refresh(job)

        async def _bg() -> None:
            storage: StorageBackend = self.app_state.storage
            await self.update_job(job.job_id, status="running", progress_pct=10, message="正在初始化混音引擎")
            try:
                async with self.app_state.session_factory() as s:
                    async def _loader(aid: str) -> bytes:
                        return await storage.download_bytes(asset_keys[aid])

                    async def _fx_resolver(node: EffectChainNode, in_wav: bytes, sr: int) -> bytes:
                        _, fx_res = await registry.invoke(
                            session=s,
                            capability=PluginCapability.AUDIO_FX,
                            payload={
                                "effect_name": node.effect_name,
                                "audio_b64": base64.b64encode(in_wav).decode("ascii"),
                                "parameters": dict(node.parameters),
                                "raw_state_b64": node.raw_state_b64,
                                "sample_rate": sr,
                            },
                            plugin_id=node.plugin_id,
                            project_id=project_id,
                        )
                        return await pull_audio_bytes(
                            audio_url=fx_res.get("output_audio_url"),
                            audio_b64=fx_res.get("output_audio_b64"),
                            allow_private_urls=settings.allow_private_plugin_urls,
                            allowed_hosts=settings.ssrf_allowlist(),
                        )

                    wav_bytes, report = await render_timeline(
                        timeline,
                        _loader,
                        external_fx_resolver=_fx_resolver,
                        isolate_dsp=isolate_dsp,
                        skip_loudness_norm=skip_loudness_norm,
                    )
                    media = await ingest_audio_asset(
                        wav_bytes,
                        storage,
                        asset_id=output_asset_id,
                        name=output_name,
                        kind=AssetKind.EXPORT_MASTER,
                        project_id=project_id,
                        input_ext=".wav",
                    )
                    await persist_media_asset_row(s, media)
                    rjob = await s.get(RenderJobRow, render_id)
                    if rjob is not None:
                        rjob.status = "succeeded"
                        rjob.output_media_asset_id = media.media_asset_id
                        rjob.report_json = report.model_dump(mode="json")
                        rjob.updated_at = _utc_now()
                        s.add(rjob)
                        await s.commit()

                await self.update_job(
                    job.job_id,
                    status="succeeded",
                    progress_pct=100,
                    message="广播级成片渲染完成",
                    result={
                        "render_id": render_id,
                        "media_asset": media.model_dump(mode="json"),
                        "report": report.model_dump(mode="json"),
                    },
                )
            except Exception as exc:
                await self.update_job(
                    job.job_id,
                    status="failed",
                    message="混音渲染失败",
                    error_message=str(exc),
                )

        self._track_task(_bg())
        return job_row_to_dto(job)

    async def dispatch_export_daw_job(
        self,
        session: AsyncSession,
        *,
        timeline: TimelineJSON,
        asset_keys: dict[str, str],
        project_title: str,
        project_id: str | None,
        formats: list[str],
        created_by: str | None = None,
    ) -> dict[str, Any]:
        job = await self.create_job(
            session,
            job_type="export_daw",
            project_id=project_id,
            episode_id=timeline.episode_id,
            created_by=created_by,
            message="已投递 DAW 工程打包任务",
        )
        settings = self.app_state.settings
        if settings.celery_broker_enabled:
            ar = celery_app.send_task(
                "vox_media_worker.export_daw",
                kwargs={
                    "timeline_dict": timeline.model_dump(mode="json"),
                    "asset_s3_keys": asset_keys,
                    "project_title": project_title,
                    "project_id": project_id,
                    "formats": formats,
                },
            )
            job.celery_task_id = ar.id
            job.message = "已投递至 Celery media-worker 队列"
            session.add(job)
            await session.commit()
            await session.refresh(job)
            return job_row_to_dto(job)

        async def _bg() -> None:
            storage: StorageBackend = self.app_state.storage
            await self.update_job(job.job_id, status="running", progress_pct=20, message="正在打包分轨与工程文件")
            try:
                async def _loader(aid: str) -> bytes:
                    return await storage.download_bytes(asset_keys[aid])

                fmts = {f.lower() for f in formats}
                zip_bytes, rpp_text, sesx_text = await export_daw_bundle_zip(
                    timeline,
                    _loader,
                    project_title=project_title,
                    include_rpp="rpp" in fmts,
                    include_sesx="sesx" in fmts,
                )
                export_id = f"daw-{uuid.uuid4().hex[:12]}"
                prefix = f"projects/{project_id}/exports/{export_id}" if project_id else f"exports/{export_id}"
                zip_key = f"{prefix}/bundle.zip"
                await storage.upload_bytes(zip_key, zip_bytes, content_type="application/zip")
                rpp_key = None
                if rpp_text is not None:
                    rpp_key = f"{prefix}/project.rpp"
                    await storage.upload_bytes(rpp_key, rpp_text.encode("utf-8"), content_type="text/plain")
                sesx_key = None
                if sesx_text is not None:
                    sesx_key = f"{prefix}/project.sesx"
                    await storage.upload_bytes(sesx_key, sesx_text.encode("utf-8"), content_type="application/xml")

                await self.update_job(
                    job.job_id,
                    status="succeeded",
                    progress_pct=100,
                    message="DAW 工程包导出完成",
                    result={
                        "export_id": export_id,
                        "zip_s3_key": zip_key,
                        "zip_download_path": f"/api/v1/render/download/{zip_key}",
                        "rpp_s3_key": rpp_key,
                        "rpp_download_path": f"/api/v1/render/download/{rpp_key}" if rpp_key else None,
                        "sesx_s3_key": sesx_key,
                        "sesx_download_path": f"/api/v1/render/download/{sesx_key}" if sesx_key else None,
                    },
                )
            except Exception as exc:
                await self.update_job(job.job_id, status="failed", message="DAW 导出失败", error_message=str(exc))

        self._track_task(_bg())
        return job_row_to_dto(job)

    async def dispatch_batch_tts_job(
        self,
        session: AsyncSession,
        *,
        episode_id: str,
        project_id: str,
        only_missing: bool,
        tts_plugin_id: str | None,
        run_asr_qa: bool,
        asr_plugin_id: str | None,
        created_by: str | None = None,
    ) -> dict[str, Any]:
        from ..routers.script import _synthesize_single_line

        job = await self.create_job(
            session,
            job_type="batch_tts",
            project_id=project_id,
            episode_id=episode_id,
            created_by=created_by,
            message="已投递批量 TTS 合成任务",
        )

        async def _bg() -> None:
            pipeline: PluginPipelineService = self.app_state.plugin_pipeline
            await self.update_job(job.job_id, status="running", progress_pct=5, message="准备批量合成台词")
            try:
                async with self.app_state.session_factory() as s:
                    ep = await s.get(EpisodeRow, episode_id)
                    if ep is None:
                        raise ValueError(f"Episode '{episode_id}' not found")
                    ir = (
                        ScriptIR.model_validate(ep.script_ir_json)
                        if ep.script_ir_json
                        else ScriptIR(episode_id=episode_id)
                    )
                    targets = [
                        line
                        for scene in ir.scenes
                        for line in scene.lines
                        if not (only_missing and line.active_take_id)
                    ]
                    total = max(1, len(targets))
                    count = 0
                    for idx, line in enumerate(targets, start=1):
                        await _synthesize_single_line(
                            s,
                            pipeline,
                            ep,
                            ir,
                            line,
                            tts_plugin_id=tts_plugin_id,
                            run_asr_qa=run_asr_qa,
                            asr_plugin_id=asr_plugin_id,
                        )
                        count += 1
                        pct = 5 + int((idx / total) * 90)
                        await self.update_job(
                            job.job_id,
                            status="running",
                            progress_pct=pct,
                            message=f"正在合成台词 ({idx}/{len(targets)})",
                        )
                    ep.script_ir_json = dict(ir.model_dump(mode="json"))
                    ep.updated_at = _utc_now()
                    s.add(ep)
                    await s.commit()

                await self.update_job(
                    job.job_id,
                    status="succeeded",
                    progress_pct=100,
                    message=f"批量合成完成（共 {count} 句）",
                    result={
                        "synthesized_count": count,
                        "script_ir": ir.model_dump(mode="json"),
                    },
                )
            except Exception as exc:
                await self.update_job(job.job_id, status="failed", message="批量合成失败", error_message=str(exc))

        self._track_task(_bg())
        return job_row_to_dto(job)

    async def dispatch_qa_job(
        self,
        session: AsyncSession,
        *,
        episode_id: str,
        project_id: str,
        asr_plugin_id: str | None,
        measure_loudness: bool,
        force_recheck_asr: bool,
        check_raw_mix: bool,
        created_by: str | None = None,
    ) -> dict[str, Any]:
        job = await self.create_job(
            session,
            job_type="qa_report",
            project_id=project_id,
            episode_id=episode_id,
            created_by=created_by,
            message="已投递全剧广播质检任务",
        )

        async def _bg() -> None:
            registry: PluginRegistryService = self.app_state.plugin_registry
            storage: StorageBackend = self.app_state.storage
            await self.update_job(job.job_id, status="running", progress_pct=20, message="正在执行 ASR 与响度质检")
            try:
                async with self.app_state.session_factory() as s:
                    report = await run_broadcast_qa_agent(
                        s,
                        registry,
                        storage,
                        episode_id,
                        asr_plugin_id=asr_plugin_id,
                        measure_loudness=measure_loudness,
                        force_recheck_asr=force_recheck_asr,
                        check_raw_mix=check_raw_mix,
                    )
                await self.update_job(
                    job.job_id,
                    status="succeeded",
                    progress_pct=100,
                    message=f"质检完成（得分 {report['score']}）",
                    result=report,
                )
            except Exception as exc:
                await self.update_job(job.job_id, status="failed", message="质检任务失败", error_message=str(exc))

        self._track_task(_bg())
        return job_row_to_dto(job)

    async def dispatch_canvas_materialize_job(
        self,
        session: AsyncSession,
        *,
        episode_id: str,
        project_id: str,
        auto_generate_music_fallback: bool = True,
        run_asr_qa: bool = False,
        concurrency: int = 4,
        created_by: str | None = None,
    ) -> dict[str, Any]:
        """Concurrently synthesize missing dialogue nodes and bind music/SFX nodes with live node status LEDs."""
        job = await self.create_job(
            session,
            job_type="canvas_materialize",
            project_id=project_id,
            episode_id=episode_id,
            created_by=created_by,
            message="已投递画布素材批量物化任务",
        )

        async def _bg() -> None:
            node_statuses: dict[str, str] = {}
            node_errors: dict[str, str] = {}
            sem = asyncio.Semaphore(max(1, min(8, concurrency)))
            pipeline: PluginPipelineService = self.app_state.plugin_pipeline
            storage: StorageBackend = self.app_state.storage

            await self.update_job(
                job.job_id,
                status="running",
                progress_pct=5,
                message="正在扫描待生成节点",
                result={"node_statuses": node_statuses},
            )
            try:
                async with self.app_state.session_factory() as s:
                    ep = await s.get(EpisodeRow, episode_id)
                    if ep is None:
                        raise ValueError(f"Episode '{episode_id}' not found")
                    graph = (
                        CanvasGraph.model_validate(ep.canvas_graph_json)
                        if ep.canvas_graph_json
                        else CanvasGraph(episode_id=episode_id)
                    )
                    ir = (
                        ScriptIR.model_validate(ep.script_ir_json)
                        if ep.script_ir_json
                        else ScriptIR(episode_id=episode_id)
                    )
                    node_map = {n.id: n for n in graph.nodes}

                    pending_takes = [
                        n
                        for n in graph.nodes
                        if n.type == CanvasNodeType.TAKE_COMPARE_NODE
                        and not list(n.data.get("takes") or [])
                        and str(n.data.get("text") or "").strip()
                    ]
                    pending_music = [
                        n
                        for n in graph.nodes
                        if n.type == CanvasNodeType.MUSIC_SFX_NODE
                        and not n.data.get("media_asset_id")
                    ]
                    total = max(1, len(pending_takes) + len(pending_music))
                    done_count = 0
                    ready_count = 0
                    failed_count = 0
                    pending_count = 0

                    for n in [*pending_takes, *pending_music]:
                        node_statuses[n.id] = "pending"
                    await self.update_job(
                        job.job_id,
                        status="running",
                        progress_pct=8,
                        message=f"发现 {len(pending_takes)} 句待合成对白、{len(pending_music)} 条待绑定配乐/音效",
                        result={"node_statuses": dict(node_statuses), "node_errors": dict(node_errors)},
                    )

                    # Find linked CharacterVoiceNode overrides (supports multiple speakers for omni_scene)
                    voice_nodes_for_take: dict[str, list[dict[str, Any]]] = {}
                    for edge in graph.edges:
                        src = node_map.get(edge.source)
                        dst = node_map.get(edge.target)
                        if src and dst and src.type == CanvasNodeType.CHARACTER_VOICE_NODE and dst.type == CanvasNodeType.TAKE_COMPARE_NODE:
                            voice_nodes_for_take.setdefault(dst.id, []).append(dict(src.data))
                        elif src and dst and dst.type == CanvasNodeType.CHARACTER_VOICE_NODE and src.type == CanvasNodeType.TAKE_COMPARE_NODE:
                            voice_nodes_for_take.setdefault(src.id, []).append(dict(dst.data))

                    async def _synth_one(tn) -> None:
                        nonlocal done_count, ready_count, failed_count
                        async with sem:
                            node_statuses[tn.id] = "generating"
                            tn.data["status"] = "generating"
                            await self.update_job(
                                job.job_id,
                                status="running",
                                progress_pct=10 + int((done_count / total) * 82),
                                message=f"正在合成：{str(tn.data.get('text') or '')[:16]}...",
                                result={"node_statuses": dict(node_statuses), "node_errors": dict(node_errors)},
                            )
                            try:
                                async with self.app_state.session_factory() as ws:
                                    vlist = voice_nodes_for_take.get(tn.id, [])
                                    vbind = vlist[0] if vlist else {}
                                    is_omni = tn.data.get("generation_mode") == "omni_scene"
                                    tts_plugin = tn.data.get("preferred_tts_plugin_id") or vbind.get("preferred_tts_plugin_id") or None
                                    voice_id = vbind.get("voice_id") or vbind.get("voice_asset_id") or None
                                    req_params: dict[str, Any] = {}
                                    if tn.data.get("model"):
                                        req_params["model"] = str(tn.data["model"])
                                    if tn.data.get("scenario"):
                                        req_params["scenario"] = str(tn.data["scenario"])
                                    if is_omni:
                                        req_params["mode"] = "omni_scene"
                                        req_params.setdefault("scenario", "omni-dubbing")
                                        ref_audios: list[dict[str, str]] = []
                                        seen_names: set[str] = set()
                                        for vd in vlist:
                                            if len(ref_audios) >= 6:
                                                break
                                            cname = str(vd.get("name") or "").strip()
                                            vaid = vd.get("voice_asset_id")
                                            if not cname or not vaid or cname in seen_names:
                                                continue
                                            arow = await ws.get(MediaAssetRow, str(vaid))
                                            if arow is None:
                                                continue
                                            key = arow.master_s3_key or arow.preview_s3_key
                                            if key:
                                                raw_b = await storage.download_bytes(key)
                                                ref_audios.append(
                                                    {"name": cname, "audio_b64": base64.b64encode(raw_b).decode("ascii")}
                                                )
                                                seen_names.add(cname)
                                        if ref_audios:
                                            req_params["reference_audios"] = ref_audios

                                    clean_text = strip_prompt_directive(str(tn.data.get("text") or "").strip()) or str(tn.data.get("text") or "").strip()
                                    char_name = str(tn.data.get("character_name") or "旁白")
                                    emo_tag = str(tn.data.get("emotion_tag") or "neutral")
                                    human_name = build_human_asset_name(
                                        AssetKind.DIALOGUE_TAKE,
                                        character_name=char_name,
                                        text=clean_text,
                                        fallback=f"{episode_id}_{tn.data.get('line_id') or tn.id}",
                                    )
                                    req = TTSRequest(
                                        text=str(tn.data.get("text") or "").strip(),
                                        voice_id=str(voice_id) if voice_id else None,
                                        emotion_tag=emo_tag,
                                        sample_rate=48000,
                                        params=req_params,
                                    )
                                    tags_obj = build_asset_content_tags(
                                        name=human_name,
                                        kind=AssetKind.DIALOGUE_TAKE,
                                        text=clean_text,
                                        character_name=char_name,
                                        emotion_tag=emo_tag,
                                        source_engine=str(tts_plugin or "auto"),
                                        reusable=False,
                                    )
                                    try:
                                        res = await pipeline.synthesize_with_pipeline(
                                            session=ws,
                                            tts_request=req,
                                            plugin_id=str(tts_plugin) if tts_plugin else None,
                                            project_id=project_id,
                                            asset_name=human_name,
                                            run_asr_qa=False if is_omni else run_asr_qa,
                                            content_tags=tags_obj,
                                        )
                                    except Exception:
                                        if not is_omni and str(tts_plugin or "") != "minimax-tts":
                                            res = await pipeline.synthesize_with_pipeline(
                                                session=ws,
                                                tts_request=req,
                                                plugin_id="minimax-tts",
                                                project_id=project_id,
                                                asset_name=human_name,
                                                run_asr_qa=run_asr_qa,
                                                content_tags=tags_obj,
                                            )
                                        else:
                                            raise
                                asset = res["media_asset"]
                                line = ensure_script_line(
                                    ir,
                                    line_id=str(tn.data.get("line_id") or "") or None,
                                    character_name=str(tn.data.get("character_name") or "旁白"),
                                    text=str(tn.data.get("text") or "").strip(),
                                    emotion_tag=str(tn.data.get("emotion_tag") or "neutral"),
                                )
                                take = LineTake(
                                    take_id=f"take-{uuid.uuid4().hex[:8]}",
                                    plugin_id=res["plugin_id"],
                                    media_asset_id=asset["media_asset_id"],
                                    duration_ms=int(asset["duration_ms"]),
                                    emotion_tag=line.emotion_tag,
                                    speed_factor=line.speed_factor,
                                    params={"voice_id": str(voice_id)} if voice_id else {},
                                )
                                line.takes.append(take)
                                line.active_take_id = take.take_id
                                tn.data["line_id"] = line.line_id
                                tn.data["takes"] = [t.model_dump(mode="json") for t in line.takes]
                                tn.data["active_take_id"] = take.take_id
                                tn.data["status"] = "ready"
                                tn.data.pop("error_message", None)
                                node_statuses[tn.id] = "ready"
                                ready_count += 1
                            except Exception as exc:
                                tn.data["status"] = "error"
                                tn.data["error_message"] = str(exc)
                                node_statuses[tn.id] = "error"
                                node_errors[tn.id] = str(exc)
                                failed_count += 1
                            finally:
                                done_count += 1

                    await asyncio.gather(*[_synth_one(tn) for tn in pending_takes])

                    for mn in pending_music:
                        node_statuses[mn.id] = "generating"
                        mn.data["status"] = "generating"
                        try:
                            tt_val = str(mn.data.get("track_type") or TrackType.BGM.value)
                            kind = (
                                AssetKind.BGM
                                if tt_val == TrackType.BGM.value
                                else AssetKind.ROOM_TONE
                                if tt_val == TrackType.ROOM_TONE.value
                                else AssetKind.SFX
                            )
                            q = str(mn.data.get("search_query") or mn.data.get("label") or kind.value)
                            hits = await search_media_semantic(s, q, kinds=[kind.value], project_id=project_id, limit=1)
                            if hits:
                                row = hits[0][0]
                                mn.data["media_asset_id"] = row.media_asset_id
                                mn.data["media_name"] = row.name
                                mn.data["duration_ms"] = int(row.duration_ms or 4000)
                                mn.data["status"] = "ready"
                                node_statuses[mn.id] = "ready"
                                ready_count += 1
                            else:
                                # No matching library asset. This is NOT a failure: the node simply
                                # stays unbound so the user can bind/generate it manually. Marking it
                                # "error" made the whole batch look broken and reported a failed_count
                                # that the UI surfaced as a red LED with no actionable reason.
                                note = (
                                    "素材库中暂无匹配的%s，可在素材库上传/生成后重新物化，"
                                    "或在卡片上手动绑定素材"
                                    % ("配乐" if kind == AssetKind.BGM else "环境底噪" if kind == AssetKind.ROOM_TONE else "音效")
                                )
                                mn.data["status"] = "pending"
                                mn.data["error_message"] = note
                                node_statuses[mn.id] = "pending"
                                node_errors[mn.id] = note
                                pending_count += 1
                        except Exception as exc:
                            mn.data["status"] = "error"
                            mn.data["error_message"] = str(exc)
                            node_statuses[mn.id] = "error"
                            node_errors[mn.id] = str(exc)
                            failed_count += 1
                        finally:
                            done_count += 1

                    # Mark already-ready nodes and update scene group summaries
                    for n in graph.nodes:
                        if n.type == CanvasNodeType.TAKE_COMPARE_NODE and list(n.data.get("takes") or []):
                            n.data.setdefault("status", "ready")
                        elif n.type == CanvasNodeType.MUSIC_SFX_NODE and n.data.get("media_asset_id"):
                            n.data.setdefault("status", "ready")
                    for n in graph.nodes:
                        if n.type == CanvasNodeType.SCENE_GROUP_NODE:
                            children = [c for c in graph.nodes if c.parent_id == n.id and c.type in {CanvasNodeType.TAKE_COMPARE_NODE, CanvasNodeType.MUSIC_SFX_NODE}]
                            if children and all(c.data.get("status") == "ready" for c in children):
                                n.data["status"] = "ready"

                    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
                    ep.script_ir_json = dict(ir.model_dump(mode="json"))
                    ep.updated_at = _utc_now()
                    s.add(ep)
                    await s.commit()

                await self.update_job(
                    job.job_id,
                    status="succeeded",
                    progress_pct=100,
                    message=(
                        f"物化完成：就绪 {ready_count} 项"
                        + (f"，待绑定 {pending_count} 项" if pending_count else "")
                        + (f"，失败 {failed_count} 项" if failed_count else "")
                    ),
                    result={
                        "canvas": graph.model_dump(mode="json"),
                        "ready_count": ready_count,
                        "pending_count": pending_count,
                        "failed_count": failed_count,
                        "node_statuses": node_statuses,
                        "node_errors": node_errors,
                    },
                )
            except Exception as exc:
                await self.update_job(
                    job.job_id,
                    status="failed",
                    message="画布素材批量物化失败",
                    error_message=str(exc),
                    result={"node_statuses": node_statuses, "node_errors": node_errors},
                )

        self._track_task(_bg())
        return job_row_to_dto(job)

    async def dispatch_ingest_via_worker(
        self,
        raw_bytes: bytes,
        *,
        asset_id: str,
        name: str,
        kind: AssetKind,
        project_id: str | None = None,
        input_ext: str = ".wav",
    ) -> str:
        """Upload raw audio to a RustFS temp key and enqueue Celery ingest_asset without bytes in broker."""
        storage: StorageBackend = self.app_state.storage
        tmp_key = f"tmp/ingest/{asset_id}{input_ext}"
        await storage.upload_bytes(tmp_key, raw_bytes, content_type="application/octet-stream")
        ar = celery_app.send_task(
            "vox_media_worker.ingest_asset",
            kwargs={
                "asset_id": asset_id,
                "name": name,
                "kind": kind.value,
                "raw_s3_key": tmp_key,
                "project_id": project_id,
                "input_ext": input_ext,
                "cleanup_temp_key": True,
            },
        )
        return str(ar.id)

    async def dispatch_quick_produce_job(
        self,
        session: AsyncSession,
        *,
        episode_id: str,
        project_id: str,
        raw_text: str,
        style_preset: str = "auto",
        production_mode: str = "auto",
        skill_ids: list[str] | None = None,
        llm_plugin_id: str | None = None,
        tts_plugin_id: str | None = None,
        apply_broadcast_packaging: bool = True,
        created_by: str | None = None,
    ) -> dict[str, Any]:
        """One-click D-gear pipeline: segment -> default voices -> AI director -> audio -> timeline."""
        job = await self.create_job(
            session,
            job_type="quick_produce",
            project_id=project_id,
            episode_id=episode_id,
            created_by=created_by,
            message="正在准备一键出初版...",
        )
        job_id = str(job.job_id)
        effective_mode: str = "seed_audio_omni" if production_mode == "seed_audio_omni" else "per_line"

        async def _bg() -> None:
            from ..agents.canvas_director_agent import generate_ai_director_canvas
            from ..routers.script import (
                SegmentScriptRequest,
                assign_default_sensory_voices,
                run_script_segmentation,
            )
            from ..services.canvas_compiler import CompileCanvasRequest, compile_canvas_graph

            storage: StorageBackend = self.app_state.storage
            registry: PluginRegistryService = self.app_state.plugin_registry
            pipeline: PluginPipelineService = self.app_state.plugin_pipeline
            sem = asyncio.Semaphore(4)

            try:
                # Stage 1: Segment script into scenes & characters
                await self.update_job(
                    job_id,
                    status="running",
                    progress_pct=10,
                    message="① 正在智能分场与识别角色...",
                    result={"stage": "segment"},
                )
                async with self.app_state.session_factory() as s:
                    ep = await s.get(EpisodeRow, episode_id)
                    if ep is None:
                        raise ValueError(f"Episode '{episode_id}' not found")
                    seg_res = await run_script_segmentation(
                        s,
                        registry,
                        ep,
                        SegmentScriptRequest(
                            raw_text=raw_text,
                            llm_plugin_id=llm_plugin_id,
                            auto_create_characters=True,
                            production_mode=effective_mode,  # type: ignore[arg-type]
                            skill_ids=skill_ids,
                            style_preset=style_preset,  # type: ignore[arg-type]
                        ),
                    )
                    ir_data = seg_res["script_ir"]

                # Stage 2: Assign default sensory voices
                await self.update_job(
                    job_id,
                    status="running",
                    progress_pct=24,
                    message="② 正在为角色自动匹配音色卡...",
                    result={"stage": "voices"},
                )
                async with self.app_state.session_factory() as s:
                    await assign_default_sensory_voices(s, project_id)

                # Stage 3: Build AI-directed canvas graph
                await self.update_job(
                    job_id,
                    status="running",
                    progress_pct=36,
                    message="③ 正在编排场景氛围与配乐音效...",
                    result={"stage": "direct"},
                )
                async with self.app_state.session_factory() as s:
                    await generate_ai_director_canvas(
                        s,
                        registry,
                        episode_id,
                        llm_plugin_id=llm_plugin_id,
                        preserve_locked=False,
                        auto_bind_assets=True,
                        generation_mode=effective_mode,  # type: ignore[arg-type]
                    )

                # Stage 4: Synthesize pending dialogue & bind real music/SFX
                dialogue_succeeded = 0
                dialogue_failed = 0
                music_succeeded = 0
                music_failed = 0
                first_dialogue_error = ""
                async with self.app_state.session_factory() as s:
                    ep = await s.get(EpisodeRow, episode_id)
                    if ep is None:
                        raise ValueError(f"Episode '{episode_id}' not found")
                    graph = (
                        CanvasGraph.model_validate(ep.canvas_graph_json)
                        if ep.canvas_graph_json
                        else CanvasGraph(episode_id=episode_id)
                    )
                    ir = (
                        ScriptIR.model_validate(ep.script_ir_json)
                        if ep.script_ir_json
                        else ScriptIR.model_validate(ir_data)
                    )
                    node_map = {n.id: n for n in graph.nodes}
                    voice_nodes_for_take: dict[str, list[dict[str, Any]]] = {}
                    for edge in graph.edges:
                        src = node_map.get(edge.source)
                        dst = node_map.get(edge.target)
                        if src and dst and src.type == CanvasNodeType.CHARACTER_VOICE_NODE and dst.type == CanvasNodeType.TAKE_COMPARE_NODE:
                            voice_nodes_for_take.setdefault(dst.id, []).append(dict(src.data))
                        elif src and dst and dst.type == CanvasNodeType.CHARACTER_VOICE_NODE and src.type == CanvasNodeType.TAKE_COMPARE_NODE:
                            voice_nodes_for_take.setdefault(src.id, []).append(dict(dst.data))

                    pending_takes = [
                        n
                        for n in graph.nodes
                        if n.type == CanvasNodeType.TAKE_COMPARE_NODE
                        and not list(n.data.get("takes") or [])
                        and str(n.data.get("text") or "").strip()
                    ]
                    pending_music = [
                        n
                        for n in graph.nodes
                        if n.type == CanvasNodeType.MUSIC_SFX_NODE
                        and not n.data.get("media_asset_id")
                    ]
                    total_takes = max(1, len(pending_takes))
                    done_takes = 0

                    await self.update_job(
                        job_id,
                        status="running",
                        progress_pct=42,
                        message=f"④ 正在配音 0/{len(pending_takes)}...",
                        result={"stage": "audio", "done": 0, "total": len(pending_takes)},
                    )

                    async def _synth_one(tn) -> None:
                        nonlocal done_takes, dialogue_succeeded, dialogue_failed, first_dialogue_error
                        async with sem:
                            try:
                                async with self.app_state.session_factory() as ws:
                                    vlist = voice_nodes_for_take.get(tn.id, [])
                                    vbind = vlist[0] if vlist else {}
                                    is_omni = tn.data.get("generation_mode") == "omni_scene"
                                    chosen_plugin = (
                                        tts_plugin_id
                                        or tn.data.get("preferred_tts_plugin_id")
                                        or vbind.get("preferred_tts_plugin_id")
                                        or ("jimeng-seed-audio" if is_omni else "minimax-tts")
                                    )
                                    voice_id = vbind.get("voice_id") or vbind.get("voice_asset_id") or None
                                    req_params: dict[str, Any] = {}
                                    if is_omni:
                                        req_params["mode"] = "omni_scene"
                                        req_params["scenario"] = str(tn.data.get("scenario") or "omni-dubbing")
                                    clean_text = strip_prompt_directive(str(tn.data.get("text") or "").strip()) or str(tn.data.get("text") or "").strip()
                                    char_name = str(tn.data.get("character_name") or "旁白")
                                    emo_tag = str(tn.data.get("emotion_tag") or "neutral")
                                    human_name = build_human_asset_name(
                                        AssetKind.DIALOGUE_TAKE,
                                        character_name=char_name,
                                        text=clean_text,
                                        fallback=f"{episode_id}_{tn.data.get('line_id') or tn.id}",
                                    )
                                    tags_obj = build_asset_content_tags(
                                        name=human_name,
                                        kind=AssetKind.DIALOGUE_TAKE,
                                        text=clean_text,
                                        character_name=char_name,
                                        emotion_tag=emo_tag,
                                        source_engine=str(chosen_plugin),
                                        reusable=False,
                                    )
                                    req = TTSRequest(
                                        text=str(tn.data.get("text") or "").strip(),
                                        voice_id=str(voice_id) if voice_id else None,
                                        emotion_tag=emo_tag,
                                        sample_rate=48000,
                                        params=req_params,
                                    )
                                    try:
                                        res = await pipeline.synthesize_with_pipeline(
                                            session=ws,
                                            tts_request=req,
                                            plugin_id=str(chosen_plugin) if chosen_plugin else None,
                                            project_id=project_id,
                                            asset_name=human_name,
                                            run_asr_qa=False,
                                            content_tags=tags_obj,
                                        )
                                    except Exception:
                                        if not is_omni and str(chosen_plugin or "") != "minimax-tts":
                                            res = await pipeline.synthesize_with_pipeline(
                                                session=ws,
                                                tts_request=req,
                                                plugin_id="minimax-tts",
                                                project_id=project_id,
                                                asset_name=human_name,
                                                run_asr_qa=False,
                                                content_tags=tags_obj,
                                            )
                                        else:
                                            raise
                                    asset = res["media_asset"]
                                    line = ensure_script_line(
                                        ir,
                                        line_id=str(tn.data.get("line_id") or "") or None,
                                        character_name=char_name,
                                        text=str(tn.data.get("text") or "").strip(),
                                        emotion_tag=emo_tag,
                                    )
                                    take = LineTake(
                                        take_id=f"take-{uuid.uuid4().hex[:8]}",
                                        plugin_id=res["plugin_id"],
                                        media_asset_id=asset["media_asset_id"],
                                        duration_ms=int(asset["duration_ms"]),
                                        emotion_tag=line.emotion_tag,
                                        speed_factor=line.speed_factor,
                                        params={"voice_id": str(voice_id)} if voice_id else {},
                                    )
                                    line.takes.append(take)
                                    line.active_take_id = take.take_id
                                    tn.data["line_id"] = line.line_id
                                    tn.data["takes"] = [t.model_dump(mode="json") for t in line.takes]
                                    tn.data["active_take_id"] = take.take_id
                                    tn.data["status"] = "ready"
                                    dialogue_succeeded += 1
                            except Exception as exc:
                                tn.data["status"] = "error"
                                tn.data["error_message"] = str(exc)
                                dialogue_failed += 1
                                if not first_dialogue_error:
                                    first_dialogue_error = str(exc)
                            finally:
                                done_takes += 1
                                pct = 42 + int((done_takes / total_takes) * 34)
                                await self.update_job(
                                    job_id,
                                    status="running",
                                    progress_pct=pct,
                                    message=f"④ 正在配音 {done_takes}/{len(pending_takes)}...",
                                    result={"stage": "audio", "done": done_takes, "total": len(pending_takes)},
                                )

                    await asyncio.gather(*[_synth_one(tn) for tn in pending_takes])

                    await self.update_job(
                        job_id,
                        status="running",
                        progress_pct=82,
                        message="⑤ 正在匹配真实配乐与环境底噪...",
                        result={"stage": "music"},
                    )
                    for mn in pending_music:
                        try:
                            tt_val = str(mn.data.get("track_type") or TrackType.BGM.value)
                            kind = (
                                AssetKind.BGM
                                if tt_val == TrackType.BGM.value
                                else AssetKind.ROOM_TONE
                                if tt_val == TrackType.ROOM_TONE.value
                                else AssetKind.SFX
                            )
                            q = str(mn.data.get("search_query") or mn.data.get("label") or kind.value)
                            hits = await search_media_semantic(s, q, kinds=[kind.value], project_id=project_id, limit=1)
                            if hits:
                                row = hits[0][0]
                                mn.data["media_asset_id"] = row.media_asset_id
                                mn.data["media_name"] = row.name
                                mn.data["duration_ms"] = int(row.duration_ms or 4000)
                                mn.data["status"] = "ready"
                                music_succeeded += 1
                            else:
                                mn.data["status"] = "error"
                                mn.data["error_message"] = "曲库中未找到匹配的真实素材"
                                music_failed += 1
                        except Exception as exc:
                            mn.data["status"] = "error"
                            mn.data["error_message"] = str(exc)
                            music_failed += 1

                    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
                    ep.script_ir_json = dict(ir.model_dump(mode="json"))
                    ep.updated_at = _utc_now()
                    s.add(ep)
                    await s.commit()

                ready_audio_count = dialogue_succeeded + music_succeeded
                failed_audio_count = dialogue_failed + music_failed
                scene_count = len(ir.scenes)
                line_count = sum(len(sc.lines) for sc in ir.scenes)

                if pending_takes and dialogue_succeeded == 0:
                    await self.update_job(
                        job_id,
                        status="failed",
                        progress_pct=80,
                        message=f"对白配音全部失败（0/{len(pending_takes)}），已中止入轨，请检查 TTS 插件配置或额度",
                        error_message=first_dialogue_error or "All dialogue TTS synthesis attempts failed",
                        result={
                            "stage": "error",
                            "project_id": project_id,
                            "episode_id": episode_id,
                            "scene_count": scene_count,
                            "line_count": line_count,
                            "dialogue_succeeded": dialogue_succeeded,
                            "dialogue_failed": dialogue_failed,
                            "music_succeeded": music_succeeded,
                            "music_failed": music_failed,
                            "ready_audio_count": ready_audio_count,
                            "failed_audio_count": failed_audio_count,
                            "clip_count": 0,
                        },
                    )
                    return

                # Stage 5: Compile into multi-track timeline
                await self.update_job(
                    job_id,
                    status="running",
                    progress_pct=92,
                    message="⑥ 正在排入多轨时间轴...",
                    result={"stage": "compile"},
                )
                async with self.app_state.session_factory() as s:
                    ep = await s.get(EpisodeRow, episode_id)
                    if ep is None:
                        raise ValueError(f"Episode '{episode_id}' not found")
                    tl = await compile_canvas_graph(
                        s,
                        pipeline,
                        ep,
                        CompileCanvasRequest(
                            mode="incremental",
                            auto_synthesize_missing=False,
                            apply_broadcast_packaging=apply_broadcast_packaging,
                            sync_review_notes=True,
                        ),
                    )
                    clip_count = sum(len(t.clips) for t in tl.tracks)

                partial_failure = failed_audio_count > 0
                final_msg = (
                    f"初版部分就绪：对白成功 {dialogue_succeeded}/{len(pending_takes)}，未就绪 {failed_audio_count} 项，请查看失败节点并补充真实素材"
                    if partial_failure
                    else "初版节目已就绪，即将进入剪辑台试听"
                )
                await self.update_job(
                    job_id,
                    status="succeeded",
                    progress_pct=100,
                    message=final_msg,
                    result={
                        "stage": "done",
                        "partial_failure": partial_failure,
                        "project_id": project_id,
                        "episode_id": episode_id,
                        "scene_count": scene_count,
                        "line_count": line_count,
                        "dialogue_succeeded": dialogue_succeeded,
                        "dialogue_failed": dialogue_failed,
                        "music_succeeded": music_succeeded,
                        "music_failed": music_failed,
                        "ready_audio_count": ready_audio_count,
                        "failed_audio_count": failed_audio_count,
                        "clip_count": clip_count,
                    },
                )
            except Exception as exc:
                await self.update_job(
                    job_id,
                    status="failed",
                    message="一键出初版失败",
                    error_message=str(exc),
                    result={"stage": "error"},
                )

        self._track_task(_bg())
        return job_row_to_dto(job)
