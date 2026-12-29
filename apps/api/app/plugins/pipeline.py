from __future__ import annotations

import asyncio
import base64
import uuid
from collections.abc import Iterable
from datetime import UTC, datetime
from typing import Any

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetContentTags,
    AssetKind,
    MediaAsset,
    PluginCapability,
    QAReport,
    TTSRequest,
)
from vox_media_worker import ingest_audio_asset
from vox_plugin_sdk import parse_webhook_envelope

from ..core.security import validate_external_url
from ..models.tables import MediaAssetRow, PluginConfigRow, PluginJobRow
from ..services.embeddings import EMBEDDING_MODEL, persist_asset_embedding
from ..services.media_tagging import build_asset_content_tags
from ..services.storage import StorageBackend
from .registry import PluginRegistryService


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def persist_media_asset_row(session: AsyncSession, asset: MediaAsset) -> MediaAssetRow:
    row = MediaAssetRow(
        media_asset_id=asset.media_asset_id,
        project_id=asset.project_id,
        name=asset.name,
        kind=asset.kind.value,
        master_s3_key=asset.master_s3_key,
        preview_s3_key=asset.preview_s3_key,
        peaks_s3_key=asset.peaks_s3_key,
        duration_ms=asset.duration_ms,
        sample_rate=asset.sample_rate,
        bit_depth=asset.bit_depth,
        channels=asset.channels,
        lufs=asset.lufs,
        true_peak_dbtp=asset.true_peak_dbtp,
        voice_rights_json=asset.voice_rights.model_dump(mode="json") if asset.voice_rights else None,
        copyright_json=asset.copyright.model_dump(mode="json") if asset.copyright else None,
        content_tags_json=asset.content_tags.model_dump(mode="json") if asset.content_tags else None,
        embedding_model=asset.embedding_model or EMBEDDING_MODEL,
        created_at=asset.created_at,
    )
    session.add(row)
    await session.flush()
    await persist_asset_embedding(session, row)
    await session.commit()
    await session.refresh(row)
    return row


def media_row_to_dto(row: MediaAssetRow) -> MediaAsset:
    return MediaAsset(
        media_asset_id=row.media_asset_id,
        project_id=row.project_id,
        name=row.name,
        kind=AssetKind(row.kind),
        master_s3_key=row.master_s3_key,
        preview_s3_key=row.preview_s3_key,
        peaks_s3_key=row.peaks_s3_key,
        duration_ms=row.duration_ms,
        sample_rate=row.sample_rate,
        bit_depth=row.bit_depth,
        channels=row.channels,
        lufs=row.lufs,
        true_peak_dbtp=row.true_peak_dbtp,
        voice_rights=row.voice_rights_json,
        copyright=row.copyright_json,
        content_tags=row.content_tags_json,
        embedding_model=row.embedding_model,
        created_at=row.created_at,
    )


async def pull_audio_bytes(
    audio_url: str | None = None,
    audio_b64: str | None = None,
    http_client: httpx.AsyncClient | None = None,
    timeout_s: float = 30.0,
    allow_private_urls: bool = False,
    allowed_hosts: Iterable[str] = (),
) -> bytes:
    """Pull external audio from a validated URL or decode inline base64 bytes."""
    if audio_b64:
        return base64.b64decode(audio_b64)
    if audio_url:
        # Enforce SSRF protection on real outbound HTTP requests (skip only when test MockTransport injected? No, validate scheme/host too!)
        safe_url = validate_external_url(
            audio_url,
            allow_private=allow_private_urls,
            allowed_hosts=allowed_hosts,
        )
        if http_client is not None:
            resp = await http_client.get(safe_url, follow_redirects=True, timeout=timeout_s)
            resp.raise_for_status()
            return resp.content
        async with httpx.AsyncClient(timeout=timeout_s, follow_redirects=True) as client:
            resp = await client.get(safe_url)
            resp.raise_for_status()
            return resp.content
    raise ValueError("Either audio_url or audio_b64 must be provided")


