from __future__ import annotations

import asyncio
import base64
import os
from typing import Any

from celery import Celery

from vox_contracts import CONTRACT_VERSION, AssetKind, TimelineJSON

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

    return _SyncS3Adapter()


@celery_app.task(name="vox_media_worker.ping")
def ping() -> dict[str, str]:
    return {"status": "ok", "service": "vox-media-worker", "contract_version": CONTRACT_VERSION}


@celery_app.task(name="vox_media_worker.ingest_asset")
def ingest_asset_task(
    *,
    asset_id: str,
    name: str,
    kind: str,
    raw_audio_b64: str,
    project_id: str | None = None,
    input_ext: str = ".wav",
) -> dict[str, Any]:
    from .ingest import ingest_audio_asset

    storage = _create_rustfs_storage()
    asset = asyncio.run(
        ingest_audio_asset(
            base64.b64decode(raw_audio_b64),
            storage,
            asset_id=asset_id,
            name=name,
            kind=AssetKind(kind),
            project_id=project_id,
            input_ext=input_ext,
        )
    )
    return asset.model_dump(mode="json")


@celery_app.task(name="vox_media_worker.render_timeline")
def render_timeline_task(
    *,
    timeline_dict: dict[str, Any],
    asset_s3_keys: dict[str, str],
    output_asset_id: str,
    output_name: str = "rendered_master",
    project_id: str | None = None,
) -> dict[str, Any]:
    from .ingest import ingest_audio_asset
    from .renderer import render_timeline

    storage = _create_rustfs_storage()
    timeline = TimelineJSON.model_validate(timeline_dict)

    async def _run() -> dict[str, Any]:
        async def _loader(aid: str) -> bytes:
            return await storage.download_bytes(asset_s3_keys[aid])

        wav_bytes, report = await render_timeline(timeline, _loader)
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
