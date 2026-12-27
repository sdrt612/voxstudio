from __future__ import annotations

import asyncio
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


class StorageBackend(ABC):
    @abstractmethod
    async def ensure_bucket(self) -> None:
        raise NotImplementedError

    @abstractmethod
    async def upload_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        raise NotImplementedError

    @abstractmethod
    async def download_bytes(self, key: str) -> bytes:
        raise NotImplementedError

    @abstractmethod
    async def head_object(self, key: str) -> dict[str, Any]:
        raise NotImplementedError

    @abstractmethod
    def stream_byte_range(
        self,
        key: str,
        start: int,
        end: int,
        chunk_size: int = 262144,
    ) -> AsyncIterator[bytes]:
        raise NotImplementedError

    @abstractmethod
    async def delete_object(self, key: str) -> None:
        raise NotImplementedError

    @abstractmethod
    async def generate_presigned_url(self, key: str, expires_in_s: int = 3600) -> str:
        raise NotImplementedError

    @abstractmethod
    async def health_check(self) -> dict[str, Any]:
        raise NotImplementedError


class RustFSStorageService(StorageBackend):
    """Path-style S3 client targeting RustFS via boto3."""

    def __init__(
        self,
        endpoint_url: str,
        access_key: str,
        secret_key: str,
        bucket: str,
        region: str = "us-east-1",
    ) -> None:
        self.endpoint_url = endpoint_url
        self.bucket = bucket
        self.region = region
        self.client_config = Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            retries={"max_attempts": 3, "mode": "standard"},
        )
        self.s3 = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name=region,
            config=self.client_config,
        )

    def _ensure_bucket_sync(self) -> None:
        try:
            self.s3.head_bucket(Bucket=self.bucket)
        except ClientError:
            self.s3.create_bucket(Bucket=self.bucket)

    async def ensure_bucket(self) -> None:
        await asyncio.to_thread(self._ensure_bucket_sync)

    async def upload_bytes(
        self,
        key: str,
        data: bytes,
        content_type: str = "application/octet-stream",
    ) -> str:
        await asyncio.to_thread(
            self.s3.put_object,
            Bucket=self.bucket,
            Key=key,
            Body=data,
            ContentType=content_type,
        )
        return key

    async def download_bytes(self, key: str) -> bytes:
        def _get() -> bytes:
            resp = self.s3.get_object(Bucket=self.bucket, Key=key)
            return resp["Body"].read()

        return await asyncio.to_thread(_get)

    async def head_object(self, key: str) -> dict[str, Any]:
        resp = await asyncio.to_thread(self.s3.head_object, Bucket=self.bucket, Key=key)
        return {
            "size": int(resp.get("ContentLength", 0)),
            "content_type": str(resp.get("ContentType", "application/octet-stream")),
        }

    async def stream_byte_range(
        self,
        key: str,
        start: int,
        end: int,
        chunk_size: int = 262144,
    ) -> AsyncIterator[bytes]:
        def _open_body():
            resp = self.s3.get_object(
                Bucket=self.bucket,
                Key=key,
                Range=f"bytes={start}-{end}",
            )
            return resp["Body"]

        body = await asyncio.to_thread(_open_body)
        try:
            while True:
                chunk = await asyncio.to_thread(body.read, chunk_size)
                if not chunk:
                    break
                yield chunk
        finally:
            await asyncio.to_thread(body.close)

    async def delete_object(self, key: str) -> None:
        await asyncio.to_thread(self.s3.delete_object, Bucket=self.bucket, Key=key)

    async def generate_presigned_url(self, key: str, expires_in_s: int = 3600) -> str:
        return await asyncio.to_thread(
            self.s3.generate_presigned_url,
            ClientMethod="get_object",
            Params={"Bucket": self.bucket, "Key": key},
            ExpiresIn=expires_in_s,
        )

    async def health_check(self) -> dict[str, Any]:
        try:
            await asyncio.to_thread(self.s3.head_bucket, Bucket=self.bucket)
            return {"status": "ok", "backend": "rustfs", "bucket": self.bucket}
        except Exception as exc:
            return {"status": "error", "backend": "rustfs", "error": str(exc)}


class InMemoryStorageService(StorageBackend):
    """Test-only in-memory storage adapter mirroring RustFSStorageService semantics."""

    def __init__(self, bucket: str = "voxstudio-test") -> None:
        self.bucket = bucket
        self._objects: dict[str, tuple[bytes, str]] = {}

    async def ensure_bucket(self) -> None:
        return None

    async def upload_bytes(
        self,
        key: str,
        data: bytes,
        content_type: str = "application/octet-stream",
    ) -> str:
        self._objects[key] = (data, content_type)
        return key

    async def download_bytes(self, key: str) -> bytes:
        if key not in self._objects:
            raise KeyError(f"Object not found: {key}")
        return self._objects[key][0]

    async def head_object(self, key: str) -> dict[str, Any]:
        if key not in self._objects:
            raise KeyError(f"Object not found: {key}")
        data, ct = self._objects[key]
        return {"size": len(data), "content_type": ct}

    async def stream_byte_range(
        self,
        key: str,
        start: int,
        end: int,
        chunk_size: int = 262144,
    ) -> AsyncIterator[bytes]:
        if key not in self._objects:
            raise KeyError(f"Object not found: {key}")
        data = self._objects[key][0][start : end + 1]
        for offset in range(0, len(data), chunk_size):
            yield data[offset : offset + chunk_size]

    async def delete_object(self, key: str) -> None:
        self._objects.pop(key, None)

    async def generate_presigned_url(self, key: str, expires_in_s: int = 3600) -> str:
        return f"memory://{self.bucket}/{key}?expires={expires_in_s}"

    async def health_check(self) -> dict[str, Any]:
        return {"status": "ok", "backend": "memory", "bucket": self.bucket}
