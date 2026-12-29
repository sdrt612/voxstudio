#!/usr/bin/env python3
"""Controlled CLI inside VoxStudio isolated audio sandbox.

Communicates strictly over the host-bound Unix Domain Socket `/run/vox/proxy.sock`.
Zero database credentials, zero RustFS keys, and zero external AI API keys exist here.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any

import httpx

SOCKET_PATH = os.environ.get("VOX_PROXY_SOCKET", "/run/vox/proxy.sock")
PROXY_BASE = "http://vox-proxy"


def _post(path: str, payload: dict[str, Any], timeout: float = 120.0) -> dict[str, Any]:
    if not os.path.exists(SOCKET_PATH):
        raise SystemExit(f"ERROR: proxy socket not mounted at {SOCKET_PATH}")
    transport = httpx.HTTPTransport(uds=SOCKET_PATH)
    with httpx.Client(transport=transport, base_url=PROXY_BASE, timeout=timeout) as client:
        resp = client.post(path, json=payload)
        try:
            data = resp.json()
        except Exception:
            data = {"ok": False, "error": resp.text}
        if resp.status_code >= 400:
            print(json.dumps({"ok": False, "status_code": resp.status_code, **data}, ensure_ascii=False, indent=2))
            raise SystemExit(1)
        return data


def main() -> None:
    parser = argparse.ArgumentParser(prog="vox", description="VoxStudio sandbox audio proxy CLI")
    sub = parser.add_subparsers(dest="group", required=True)

    # vox ai <action> --json '{...}'
    p_ai = sub.add_parser("ai", help="Invoke controlled VoxStudio AI plugin via host proxy")
    p_ai.add_argument("action", choices=["tts", "seed_audio", "sfx_search", "asr"])
    p_ai.add_argument("--episode", default=None)
    p_ai.add_argument("--json", dest="params_json", default="{}")

    # vox asset fetch <asset_id> --episode <ep_id>
    p_asset = sub.add_parser("asset", help="Fetch permitted audio assets into /workspace")
    p_asset_sub = p_asset.add_subparsers(dest="asset_cmd", required=True)
    p_fetch = p_asset_sub.add_parser("fetch")
    p_fetch.add_argument("asset_id")
    p_fetch.add_argument("--episode", required=True)

    # vox audio inspect <file_path> [--episode ...] [--expected-text ...] [--target-lufs -23]
    p_audio = sub.add_parser("audio", help="Inspect audio quality via host QA service")
    p_audio_sub = p_audio.add_subparsers(dest="audio_cmd", required=True)
    p_insp = p_audio_sub.add_parser("inspect")
    p_insp.add_argument("file_path")
    p_insp.add_argument("--episode", default=None)
    p_insp.add_argument("--expected-text", default=None)
    p_insp.add_argument("--target-lufs", type=float, default=-23.0)
    p_insp.add_argument("--target-duration-sec", type=float, default=None)

    # vox apply --episode <ep_id> --summary '...'
    p_apply = sub.add_parser("apply", help="Atomically validate and apply workspace edits to VoxStudio")
    p_apply.add_argument("--episode", required=True)
    p_apply.add_argument("--summary", required=True)
    p_apply.add_argument("--no-snapshot", action="store_true")

    args = parser.parse_args()
    if args.group == "ai":
        try:
            params = json.loads(args.params_json)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"Invalid --json payload: {exc}") from exc
        out = _post("/proxy/ai/invoke", {"action": args.action, "episode_id": args.episode, "params": params})
    elif args.group == "asset" and args.asset_cmd == "fetch":
        out = _post("/proxy/assets/fetch", {"asset_id": args.asset_id, "episode_id": args.episode})
    elif args.group == "audio" and args.audio_cmd == "inspect":
        out = _post(
            "/proxy/audio/inspect",
            {
                "file_path": args.file_path,
                "episode_id": args.episode,
                "expected_text": args.expected_text,
                "target_lufs": args.target_lufs,
                "target_duration_sec": args.target_duration_sec,
            },
        )
    elif args.group == "apply":
        out = _post(
            "/proxy/workspace/apply",
            {
                "episode_id": args.episode,
                "summary": args.summary,
                "create_snapshot": not args.no_snapshot,
            },
        )
    else:
        raise SystemExit(2)

    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
