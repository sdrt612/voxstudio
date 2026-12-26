from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request

from vox_contracts import CONTRACT_VERSION

from ..core.database import check_db_health

router = APIRouter(tags=["health"])


@router.get("/health")
async def health(request: Request) -> dict[str, Any]:
    db_status = await check_db_health(request.app.state.engine)
    valkey_status = await request.app.state.limiter.health_check()
    rustfs_status = await request.app.state.storage.health_check()

    all_ok = all(c.get("status") == "ok" for c in (db_status, valkey_status, rustfs_status))
    return {
        "status": "ok" if all_ok else "degraded",
        "service": "voxstudio-api",
        "contract_version": CONTRACT_VERSION,
        "components": {
            "database": db_status,
            "valkey": valkey_status,
            "rustfs": rustfs_status,
        },
    }
