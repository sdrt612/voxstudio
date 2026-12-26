from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path

from vox_contracts import CONTRACT_VERSION

ROOT = Path(__file__).resolve().parent.parent
CONTRACTS_DIR = ROOT / "packages" / "contracts"
EXPORT_SCRIPT = CONTRACTS_DIR / "scripts" / "export_schemas.py"
SCHEMA_BUNDLE = CONTRACTS_DIR / "schemas" / "contracts_bundle.json"
GOLDEN_FIXTURES = CONTRACTS_DIR / "fixtures" / "golden_contracts.json"
TS_COMMON = CONTRACTS_DIR / "ts" / "src" / "common.ts"


def _load_export_module():
    spec = importlib.util.spec_from_file_location("export_schemas", EXPORT_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_schema_bundle_matches_exported_pydantic_models() -> None:
    mod = _load_export_module()
    assert SCHEMA_BUNDLE.exists(), "Run export_schemas.py to generate contracts_bundle.json"
    on_disk = json.loads(SCHEMA_BUNDLE.read_text(encoding="utf-8"))
    generated = mod.build_bundle()
    assert on_disk == generated


def test_golden_fixtures_roundtrip_all_pydantic_models() -> None:
    mod = _load_export_module()
    fixtures = json.loads(GOLDEN_FIXTURES.read_text(encoding="utf-8"))
    assert len(fixtures) > 0
    for model_name, payload in fixtures.items():
        model_cls = mod.MODELS[model_name]
        parsed = model_cls.model_validate(payload)
        dumped = parsed.model_dump(mode="json")
        reparsed = model_cls.model_validate(dumped)
        assert reparsed == parsed


def test_contract_version_parity_python_and_ts() -> None:
    ts_text = TS_COMMON.read_text(encoding="utf-8")
    match = re.search(r'CONTRACT_VERSION\s*=\s*"([^"]+)"', ts_text)
    assert match is not None
    assert match.group(1) == CONTRACT_VERSION
