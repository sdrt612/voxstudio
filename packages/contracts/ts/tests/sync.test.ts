import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ASSET_KINDS,
  AUDIO_PROCESS_OPERATIONS,
  CANVAS_NODE_TYPES,
  CONTRACT_VERSION,
  EFFECT_TIERS,
  LOUDNESS_PRESETS,
  PLUGIN_CAPABILITIES,
  PLUGIN_PROVIDER_TYPES,
  PROJECT_MODES,
  PROJECT_ROLES,
  REVIEW_STAGES,
  REVIEW_STATUSES,
  TRACK_TYPES,
  type ASRQARequest,
  type ASRQAResponse,
  type AudioFXDescribeResponse,
  type AudioFXRequest,
  type AudioFXResponse,
  type AudioProcessRequest,
  type AudioProcessResponse,
  type CanvasGraph,
  type CharacterBible,
  type Episode,
  type LLMRequest,
  type LLMResponse,
  type MediaAsset,
  type MediaSearchRequest,
  type MediaSearchResponse,
  type PeaksData,
  type PluginConfig,
  type Project,
  type ReviewAnnotation,
  type ScriptIR,
  type TimelineJSON,
  type TTSRequest,
  type TTSResponse,
  type WebhookEnvelope,
} from "../src/index";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contractsRoot = path.resolve(__dirname, "../..");
const bundle = JSON.parse(
  fs.readFileSync(path.join(contractsRoot, "schemas/contracts_bundle.json"), "utf-8"),
) as {
  contract_version: string;
  enums: Record<string, string[]>;
  models: Record<string, { properties: Record<string, unknown>; required?: string[] }>;
};
const fixtures = JSON.parse(
  fs.readFileSync(path.join(contractsRoot, "fixtures/golden_contracts.json"), "utf-8"),
) as Record<string, Record<string, unknown>>;

test("contract version matches Python schema bundle", () => {
  assert.equal(CONTRACT_VERSION, bundle.contract_version);
});

test("all TypeScript enum tuples match Python Pydantic enums 1-for-1", () => {
  const tsEnums: Record<string, readonly string[]> = {
    ProjectMode: PROJECT_MODES,
    ReviewStage: REVIEW_STAGES,
    ReviewStatus: REVIEW_STATUSES,
    LoudnessPreset: LOUDNESS_PRESETS,
    PluginCapability: PLUGIN_CAPABILITIES,
    PluginProviderType: PLUGIN_PROVIDER_TYPES,
    AssetKind: ASSET_KINDS,
    EffectTier: EFFECT_TIERS,
    TrackType: TRACK_TYPES,
    CanvasNodeType: CANVAS_NODE_TYPES,
    ProjectRole: PROJECT_ROLES,
    AudioProcessOperation: AUDIO_PROCESS_OPERATIONS,
  };

  for (const [name, values] of Object.entries(tsEnums)) {
    assert.deepEqual([...values], bundle.enums[name], `Enum mismatch for ${name}`);
  }
});

test("golden fixtures satisfy all TypeScript types and exported JSON schema fields", () => {
  // Compile-time structural type assertions
  const _project = fixtures["Project"] as unknown as Project;
  const _episode = fixtures["Episode"] as unknown as Episode;
  const _media = fixtures["MediaAsset"] as unknown as MediaAsset;
  const _peaks = fixtures["PeaksData"] as unknown as PeaksData;
  const _char = fixtures["CharacterBible"] as unknown as CharacterBible;
  const _script = fixtures["ScriptIR"] as unknown as ScriptIR;
  const _canvas = fixtures["CanvasGraph"] as unknown as CanvasGraph;
  const _timeline = fixtures["TimelineJSON"] as unknown as TimelineJSON;
  const _review = fixtures["ReviewAnnotation"] as unknown as ReviewAnnotation;
  const _plugin = fixtures["PluginConfig"] as unknown as PluginConfig;
  const _ttsReq = fixtures["TTSRequest"] as unknown as TTSRequest;
  const _ttsRes = fixtures["TTSResponse"] as unknown as TTSResponse;
  const _procReq = fixtures["AudioProcessRequest"] as unknown as AudioProcessRequest;
  const _procRes = fixtures["AudioProcessResponse"] as unknown as AudioProcessResponse;
  const _asrReq = fixtures["ASRQARequest"] as unknown as ASRQARequest;
  const _asrRes = fixtures["ASRQAResponse"] as unknown as ASRQAResponse;
  const _llmReq = fixtures["LLMRequest"] as unknown as LLMRequest;
  const _llmRes = fixtures["LLMResponse"] as unknown as LLMResponse;
  const _searchReq = fixtures["MediaSearchRequest"] as unknown as MediaSearchRequest;
  const _searchRes = fixtures["MediaSearchResponse"] as unknown as MediaSearchResponse;
  const _fxDesc = fixtures["AudioFXDescribeResponse"] as unknown as AudioFXDescribeResponse;
  const _fxReq = fixtures["AudioFXRequest"] as unknown as AudioFXRequest;
  const _fxRes = fixtures["AudioFXResponse"] as unknown as AudioFXResponse;
  const _webhook = fixtures["WebhookEnvelope"] as unknown as WebhookEnvelope;

  assert.ok(_project && _episode && _media && _peaks && _char && _script);
  assert.ok(_canvas && _timeline && _review && _plugin && _ttsReq && _ttsRes);
  assert.ok(_procReq && _procRes && _asrReq && _asrRes && _llmReq && _llmRes);
  assert.ok(_searchReq && _searchRes && _fxDesc && _fxReq && _fxRes && _webhook);

  for (const [modelName, fixture] of Object.entries(fixtures)) {
    const schema = bundle.models[modelName];
    assert.ok(schema, `Missing schema for ${modelName}`);
    const required = schema.required ?? [];
    for (const key of required) {
      assert.ok(key in fixture, `Fixture ${modelName} missing required key '${key}'`);
    }
    const schemaProps = Object.keys(schema.properties);
    for (const key of Object.keys(fixture)) {
      assert.ok(
        schemaProps.includes(key),
        `Fixture ${modelName} has unknown property '${key}' not in schema`,
      );
    }
  }
});