class PluginPipelineService:
    """Configurable plugin execution pipeline with SSRF protection, URL pull-back, hooks, polling & webhooks."""

    def __init__(
        self,
        registry: PluginRegistryService,
        storage: StorageBackend,
        *,
        allow_private_urls: bool = False,
        ssrf_allowed_hosts: Iterable[str] = (),
    ) -> None:
        self.registry = registry
        self.storage = storage
        self.allow_private_urls = allow_private_urls
        self.ssrf_allowed_hosts = tuple(ssrf_allowed_hosts)

    def _validate_url(self, url: str) -> str:
        return validate_external_url(
            url,
            allow_private=self.allow_private_urls,
            allowed_hosts=self.ssrf_allowed_hosts,
        )

    def _build_auth_headers(self, plugin_row: PluginConfigRow | None) -> dict[str, str]:
        if not plugin_row or not plugin_row.api_key:
            return {}
        raw_key = self.registry.decrypt_api_key(plugin_row)
        if not raw_key:
            return {}
        val = (
            f"Bearer {raw_key}"
            if plugin_row.auth_header.lower() == "authorization"
            and not raw_key.lower().startswith("bearer ")
            else raw_key
        )
        return {plugin_row.auth_header: val}

    async def synthesize_with_pipeline(
        self,
        session: AsyncSession,
        tts_request: TTSRequest,
        *,
        plugin_id: str | None = None,
        project_id: str | None = None,
        asset_name: str = "dialogue_take",
        content_tags: AssetContentTags | None = None,
        run_asr_qa: bool = False,
        asr_plugin_id: str | None = None,
        asr_params: dict[str, Any] | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        selected_id, tts_result = await self.registry.invoke(
            session=session,
            capability=PluginCapability.TTS,
            payload=tts_request.model_dump(mode="json"),
            plugin_id=plugin_id,
            project_id=project_id,
        )
        plugin_row = await session.get(PluginConfigRow, selected_id)
        audio_bytes = await pull_audio_bytes(
            audio_url=tts_result.get("audio_url"),
            audio_b64=tts_result.get("audio_b64"),
            http_client=http_client,
            allow_private_urls=self.allow_private_urls,
            allowed_hosts=self.ssrf_allowed_hosts,
        )
        current_sr = int(tts_result.get("sample_rate", 48000))
        hooks_applied: list[str] = []

        hooks = (plugin_row.extra_config_json or {}).get("post_process_hooks", []) if plugin_row else []
        for hook in hooks:
            max_sr = hook.get("condition_max_sample_rate")
            if max_sr is not None and current_sr > int(max_sr):
                continue
            hook_plugin_id = hook.get("plugin_id")
            operation = hook.get("operation", "super_resolution")
            target_sr = int(hook.get("target_sample_rate", 48000))
            hook_pid, proc_res = await self.registry.invoke(
                session=session,
                capability=PluginCapability.AUDIO_PROCESS,
                payload={
                    "operation": operation,
                    "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                    "target_sample_rate": target_sr,
                    "params": dict(hook.get("params", {})),
                },
                plugin_id=hook_plugin_id,
                project_id=project_id,
            )
            audio_bytes = await pull_audio_bytes(
                audio_url=proc_res.get("output_audio_url"),
                audio_b64=proc_res.get("output_audio_b64"),
                http_client=http_client,
                allow_private_urls=self.allow_private_urls,
                allowed_hosts=self.ssrf_allowed_hosts,
            )
            current_sr = int(proc_res.get("sample_rate", target_sr))
            hooks_applied.append(f"{hook_pid}:{operation}")

        asset_id = f"asset-{uuid.uuid4().hex[:12]}"
        audio_ext = str((tts_result.get("metadata") or {}).get("format") or "wav").lstrip(".").lower()
        if audio_ext not in {"wav", "mp3", "flac", "ogg", "opus", "m4a", "pcm"}:
            audio_ext = "wav"
        media_asset = await ingest_audio_asset(
            audio_bytes,
            self.storage,
            asset_id=asset_id,
            name=asset_name,
            kind=AssetKind.DIALOGUE_TAKE,
            project_id=project_id,
            input_ext=f".{audio_ext}",
        )
        media_asset.content_tags = content_tags or build_asset_content_tags(
            name=asset_name,
            kind=AssetKind.DIALOGUE_TAKE,
            text=tts_request.text,
            emotion_tag=tts_request.emotion_tag,
            duration_ms=media_asset.duration_ms,
            source_engine=selected_id,
            reusable=False,
        )
        await persist_media_asset_row(session, media_asset)

        qa_report: dict[str, Any] | None = None
        if run_asr_qa:
            _, asr_res = await self.registry.invoke(
                session=session,
                capability=PluginCapability.ASR_QA,
                payload={
                    "expected_text": tts_request.text,
                    "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                    "params": dict(asr_params or {}),
                },
                plugin_id=asr_plugin_id,
                project_id=project_id,
            )
            qa_report = QAReport.model_validate(asr_res["qa_report"]).model_dump(mode="json")

        return {
            "plugin_id": selected_id,
            "hooks_applied": hooks_applied,
            "media_asset": media_asset.model_dump(mode="json"),
            "qa_report": qa_report,
        }

    async def submit_async_http_job(
        self,
        session: AsyncSession,
        capability: PluginCapability,
        payload: dict[str, Any],
        plugin_id: str,
        *,
        project_id: str | None = None,
        episode_id: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> PluginJobRow:
        row = await self.registry.get_plugin_row(session, plugin_id)
        if not row.endpoint_url:
            raise ValueError(f"Plugin '{plugin_id}' has no endpoint_url")
        safe_endpoint = self._validate_url(row.endpoint_url)
        headers: dict[str, str] = {"Content-Type": "application/json"}
        headers.update(self._build_auth_headers(row))

        submit_url = f"{safe_endpoint.rstrip('/')}/jobs"
        if http_client is not None:
            resp = await http_client.post(submit_url, json=payload, headers=headers, timeout=row.timeout_s)
        else:
            async with httpx.AsyncClient(timeout=row.timeout_s) as client:
                resp = await client.post(submit_url, json=payload, headers=headers)
        resp.raise_for_status()
        data = resp.json()

        poll_url = data.get("poll_url")
        if poll_url:
            poll_url = self._validate_url(str(poll_url))

        now = _utc_now()
        job = PluginJobRow(
            job_id=f"job-{uuid.uuid4().hex[:12]}",
            plugin_id=plugin_id,
            capability=capability.value,
            project_id=project_id,
            episode_id=episode_id,
            external_job_id=str(data.get("job_id") or ""),
            poll_url=poll_url,
            status=str(data.get("status", "pending")),
            result_json=dict(data),
            created_at=now,
            updated_at=now,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job

    async def poll_external_job(
        self,
        session: AsyncSession,
        job_id: str,
        *,
        http_client: httpx.AsyncClient | None = None,
        max_attempts: int = 10,
        interval_s: float = 0.1,
    ) -> PluginJobRow:
        job = await session.get(PluginJobRow, job_id)
        if job is None:
            raise KeyError(f"Job '{job_id}' not found")
        if not job.poll_url:
            raise ValueError(f"Job '{job_id}' has no poll_url")
        safe_poll_url = self._validate_url(job.poll_url)

        plugin_row = await session.get(PluginConfigRow, job.plugin_id)
        headers = self._build_auth_headers(plugin_row)

        for attempt in range(max_attempts):
            if http_client is not None:
                resp = await http_client.get(safe_poll_url, headers=headers, timeout=30.0)
            else:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    resp = await client.get(safe_poll_url, headers=headers)
            resp.raise_for_status()
            data = resp.json()
            status = str(data.get("status", "pending"))
            job.status = status
            job.result_json = dict(data)
            job.updated_at = _utc_now()

            if status == "succeeded":
                if data.get("audio_url") or data.get("audio_b64"):
                    audio_bytes = await pull_audio_bytes(
                        audio_url=data.get("audio_url"),
                        audio_b64=data.get("audio_b64"),
                        http_client=http_client,
                        allow_private_urls=self.allow_private_urls,
                        allowed_hosts=self.ssrf_allowed_hosts,
                    )
                    asset_id = f"asset-{uuid.uuid4().hex[:12]}"
                    media = await ingest_audio_asset(
                        audio_bytes,
                        self.storage,
                        asset_id=asset_id,
                        name=f"{job.plugin_id}_{job.job_id}",
                        kind=AssetKind.DIALOGUE_TAKE,
                        project_id=job.project_id,
                    )
                    await persist_media_asset_row(session, media)
                    job.media_asset_id = media.media_asset_id
                break
            if status == "failed":
                job.error_message = str(data.get("error") or "external job failed")
                break
            if attempt < max_attempts - 1:
                await asyncio.sleep(interval_s)

        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job

    async def handle_webhook(
        self,
        session: AsyncSession,
        plugin_id: str,
        raw_body: bytes,
        signature: str | None,
        default_secret: str,
        http_client: httpx.AsyncClient | None = None,
    ) -> PluginJobRow:
        plugin_row = await self.registry.get_plugin_row(session, plugin_id)
        secret = (plugin_row.extra_config_json or {}).get("webhook_secret") or default_secret
        envelope = parse_webhook_envelope(raw_body, signature=signature, secret=secret)

        job = await session.get(PluginJobRow, envelope.job_id)
        now = _utc_now()
        if job is None:
            job = PluginJobRow(
                job_id=envelope.job_id,
                plugin_id=plugin_id,
                capability=envelope.capability.value,
                external_job_id=envelope.job_id,
                status=envelope.status,
                result_json=dict(envelope.payload),
                error_message=envelope.error,
                created_at=now,
                updated_at=now,
            )
        else:
            job.status = envelope.status
            job.result_json = dict(envelope.payload)
            job.error_message = envelope.error
            job.updated_at = now

        if envelope.status == "succeeded" and (
            envelope.payload.get("audio_url") or envelope.payload.get("audio_b64")
        ):
            audio_bytes = await pull_audio_bytes(
                audio_url=envelope.payload.get("audio_url"),
                audio_b64=envelope.payload.get("audio_b64"),
                http_client=http_client,
                allow_private_urls=self.allow_private_urls,
                allowed_hosts=self.ssrf_allowed_hosts,
            )
            asset_id = f"asset-{uuid.uuid4().hex[:12]}"
            media = await ingest_audio_asset(
                audio_bytes,
                self.storage,
                asset_id=asset_id,
                name=f"{plugin_id}_{envelope.job_id}",
                kind=AssetKind.DIALOGUE_TAKE,
                project_id=job.project_id,
            )
            await persist_media_asset_row(session, media)
            job.media_asset_id = media.media_asset_id

        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job
