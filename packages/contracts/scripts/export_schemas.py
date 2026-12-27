from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from vox_contracts import (
    CONTRACT_VERSION,
    ASRQARequest,
    ASRQAResponse,
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    AudioProcessOperation,
    AudioProcessRequest,
    AudioProcessResponse,
    AssetKind,
    BroadcastPackaging,
    CanvasGraph,
    CanvasNodeType,
    CharacterBible,
    CreationSkill,
    EffectTier,
    Episode,
    LLMRequest,
    LLMResponse,
    LoudnessPreset,
    MediaAsset,
    MediaSearchRequest,
    MediaSearchResponse,
    PeaksData,
    PluginCapability,
    PluginConfig,
    PluginConfigCreate,
    PluginConfigUpdate,
    PluginProviderType,
    Project,
    ProjectMode,
    ProjectRole,
    QuickPromptTemplate,
    ReviewAnnotation,
    ReviewStage,
    ReviewStatus,
    ScriptIR,
    SystemPromptTemplate,
    TimelineJSON,
    TrackType,
    TTSRequest,
    TTSResponse,
    WebhookEnvelope,
)

MODELS: dict[str, type[BaseModel]] = {
    "BroadcastPackaging": BroadcastPackaging,
    "Project": Project,
    "Episode": Episode,
    "SystemPromptTemplate": SystemPromptTemplate,
    "CreationSkill": CreationSkill,
    "QuickPromptTemplate": QuickPromptTemplate,
    "MediaAsset": MediaAsset,
    "PeaksData": PeaksData,
    "CharacterBible": CharacterBible,
    "ScriptIR": ScriptIR,
    "CanvasGraph": CanvasGraph,
    "TimelineJSON": TimelineJSON,
    "ReviewAnnotation": ReviewAnnotation,
    "PluginConfig": PluginConfig,
    "PluginConfigCreate": PluginConfigCreate,
    "PluginConfigUpdate": PluginConfigUpdate,
    "TTSRequest": TTSRequest,
    "TTSResponse": TTSResponse,
    "AudioProcessRequest": AudioProcessRequest,
    "AudioProcessResponse": AudioProcessResponse,
    "ASRQARequest": ASRQARequest,
    "ASRQAResponse": ASRQAResponse,
    "LLMRequest": LLMRequest,
    "LLMResponse": LLMResponse,
    "MediaSearchRequest": MediaSearchRequest,
    "MediaSearchResponse": MediaSearchResponse,
    "AudioFXDescribeResponse": AudioFXDescribeResponse,
    "AudioFXRequest": AudioFXRequest,
    "AudioFXResponse": AudioFXResponse,
    "WebhookEnvelope": WebhookEnvelope,
}

ENUMS = {
    "ProjectMode": ProjectMode,
    "ReviewStage": ReviewStage,
    "ReviewStatus": ReviewStatus,
    "LoudnessPreset": LoudnessPreset,
    "PluginCapability": PluginCapability,
    "PluginProviderType": PluginProviderType,
    "AssetKind": AssetKind,
    "EffectTier": EffectTier,
    "TrackType": TrackType,
    "CanvasNodeType": CanvasNodeType,
    "ProjectRole": ProjectRole,
    "AudioProcessOperation": AudioProcessOperation,
}


def build_bundle() -> dict[str, Any]:
    return {
        "contract_version": CONTRACT_VERSION,
        "enums": {name: [item.value for item in enum_cls] for name, enum_cls in ENUMS.items()},
        "models": {name: model.model_json_schema() for name, model in MODELS.items()},
    }


def main() -> None:
    out_path = Path(__file__).resolve().parent.parent / "schemas" / "contracts_bundle.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bundle = build_bundle()
    out_path.write_text(json.dumps(bundle, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Exported contract schema bundle to {out_path}")


if __name__ == "__main__":
    main()
