"""Standalone Jimeng (dreamina-canvas) CLI HTTP Bridge Adapter for VoxStudio.

Zero GPU / ML dependencies and zero private HTTP reverse-engineering:
wraps the official locally authenticated `dreamina-canvas` CLI binary (v1.6.1+).

Capabilities exposed:
  - GET  /health          : account credits, VIP tier, CLI version, active bridge canvas
  - GET  /catalog         : audio/music models & paginated Seed Audio 1.5 voice catalog
  - POST /synthesize      : VoxStudio TTSPlugin SPI (Seed Audio 1.5 text-reading & omni-dubbing)
  - POST /generate-music  : SeedMusic 1.0 Preview (30-360s bespoke BGM generation)
  - POST /search          : VoxStudio MediaSearchPlugin SPI (safe non-spending default;
                            only generates music when params.generate is explicitly True)
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import shutil
import tempfile
import time
import uuid
import wave
from pathlib import Path
from typing import Any

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from vox_contracts import (
    AssetKind,
    CopyrightMetadata,
    MediaSearchHit,
    MediaSearchRequest,
    MediaSearchResponse,
    TTSRequest,
    TTSResponse,
)

app = FastAPI(title="VoxStudio Jimeng CLI Bridge Adapter", version="1.0.0")

# ---------------------------------------------------------------------------
# Configuration (via environment variables; zero hardcoded credentials)
# ---------------------------------------------------------------------------

BRIDGE_CANVAS_NAME = "VoxStudio-Audio-Bridge"
DEFAULT_TTS_MODEL = "seed_audio_v1_5"
DEFAULT_MUSIC_MODEL = "seed_music_1.0"

_CACHE_PROJECT_ID: str | None = None
_HEALTH_CACHE: tuple[float, dict[str, Any]] | None = None
_CATALOG_CACHE: tuple[float, dict[str, Any]] | None = None
_UPLOAD_CACHE: dict[tuple[str, str], str] = {}
_SEMAPHORE: asyncio.Semaphore | None = None

_CHAR_PLACEHOLDER_RE = re.compile(r"\{\{char:([^}]+)\}\}")


def _cli_bin() -> str:
    configured = os.environ.get("DREAMINA_CANVAS_BIN", "").strip()
    if configured:
        return configured
    home_bin = Path.home() / ".local" / "bin" / "dreamina-canvas"
    if home_bin.exists():
        return str(home_bin)
    found = shutil.which("dreamina-canvas")
    return found or str(home_bin)


def _cli_profile() -> str:
    return os.environ.get("DREAMINA_PROFILE", "default").strip() or "default"


def _max_credits_tts() -> int:
    return max(1, int(os.environ.get("JIMENG_MAX_CREDITS_TTS", "100")))


def _max_credits_music() -> int:
    return max(1, int(os.environ.get("JIMENG_MAX_CREDITS_MUSIC", "150")))


def _get_semaphore() -> asyncio.Semaphore:
    global _SEMAPHORE
    if _SEMAPHORE is None:
        conc = max(1, int(os.environ.get("JIMENG_MAX_CONCURRENCY", "2")))
        _SEMAPHORE = asyncio.Semaphore(conc)
    return _SEMAPHORE


async def _verify_token(authorization: str | None = Header(default=None)) -> None:
    expected = os.environ.get("JIMENG_ADAPTER_TOKEN", "").strip()
    if not expected:
        return
    token = (authorization or "").strip()
    if token.lower().startswith("bearer "):
        token = token[7:].strip()
    if token != expected:
        raise HTTPException(status_code=401, detail="Invalid or missing JIMENG_ADAPTER_TOKEN")


# ---------------------------------------------------------------------------
# Subprocess Execution & JSON Parsing
# ---------------------------------------------------------------------------

def _parse_cli_json(stdout_text: str) -> dict[str, Any]:
    """Parse final JSON envelope from CLI stdout (tolerates NDJSON event streams)."""
    lines = [ln.strip() for ln in stdout_text.splitlines() if ln.strip()]
    for ln in reversed(lines):
        if ln.startswith("{") and ln.endswith("}"):
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict) and ("ok" in obj or "error" in obj or "event" in obj):
                    return obj
            except json.JSONDecodeError:
                continue
    stripped = stdout_text.strip()
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
    return {}


async def run_cli(*args: str, timeout_s: float = 120.0) -> tuple[int, dict[str, Any], str, str]:
    """Run dreamina-canvas with structured JSON output and non-interactive mode."""
    bin_path = _cli_bin()
    if not Path(bin_path).exists():
        raise HTTPException(
            status_code=503,
            detail=f"dreamina-canvas CLI not found at '{bin_path}'. Install it first.",
        )

    cmd = [bin_path, *args, "--profile", _cli_profile(), "--format", "json", "--non-interactive"]
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 20, {"ok": False, "error": {"code": -1, "message": "CLI subprocess timeout"}}, "", "timeout"

    stdout_s = stdout_b.decode("utf-8", errors="replace")
    stderr_s = stderr_b.decode("utf-8", errors="replace")
    parsed = _parse_cli_json(stdout_s) or _parse_cli_json(stderr_s)
    return int(proc.returncode or 0), parsed, stdout_s, stderr_s


def _extract_resource_id(payload: dict[str, Any]) -> str | None:
    """Extract terminal resourceId from various dreamina-canvas response envelope shapes."""
    data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
    if not isinstance(data, dict):
        return None

    def _from_resources(obj: Any) -> str | None:
        if isinstance(obj, list) and obj:
            first = obj[0]
            if isinstance(first, dict):
                rid = first.get("resourceId") or first.get("resource_id") or first.get("id")
                if rid:
                    return str(rid)
        return None

    for key in ("resources", "outputs"):
        found = _from_resources(data.get(key))
        if found:
            return found

    if isinstance(data.get("resource"), dict):
        rid = data["resource"].get("resourceId") or data["resource"].get("id")
        if rid:
            return str(rid)

    if isinstance(data.get("node"), dict):
        found = _from_resources(data["node"].get("resources"))
        if found:
            return found

    items = data.get("items") or data.get("nodes")
    if isinstance(items, list):
        for item in items:
            if not isinstance(item, dict):
                continue
            found = _from_resources(item.get("resources"))
            if found:
                return found
            if isinstance(item.get("node"), dict):
                found = _from_resources(item["node"].get("resources"))
                if found:
                    return found

    rid = data.get("resourceId") or data.get("resource_id")
    return str(rid) if rid else None


def _extract_node_id(payload: dict[str, Any]) -> str | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
    if not isinstance(data, dict):
        return None
    if isinstance(data.get("node"), dict) and data["node"].get("nodeId"):
        return str(data["node"]["nodeId"])
    nid = data.get("nodeId") or data.get("node_id")
    if nid:
        return str(nid)
    partial = payload.get("partialData")
    if isinstance(partial, dict):
        items = partial.get("items")
        if isinstance(items, list) and items and isinstance(items[0], dict) and items[0].get("nodeId"):
            return str(items[0]["nodeId"])
    return None


def _raise_for_cli_error(rc: int, payload: dict[str, Any], stderr_s: str, *, submit_id: str | None = None) -> None:
    if rc == 10:
        cc = payload.get("creditConfirmation") if isinstance(payload.get("creditConfirmation"), dict) else {}
        raise HTTPException(
            status_code=402,
            detail={
                "reason": "credit_confirmation_required",
                "message": "即梦积分确认未通过或预估积分超出安全上限",
                "minimumCreditCeiling": cc.get("minimumCreditCeiling"),
                "nodeId": _extract_node_id(payload),
                "submitId": submit_id,
                "error": payload.get("error"),
            },
        )
    if rc == 11:
        raise HTTPException(
            status_code=401,
            detail="即梦 CLI 登录态已过期或未授权，请在宿主机重新执行 dreamina-canvas auth login",
        )
    err = payload.get("error") if isinstance(payload.get("error"), dict) else {}
    msg = err.get("message") or stderr_s.strip() or f"dreamina-canvas exited with code {rc}"
    print(f"[jimeng-cli-bridge] ERROR rc={rc} submit_id={submit_id} msg={msg} stderr={stderr_s[:240]!r}", flush=True)
    raise HTTPException(status_code=502, detail={"message": msg, "code": err.get("code"), "submitId": submit_id})


# ---------------------------------------------------------------------------
# Bridge Canvas & Media Helpers
# ---------------------------------------------------------------------------

async def ensure_project_id() -> str:
    global _CACHE_PROJECT_ID
    env_pid = os.environ.get("JIMENG_PROJECT_ID", "").strip()
    if env_pid:
        return env_pid
    if _CACHE_PROJECT_ID:
        return _CACHE_PROJECT_ID

    rc, ls_res, _, _ = await run_cli("canvas", "ls", timeout_s=30.0)
    if rc == 0 and ls_res.get("ok"):
        items = (ls_res.get("data") or {}).get("items") or []
        for item in items:
            if not isinstance(item, dict):
                continue
            title = str(item.get("name") or item.get("title") or "")
            if title == BRIDGE_CANVAS_NAME:
                pid = item.get("projectId") or item.get("id")
                if pid:
                    _CACHE_PROJECT_ID = str(pid)
                    return _CACHE_PROJECT_ID

    rc, cr_res, _, stderr_s = await run_cli("canvas", "create", BRIDGE_CANVAS_NAME, "--use", timeout_s=30.0)
    if rc != 0 or not cr_res.get("ok"):
        _raise_for_cli_error(rc, cr_res, stderr_s)
    data = cr_res.get("data") or {}
    pid = (
        data.get("projectId")
        or (data.get("canvas") or {}).get("projectId")
        or (data.get("currentCanvas") or {}).get("canvas", {}).get("projectId")
        or data.get("id")
    )
    if not pid:
        raise HTTPException(status_code=502, detail=f"Failed to determine created Jimeng canvas projectId: {data}")
    _CACHE_PROJECT_ID = str(pid)
    return _CACHE_PROJECT_ID


async def _fetch_url_bytes(url: str) -> bytes:
    async with httpx.AsyncClient(timeout=45.0, follow_redirects=True) as client:
        resp = await client.get(url)
        resp.raise_for_status()
        return resp.content


def _convert_audio_to_wav48k(src_path: Path, dst_path: Path) -> None:
    """Transcode any audio file to 48kHz/24-bit stereo/mono WAV via ffmpeg."""
    import subprocess

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        shutil.copyfile(src_path, dst_path)
        return
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-i",
            str(src_path),
            "-ar",
            "48000",
            "-acodec",
            "pcm_s24le",
            str(dst_path),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _convert_ref_audio_for_seed(raw_bytes: bytes, tmp_dir: Path, stem: str) -> Path:
    """Ensure uploaded reference audio matches Seed Audio 1.5 wav/mp3 constraints."""
    import subprocess

    src_path = tmp_dir / f"{stem}_in.bin"
    src_path.write_bytes(raw_bytes)
    out_wav = tmp_dir / f"{stem}.wav"
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        # Clamp reference audio <= 30s to satisfy Seed Audio 1.5 per-audio limit.
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-i",
                str(src_path),
                "-t",
                "30",
                "-ar",
                "24000",
                "-ac",
                "1",
                "-acodec",
                "pcm_s16le",
                str(out_wav),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return out_wav
    return src_path.rename(out_wav)


def _probe_wav_duration_ms(wav_path: Path) -> tuple[int, int]:
    """Read WAV duration (ms) and sample rate via soundfile or stdlib wave."""
    try:
        import soundfile as sf  # type: ignore

        info = sf.info(str(wav_path))
        return max(100, int(round(info.duration * 1000))), int(info.samplerate)
    except Exception:
        try:
            with wave.open(str(wav_path), "rb") as wf:
                frames = wf.getnframes()
                sr = wf.getframerate() or 48000
                return max(100, int(round((frames / sr) * 1000))), int(sr)
        except Exception:
            return 1000, 48000


async def upload_reference_media(
    project_id: str,
    raw_bytes: bytes,
    media_type: str,
    label: str,
) -> str:
    digest = hashlib.sha256(raw_bytes).hexdigest()
    cache_key = (project_id, digest)
    if cache_key in _UPLOAD_CACHE:
        return _UPLOAD_CACHE[cache_key]

    with tempfile.TemporaryDirectory(prefix="jimeng_ref_") as tmp:
        tmp_dir = Path(tmp)
        if media_type == "audio":
            upload_path = _convert_ref_audio_for_seed(raw_bytes, tmp_dir, "ref")
        else:
            upload_path = tmp_dir / "ref.mp4"
            upload_path.write_bytes(raw_bytes)

        rc, res, _, stderr_s = await run_cli(
            "resource",
            "upload",
            "--project-id",
            project_id,
            "--file",
            str(upload_path),
            "--type",
            media_type,
            "--name",
            label[:60] or f"vox_{media_type}",
            timeout_s=120.0,
        )
        if rc != 0 or not res.get("ok"):
            _raise_for_cli_error(rc, res, stderr_s)
        rid = _extract_resource_id(res)
        if not rid:
            raise HTTPException(status_code=502, detail=f"Upload succeeded without resourceId: {res}")
        _UPLOAD_CACHE[cache_key] = rid
        return rid


async def load_and_normalize_wav(project_id: str, resource_id: str) -> tuple[bytes, int, int]:
    """Resolve download URL via CLI (fast & reliable) and fallback to direct CLI download, then normalize to 48kHz/24-bit WAV."""
    with tempfile.TemporaryDirectory(prefix="jimeng_dl_") as tmp:
        tmp_dir = Path(tmp)
        raw_out = tmp_dir / "generated.audio"

        downloaded = False
        rc_u, url_res, _, _ = await run_cli(
            "resource",
            "download",
            resource_id,
            "--project-id",
            project_id,
            "--url-only",
            timeout_s=30.0,
        )
        if rc_u == 0 and url_res.get("ok"):
            dl_url = str((url_res.get("data") or {}).get("downloadUrl") or "").strip()
            if dl_url.startswith("http"):
                try:
                    raw_bytes = await _fetch_url_bytes(dl_url)
                    if raw_bytes:
                        raw_out.write_bytes(raw_bytes)
                        downloaded = True
                except Exception as exc:
                    print(f"[jimeng-cli-bridge] httpx download fallback after error: {exc}", flush=True)

        if not downloaded:
            rc, res, _, stderr_s = await run_cli(
                "resource",
                "download",
                resource_id,
                "--project-id",
                project_id,
                "--output",
                str(raw_out),
                timeout_s=120.0,
            )
            if rc != 0 or not res.get("ok"):
                _raise_for_cli_error(rc, res, stderr_s)

        if not raw_out.exists() or raw_out.stat().st_size == 0:
            raise HTTPException(status_code=502, detail=f"Downloaded audio file is empty for resource '{resource_id}'")

        wav_out = tmp_dir / "normalized.wav"
        _convert_audio_to_wav48k(raw_out, wav_out)
        dur_ms, sr = _probe_wav_duration_ms(wav_out)
        return wav_out.read_bytes(), dur_ms, sr


async def _run_and_wait_audio(
    create_args: list[str],
    *,
    project_id: str,
    submit_id: str,
    timeout_s: float = 480.0,
) -> tuple[str | None, str, dict[str, Any]]:
    """Submit audio creation and safely recover via `operation wait` on exit code 20."""
    rc, res, _, stderr_s = await run_cli(*create_args, timeout_s=timeout_s + 30.0)
    if rc == 20:
        # Accepted but wait interrupted/timed out: MUST observe same submit_id, NEVER re-submit!
        rc_w, res_w, _, stderr_w = await run_cli(
            "operation",
            "wait",
            submit_id,
            "--project-id",
            project_id,
            "--timeout",
            "3m",
            timeout_s=210.0,
        )
        if rc_w != 0 or not res_w.get("ok"):
            _raise_for_cli_error(rc_w, res_w, stderr_w, submit_id=submit_id)
        res = res_w
    elif rc != 0 or not res.get("ok"):
        _raise_for_cli_error(rc, res, stderr_s, submit_id=submit_id)

    rid = _extract_resource_id(res)
    if not rid:
        # Fallback: wait explicitly once on submit_id to read final resources
        rc_w, res_w, _, stderr_w = await run_cli(
            "operation",
            "wait",
            submit_id,
            "--project-id",
            project_id,
            "--timeout",
            "2m",
            timeout_s=150.0,
        )
        if rc_w != 0 or not res_w.get("ok"):
            _raise_for_cli_error(rc_w, res_w, stderr_w, submit_id=submit_id)
        rid = _extract_resource_id(res_w)
        res = res_w

    if not rid:
        raise HTTPException(
            status_code=502,
            detail={"message": "Generation finished without resourceId", "submitId": submit_id, "payload": res},
        )
    return _extract_node_id(res), rid, res


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@app.get("/health")
async def health() -> dict[str, Any]:
    global _HEALTH_CACHE
    now = time.monotonic()
    if _HEALTH_CACHE and now - _HEALTH_CACHE[0] < 30.0:
        return _HEALTH_CACHE[1]

    rc_v, ver_res, _, _ = await run_cli("version", timeout_s=15.0)
    cli_version = (ver_res.get("data") or {}).get("version") if rc_v == 0 else None

    rc_a, acc_res, _, _ = await run_cli("auth", "account", timeout_s=20.0)
    if rc_a != 0 or not acc_res.get("ok"):
        body = {
            "status": "auth_required",
            "adapter": "jimeng-cli-bridge",
            "cli_version": cli_version,
            "account": None,
            "project_id": _CACHE_PROJECT_ID or os.environ.get("JIMENG_PROJECT_ID") or None,
            "max_credits_tts": _max_credits_tts(),
            "max_credits_music": _max_credits_music(),
            "error": (acc_res.get("error") or {}).get("message") or "Authentication required",
        }
        _HEALTH_CACHE = (now, body)
        return body

    acc = acc_res.get("data") or {}
    body = {
        "status": "ok",
        "adapter": "jimeng-cli-bridge",
        "cli_version": cli_version,
        "account": {
            "display_name": acc.get("displayName"),
            "available_credits": acc.get("availableCredits"),
            "is_vip": bool(acc.get("isVip")),
            "vip_level": acc.get("vipLevel"),
            "vip_expires_at": acc.get("vipLevelExpiresAt"),
        },
        "project_id": _CACHE_PROJECT_ID or os.environ.get("JIMENG_PROJECT_ID") or None,
        "default_tts_model": DEFAULT_TTS_MODEL,
        "default_music_model": DEFAULT_MUSIC_MODEL,
        "max_credits_tts": _max_credits_tts(),
        "max_credits_music": _max_credits_music(),
    }
    _HEALTH_CACHE = (now, body)
    return body


@app.get("/catalog", dependencies=[Depends(_verify_token)])
async def catalog(refresh: bool = False) -> dict[str, Any]:
    global _CATALOG_CACHE
    now = time.monotonic()
    if not refresh and _CATALOG_CACHE and now - _CATALOG_CACHE[0] < 600.0:
        return _CATALOG_CACHE[1]

    rc_m, models_res, _, stderr_m = await run_cli("model", "ls", "--type", "audio", timeout_s=30.0)
    if rc_m != 0 or not models_res.get("ok"):
        _raise_for_cli_error(rc_m, models_res, stderr_m)
    models = (models_res.get("data") or {}).get("items") or []

    voices: list[dict[str, Any]] = []
    offset = 0
    for _ in range(5):
        args = ["voice", "ls", "--model", DEFAULT_TTS_MODEL]
        if offset > 0:
            args.extend(["--offset", str(offset)])
        rc_v, voices_res, _, _ = await run_cli(*args, timeout_s=30.0)
        if rc_v != 0 or not voices_res.get("ok"):
            break
        block = ((voices_res.get("data") or {}).get("models") or {}).get(DEFAULT_TTS_MODEL) or {}
        items = block.get("items") or []
        voices.extend(items)
        if not block.get("hasMore") or not block.get("nextOffset"):
            break
        next_off = int(block["nextOffset"])
        if next_off <= offset:
            break
        offset = next_off

    body = {
        "models": models,
        "voices": voices,
        "voice_count": len(voices),
        "default_tts_model": DEFAULT_TTS_MODEL,
        "default_music_model": DEFAULT_MUSIC_MODEL,
    }
    _CATALOG_CACHE = (now, body)
    return body


class GenerateMusicRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    duration_s: int = Field(default=60, ge=30, le=360)
    title: str | None = None
    credit_ceiling: int | None = Field(default=None, ge=1)


async def _generate_music_impl(req: GenerateMusicRequest) -> dict[str, Any]:
    project_id = await ensure_project_id()
    submit_id = str(uuid.uuid4())
    cap = _max_credits_music()
    ceiling = min(int(req.credit_ceiling or cap), cap * 4)
    duration_s = max(30, min(360, int(req.duration_s)))

    args = [
        "node",
        "create",
        "audio",
        "--project-id",
        project_id,
        "--mode",
        "music",
        "--model",
        DEFAULT_MUSIC_MODEL,
        "--duration",
        str(duration_s),
        "--prompt",
        req.prompt.strip(),
        "--title",
        (req.title or f"BGM {duration_s}s")[:60],
        "--submit-id",
        submit_id,
        "--run",
        "--credit-ceiling",
        str(ceiling),
        "--wait",
        "--timeout",
        "8m",
    ]
    async with _get_semaphore():
        node_id, resource_id, _ = await _run_and_wait_audio(
            args,
            project_id=project_id,
            submit_id=submit_id,
        )
        wav_bytes, dur_ms, sr = await load_and_normalize_wav(project_id, resource_id)

    return {
        "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
        "duration_ms": dur_ms,
        "sample_rate": sr,
        "bit_depth": 24,
        "metadata": {
            "adapter": "jimeng-cli-bridge",
            "model": DEFAULT_MUSIC_MODEL,
            "mode": "music",
            "project_id": project_id,
            "node_id": node_id,
            "resource_id": resource_id,
            "submit_id": submit_id,
            "requested_duration_s": duration_s,
        },
    }


@app.post("/generate-music", dependencies=[Depends(_verify_token)])
async def generate_music(request: GenerateMusicRequest) -> dict[str, Any]:
    return await _generate_music_impl(request)


@app.post("/synthesize", response_model=TTSResponse, dependencies=[Depends(_verify_token)])
async def synthesize(request: TTSRequest) -> TTSResponse:
    params = dict(request.params or {})
    model = str(params.get("model") or DEFAULT_TTS_MODEL).strip() or DEFAULT_TTS_MODEL

    if params.get("mode") == "music" or model == DEFAULT_MUSIC_MODEL:
        dur_s = int(params.get("duration_s") or ((request.target_duration_ms or 60000) // 1000))
        res = await _generate_music_impl(
            GenerateMusicRequest(
                prompt=request.text,
                duration_s=max(30, min(360, dur_s)),
                title=str(params.get("title") or "SeedMusic BGM"),
                credit_ceiling=int(params["credit_ceiling"]) if params.get("credit_ceiling") else None,
            )
        )
        return TTSResponse(
            audio_b64=res["audio_b64"],
            duration_ms=res["duration_ms"],
            sample_rate=res["sample_rate"],
            bit_depth=res["bit_depth"],
            metadata=res["metadata"],
        )

    raw_refs = list(params.get("reference_audios") or [])
    has_audio_refs = bool(raw_refs or request.reference_audio_url)
    has_video_ref = bool(request.reference_video_url)
    is_omni = (
        params.get("scenario") == "omni-dubbing"
        or params.get("mode") == "omni_scene"
        or len(request.text) > 300
        or has_audio_refs
        or has_video_ref
    )
    scenario = "omni-dubbing" if is_omni else "text-reading"

    project_id = await ensure_project_id()
    prompt_text = request.text.strip()
    ref_flags: list[str] = []
    char_ref_map: dict[str, str] = {}

    async with _get_semaphore():
        if scenario == "omni-dubbing":
            # Upload up to 6 character / voice reference audios
            audio_uploads = 0
            for item in raw_refs:
                if audio_uploads >= 6:
                    break
                if not isinstance(item, dict):
                    continue
                char_name = str(item.get("name") or f"角色{audio_uploads + 1}").strip()
                raw_b: bytes | None = None
                if item.get("audio_b64"):
                    raw_b = base64.b64decode(str(item["audio_b64"]))
                elif item.get("audio_url"):
                    raw_b = await _fetch_url_bytes(str(item["audio_url"]))
                if not raw_b:
                    continue
                rid = await upload_reference_media(project_id, raw_b, "audio", f"voice_{char_name}")
                ref_flags.extend(["--ref", f"res:{rid}"])
                char_ref_map[char_name] = rid
                audio_uploads += 1

            if request.reference_audio_url and audio_uploads < 6:
                raw_b = await _fetch_url_bytes(request.reference_audio_url)
                rid = await upload_reference_media(project_id, raw_b, "audio", "ref_audio")
                ref_flags.extend(["--ref", f"res:{rid}"])
                char_ref_map.setdefault("默认", rid)
                audio_uploads += 1

            if request.reference_video_url:
                raw_v = await _fetch_url_bytes(request.reference_video_url)
                vid_rid = await upload_reference_media(project_id, raw_v, "video", "ref_video")
                ref_flags.extend(["--ref", f"res:{vid_rid}"])

            # Replace {{char:<name>}} anchors with Jimeng {{res:<resourceId>}} placeholders
            def _sub_char(match: re.Match[str]) -> str:
                cname = match.group(1).strip()
                rid = char_ref_map.get(cname)
                return f"{{{{res:{rid}}}}}" if rid else cname

            prompt_text = _CHAR_PLACEHOLDER_RE.sub(_sub_char, prompt_text)
        else:
            # text-reading rejects references and requires prompt <= 300 chars and voice_id
            prompt_text = prompt_text[:300]
            prompt_text = _CHAR_PLACEHOLDER_RE.sub(lambda m: m.group(1).strip(), prompt_text)

        raw_voice_id = (request.voice_id or params.get("voice_id") or "").strip()
        voice_id: str | None = raw_voice_id if (raw_voice_id.isdigit() and int(raw_voice_id) > 0) else None
        if scenario == "text-reading" and not voice_id:
            # Resolve non-numeric (e.g. MiniMax) or missing voice_id to a valid official numeric voiceId
            try:
                cat = await catalog(refresh=False)
                cat_voices = list(cat.get("voices") or [])
                hint_female = any(h in raw_voice_id.lower() for h in ("female", "shaonv", "chengshu", "yujie", "女"))
                hint_male = any(h in raw_voice_id.lower() for h in ("male", "男"))
                chosen = None
                for v in cat_voices:
                    vid = str(v.get("voiceId") or "").strip()
                    if not (vid.isdigit() and int(vid) > 0):
                        continue
                    tag_blob = " ".join(
                        [str(v.get("voiceName") or "")]
                        + [str(tv) for tv in (v.get("tags") or {}).values()]
                    ).lower()
                    if hint_female and ("女" in tag_blob or "female" in tag_blob):
                        chosen = vid
                        break
                    if hint_male and ("男" in tag_blob or "male" in tag_blob):
                        chosen = vid
                        break
                if not chosen:
                    for v in cat_voices:
                        vid = str(v.get("voiceId") or "").strip()
                        if vid.isdigit() and int(vid) > 0:
                            chosen = vid
                            break
                voice_id = chosen
            except Exception as exc:
                print(f"[jimeng-cli-bridge] WARN voice fallback lookup failed: {exc}", flush=True)
        elif scenario == "omni-dubbing" and raw_voice_id and not voice_id:
            print(f"[jimeng-cli-bridge] INFO ignoring non-numeric voice_id={raw_voice_id!r} for omni-dubbing", flush=True)

        submit_id = str(uuid.uuid4())
        cap = _max_credits_tts()
        ceiling = min(int(params.get("credit_ceiling") or cap), cap * 4)

        args = [
            "node",
            "create",
            "audio",
            "--project-id",
            project_id,
            "--mode",
            "tts",
            "--model",
            model,
        ]
        if model in {"seed_audio_v1_5", "seed_audio_v1"}:
            args.extend(["--scenario", scenario])
        if voice_id:
            args.extend(["--voice-id", voice_id])
        args.extend(ref_flags)
        args.extend(
            [
                "--prompt",
                prompt_text,
                "--title",
                str(params.get("title") or f"SeedAudio {scenario}")[:60],
                "--submit-id",
                submit_id,
                "--run",
                "--credit-ceiling",
                str(ceiling),
                "--wait",
                "--timeout",
                "8m",
            ]
        )

        node_id, resource_id, _ = await _run_and_wait_audio(
            args,
            project_id=project_id,
            submit_id=submit_id,
        )
        wav_bytes, dur_ms, sr = await load_and_normalize_wav(project_id, resource_id)

    return TTSResponse(
        audio_b64=base64.b64encode(wav_bytes).decode("ascii"),
        duration_ms=dur_ms,
        sample_rate=sr,
        bit_depth=24,
        metadata={
            "adapter": "jimeng-cli-bridge",
            "model": model,
            "scenario": scenario,
            "project_id": project_id,
            "node_id": node_id,
            "resource_id": resource_id,
            "submit_id": submit_id,
            "bound_char_refs": list(char_ref_map.keys()),
        },
    )


@app.post("/search", response_model=MediaSearchResponse, dependencies=[Depends(_verify_token)])
async def search(request: MediaSearchRequest) -> MediaSearchResponse:
    """Safe non-spending MediaSearchPlugin endpoint.

    Passive searches return an informational descriptor without spending Jimeng credits.
    Pass `params: {"generate": true, "duration_s": 60}` to actively synthesize music.
    """
    params = dict(request.params or {})
    if params.get("generate") is not True:
        return MediaSearchResponse(hits=[], total=0)

    dur_s = max(30, min(360, int(params.get("duration_s") or 60)))
    music = await _generate_music_impl(
        GenerateMusicRequest(
            prompt=request.query,
            duration_s=dur_s,
            title=f"SeedMusic: {request.query[:24]}",
            credit_ceiling=int(params["credit_ceiling"]) if params.get("credit_ceiling") else None,
        )
    )
    meta = music["metadata"]
    hit = MediaSearchHit(
        asset_id=str(meta["resource_id"]),
        title=f"SeedMusic 1.0 · {request.query[:30]}",
        kind=AssetKind.BGM,
        preview_url=None,
        download_url=None,
        duration_ms=int(music["duration_ms"]),
        score=1.0,
        mood_tags=[request.mood] if request.mood else [],
        copyright=CopyrightMetadata(
            source="jimeng-seed-music",
            license_type="ai_generated",
            attribution="Jimeng SeedMusic 1.0 Preview",
            commercial_allowed=True,
            tags=["seed_music_1.0", "bgm"],
        ),
    )
    return MediaSearchResponse(hits=[hit], total=1)
