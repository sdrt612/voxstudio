from __future__ import annotations

import asyncio
import base64
import io
import os
import uuid
import zipfile
from typing import Any
from xml.sax.saxutils import escape

import httpx
from celery import Celery

from vox_contracts import CONTRACT_VERSION, AssetKind, EffectChainNode, TimelineJSON
from vox_plugin_sdk import MockAudioFXPlugin

VALKEY_URL = os.environ.get("VALKEY_URL", "redis://localhost:6379/0")

celery_app = Celery(
    "vox_media_worker",
    broker=VALKEY_URL,
    backend=VALKEY_URL,
)
celery_app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    enable_utc=True,
    task_track_started=True,
)


def _create_rustfs_storage():
    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    endpoint_url = os.environ.get("RUSTFS_ENDPOINT_URL", "http://localhost:9000")
    access_key = os.environ.get("RUSTFS_ACCESS_KEY", "rustfsadmin")
    secret_key = os.environ.get("RUSTFS_SECRET_KEY", "rustfsadmin")
    bucket = os.environ.get("RUSTFS_BUCKET", "voxstudio-media")
    region = os.environ.get("RUSTFS_REGION", "us-east-1")

    client = boto3.client(
        "s3",
        endpoint_url=endpoint_url,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name=region,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )

    class _SyncS3Adapter:
        async def upload_bytes(
            self, key: str, data: bytes, content_type: str = "application/octet-stream"
        ) -> str:
            try:
                await asyncio.to_thread(client.head_bucket, Bucket=bucket)
            except ClientError:
                await asyncio.to_thread(client.create_bucket, Bucket=bucket)
            await asyncio.to_thread(
                client.put_object,
                Bucket=bucket,
                Key=key,
                Body=data,
                ContentType=content_type,
            )
            return key

        async def download_bytes(self, key: str) -> bytes:
            def _get() -> bytes:
                return client.get_object(Bucket=bucket, Key=key)["Body"].read()

            return await asyncio.to_thread(_get)

        async def delete_object(self, key: str) -> None:
            await asyncio.to_thread(client.delete_object, Bucket=bucket, Key=key)

    return _SyncS3Adapter()


def _build_worker_external_fx_resolver(
    external_fx_configs: dict[str, dict[str, Any]] | None,
):
    configs = external_fx_configs or {}

    async def _resolver(node: EffectChainNode, in_wav: bytes, sr: int) -> bytes:
        cfg = configs.get(node.plugin_id) or {}
        provider_type = str(cfg.get("provider_type") or "mock")
        endpoint_url = cfg.get("endpoint_url")

        if provider_type == "http" and endpoint_url:
            headers: dict[str, str] = {"Content-Type": "application/json"}
            api_key = cfg.get("api_key")
            auth_header = str(cfg.get("auth_header") or "Authorization")
            if api_key:
                headers[auth_header] = (
                    f"Bearer {api_key}"
                    if auth_header.lower() == "authorization" and not str(api_key).lower().startswith("bearer ")
                    else str(api_key)
                )
            timeout_s = float(cfg.get("timeout_s") or 60.0)
            payload = {
                "effect_name": node.effect_name,
                "audio_b64": base64.b64encode(in_wav).decode("ascii"),
                "parameters": dict(node.parameters),
                "raw_state_b64": node.raw_state_b64,
                "sample_rate": sr,
            }
            async with httpx.AsyncClient(timeout=timeout_s) as client:
                resp = await client.post(f"{str(endpoint_url).rstrip('/')}/render", json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()
            if data.get("output_audio_b64"):
                return base64.b64decode(data["output_audio_b64"])
            if data.get("output_audio_url"):
                async with httpx.AsyncClient(timeout=timeout_s, follow_redirects=True) as client:
                    audio_resp = await client.get(str(data["output_audio_url"]))
                    audio_resp.raise_for_status()
                    return audio_resp.content
            raise ValueError(f"External FX plugin '{node.plugin_id}' returned no audio")

        # Mock fallback for built-in mock-audio-fx plugin
        from vox_contracts import AudioFXRequest

        mock_fx = MockAudioFXPlugin(plugin_id=node.plugin_id)
        res = await mock_fx.render(
            AudioFXRequest(
                effect_name=node.effect_name,
                audio_b64=base64.b64encode(in_wav).decode("ascii"),
                parameters=dict(node.parameters),
                raw_state_b64=node.raw_state_b64,
                sample_rate=sr,
            )
        )
        return base64.b64decode(res.output_audio_b64 or "")

    return _resolver


@celery_app.task(name="vox_media_worker.ping")
def ping() -> dict[str, str]:
    return {"status": "ok", "service": "vox-media-worker", "contract_version": CONTRACT_VERSION}


@celery_app.task(bind=True, name="vox_media_worker.ingest_asset")
def ingest_asset_task(
    self,
    *,
    asset_id: str,
    name: str,
    kind: str,
    raw_s3_key: str | None = None,
    raw_audio_b64: str | None = None,
    project_id: str | None = None,
    input_ext: str = ".wav",
    cleanup_temp_key: bool = True,
) -> dict[str, Any]:
    """Ingest raw audio into the dual-stream trio via RustFS temp key (avoids bloated Valkey payloads)."""
    from .ingest import ingest_audio_asset

    storage = _create_rustfs_storage()

    async def _run() -> dict[str, Any]:
        if raw_s3_key:
            raw_bytes = await storage.download_bytes(raw_s3_key)
        elif raw_audio_b64:
            raw_bytes = base64.b64decode(raw_audio_b64)
        else:
            raise ValueError("Either raw_s3_key or raw_audio_b64 must be provided")

        asset = await ingest_audio_asset(
            raw_bytes,
            storage,
            asset_id=asset_id,
            name=name,
            kind=AssetKind(kind),
            project_id=project_id,
            input_ext=input_ext,
        )
        if raw_s3_key and cleanup_temp_key:
            try:
                await storage.delete_object(raw_s3_key)
            except Exception:
                pass
        return asset.model_dump(mode="json")

    return asyncio.run(_run())


@celery_app.task(bind=True, name="vox_media_worker.render_timeline")
def render_timeline_task(
    self,
    *,
    timeline_dict: dict[str, Any],
    asset_s3_keys: dict[str, str],
    output_asset_id: str,
    output_name: str = "rendered_master",
    project_id: str | None = None,
    isolate_dsp: bool = False,
    skip_loudness_norm: bool = False,
    external_fx_configs: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    from .ingest import ingest_audio_asset
    from .renderer import render_timeline

    storage = _create_rustfs_storage()
    timeline = TimelineJSON.model_validate(timeline_dict)
    fx_resolver = _build_worker_external_fx_resolver(external_fx_configs)

    def _report_progress(pct: int, message: str) -> None:
        if getattr(self, "request", None) and getattr(self.request, "id", None):
            try:
                self.update_state(state="PROGRESS", meta={"progress_pct": pct, "message": message})
            except Exception:
                pass

    async def _run() -> dict[str, Any]:
        async def _loader(aid: str) -> bytes:
            return await storage.download_bytes(asset_s3_keys[aid])

        wav_bytes, report = await render_timeline(
            timeline,
            _loader,
            external_fx_resolver=fx_resolver,
            isolate_dsp=isolate_dsp,
            skip_loudness_norm=skip_loudness_norm,
            on_progress=_report_progress,
        )
        _report_progress(92, "正在生成 preview.opus 与 peaks.json 并入库 RustFS")
        media_asset = await ingest_audio_asset(
            wav_bytes,
            storage,
            asset_id=output_asset_id,
            name=output_name,
            kind=AssetKind.EXPORT_MASTER,
            project_id=project_id,
            input_ext=".wav",
        )
        return {
            "media_asset": media_asset.model_dump(mode="json"),
            "report": report.model_dump(mode="json"),
        }

    return asyncio.run(_run())


@celery_app.task(bind=True, name="vox_media_worker.export_daw")
def export_daw_task(
    self,
    *,
    timeline_dict: dict[str, Any],
    asset_s3_keys: dict[str, str],
    project_title: str = "VoxStudio Project",
    project_id: str | None = None,
    formats: list[str] | None = None,
) -> dict[str, Any]:
    """Assemble REAPER (.rpp) + Audition (.sesx) lossless stem ZIP bundle inside media-worker."""
    storage = _create_rustfs_storage()
    timeline = TimelineJSON.model_validate(timeline_dict)
    fmts = {f.lower() for f in (formats or ["rpp", "sesx"])}
    include_rpp = "rpp" in fmts
    include_sesx = "sesx" in fmts

    async def _run() -> dict[str, Any]:
        sr = timeline.sample_rate or 48000
        stem_files: dict[str, bytes] = {}
        for aid, key in asset_s3_keys.items():
            stem_files[f"media/{aid}.wav"] = await storage.download_bytes(key)

        rpp_text: str | None = None
        if include_rpp:
            lines = [f'<REAPER_PROJECT 0.1 "7.0"', f"  SAMPLERATE {sr} 0 0"]
            for track in timeline.tracks:
                lines.append("  <TRACK")
                lines.append(f'    NAME "{track.name}"')
                for clip in track.clips:
                    lines.append("    <ITEM")
                    lines.append(f"      POSITION {clip.start_ms / 1000.0:.4f}")
                    lines.append(f"      LENGTH {clip.duration_ms / 1000.0:.4f}")
                    lines.append(f'      NAME "{clip.clip_id}"')
                    lines.append(f"      SOFFS {clip.source_offset_ms / 1000.0:.4f}")
                    lines.append("      <SOURCE WAVE")
                    lines.append(f'        FILE "media/{clip.media_asset_id}.wav"')
                    lines.append("      >")
                    lines.append("    >")
                lines.append("  >")
            lines.append(">")
            rpp_text = "\n".join(lines) + "\n"

        sesx_text: str | None = None
        if include_sesx:
            parts = [
                '<?xml version="1.0" encoding="UTF-8"?>',
                f'<sesx version="1.5"><session appBuild="1" sampleRate="{sr}" name="{escape(project_title)}"><tracks>',
            ]
            for track in timeline.tracks:
                parts.append(f'<audioTrack name="{escape(track.name)}">')
                for clip in track.clips:
                    st = int(round(clip.start_ms * sr / 1000.0))
                    en = st + int(round(clip.duration_ms * sr / 1000.0))
                    parts.append(
                        f'<audioClip name="{escape(clip.clip_id)}" startPoint="{st}" endPoint="{en}" '
                        f'filePath="media/{escape(clip.media_asset_id)}.wav"/>'
                    )
                parts.append("</audioTrack>")
            parts.append("</tracks></session></sesx>")
            sesx_text = "\n".join(parts)

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for arc_name, raw in stem_files.items():
                zf.writestr(arc_name, raw)
            if rpp_text is not None:
                zf.writestr("project.rpp", rpp_text.encode("utf-8"))
            if sesx_text is not None:
                zf.writestr("project.sesx", sesx_text.encode("utf-8"))
        zip_bytes = buf.getvalue()

        export_id = f"daw-{uuid.uuid4().hex[:12]}"
        prefix = f"projects/{project_id}/exports/{export_id}" if project_id else f"exports/{export_id}"
        zip_key = f"{prefix}/bundle.zip"
        await storage.upload_bytes(zip_key, zip_bytes, content_type="application/zip")

        rpp_key: str | None = None
        if rpp_text is not None:
            rpp_key = f"{prefix}/project.rpp"
            await storage.upload_bytes(rpp_key, rpp_text.encode("utf-8"), content_type="text/plain")
        sesx_key: str | None = None
        if sesx_text is not None:
            sesx_key = f"{prefix}/project.sesx"
            await storage.upload_bytes(sesx_key, sesx_text.encode("utf-8"), content_type="application/xml")

        return {
            "export_id": export_id,
            "zip_s3_key": zip_key,
            "zip_download_path": f"/api/v1/render/download/{zip_key}",
            "rpp_s3_key": rpp_key,
            "rpp_download_path": f"/api/v1/render/download/{rpp_key}" if rpp_key else None,
            "sesx_s3_key": sesx_key,
            "sesx_download_path": f"/api/v1/render/download/{sesx_key}" if sesx_key else None,
        }

    return asyncio.run(_run())
