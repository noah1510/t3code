import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig, ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";

function findSelectedModel(
  provider: ServerProvider | undefined,
  model: string,
): ServerProviderModel | undefined {
  return (
    provider?.models.find((candidate) => candidate.slug === model) ??
    provider?.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

export const HANDS_FREE_INPUT_MODES = ["auto", "acp-audio", "asr"] as const;
export type HandsFreeInputMode = (typeof HANDS_FREE_INPUT_MODES)[number];
export type EffectiveHandsFreeInputMode = "acp-audio" | "asr";

export const HANDS_FREE_DEFAULT_AGY_BASE_MODEL = "gemini-4-hydrogen";
export const HANDS_FREE_DEFAULT_AGY_THOUGHT_LEVEL = "medium";

export interface HandsFreeLanguageOption {
  readonly code: string;
  readonly nativeName: string;
}

export const HANDS_FREE_LANGUAGE_OPTIONS: ReadonlyArray<HandsFreeLanguageOption> = [
  { code: "de-DE", nativeName: "Deutsch" },
  { code: "en-US", nativeName: "English (US)" },
  { code: "en-GB", nativeName: "English (UK)" },
  { code: "fr-FR", nativeName: "Français" },
  { code: "es-ES", nativeName: "Español" },
  { code: "it-IT", nativeName: "Italiano" },
  { code: "nl-NL", nativeName: "Nederlands" },
  { code: "pt-BR", nativeName: "Português" },
  { code: "ja-JP", nativeName: "日本語" },
  { code: "ko-KR", nativeName: "한국어" },
  { code: "zh-CN", nativeName: "中文" },
];

export const HandsFreePreferences = Schema.Struct({
  environmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  hideProjectInThreadList: Schema.optional(Schema.Boolean),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Response language injected into the dynamic context header (`responseLanguage`). */
  responseLanguage: Schema.optional(Schema.String),
  /** Null/absent couples ASR language to `responseLanguage`. */
  asrLanguage: Schema.optional(Schema.NullOr(Schema.String)),
  /** Null/absent couples TTS language to `responseLanguage`. */
  ttsLanguage: Schema.optional(Schema.NullOr(Schema.String)),
  inputMode: Schema.optional(Schema.Literals(HANDS_FREE_INPUT_MODES)),
  autoListen: Schema.optional(Schema.Boolean),
});
export type HandsFreePreferences = typeof HandsFreePreferences.Type;

export const DEFAULT_HANDS_FREE_PREFERENCES: HandsFreePreferences = {
  environmentId: null,
  projectId: null,
  hideProjectInThreadList: true,
  modelSelection: null,
  responseLanguage: "auto",
  asrLanguage: null,
  ttsLanguage: null,
  inputMode: "auto",
  autoListen: true,
};

const isModelSelection = Schema.is(ModelSelection);
const isEnvironmentId = Schema.is(EnvironmentId);
const isProjectId = Schema.is(ProjectId);

function sanitizeLanguageTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16) return undefined;
  return trimmed;
}

export function sanitizeHandsFreePreferences(raw: unknown): HandsFreePreferences | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const result: {
    environmentId?: EnvironmentId | null;
    projectId?: ProjectId | null;
    hideProjectInThreadList?: boolean;
    modelSelection?: ModelSelection | null;
    responseLanguage?: string;
    asrLanguage?: string | null;
    ttsLanguage?: string | null;
    inputMode?: HandsFreeInputMode;
    autoListen?: boolean;
  } = {};

  if (input.environmentId === null || isEnvironmentId(input.environmentId)) {
    result.environmentId = input.environmentId;
  }
  if (input.projectId === null || isProjectId(input.projectId)) {
    result.projectId = input.projectId;
  }
  if (typeof input.hideProjectInThreadList === "boolean") {
    result.hideProjectInThreadList = input.hideProjectInThreadList;
  }
  if (input.modelSelection === null || isModelSelection(input.modelSelection)) {
    result.modelSelection = input.modelSelection;
  }
  const responseLanguage = sanitizeLanguageTag(input.responseLanguage);
  if (responseLanguage !== undefined) {
    result.responseLanguage = responseLanguage;
  }
  if (input.asrLanguage === null) {
    result.asrLanguage = null;
  } else {
    const asrLanguage = sanitizeLanguageTag(input.asrLanguage);
    if (asrLanguage !== undefined) result.asrLanguage = asrLanguage;
  }
  if (input.ttsLanguage === null) {
    result.ttsLanguage = null;
  } else {
    const ttsLanguage = sanitizeLanguageTag(input.ttsLanguage);
    if (ttsLanguage !== undefined) result.ttsLanguage = ttsLanguage;
  }
  if (input.inputMode === "auto" || input.inputMode === "acp-audio" || input.inputMode === "asr") {
    result.inputMode = input.inputMode;
  }
  if (typeof input.autoListen === "boolean") {
    result.autoListen = input.autoListen;
  }
  return result;
}

export function normalizeHandsFreePreferences(
  saved: HandsFreePreferences | undefined,
): Required<HandsFreePreferences> {
  return {
    environmentId: saved?.environmentId ?? null,
    projectId: saved?.projectId ?? null,
    hideProjectInThreadList: saved?.hideProjectInThreadList ?? true,
    modelSelection: saved?.modelSelection ?? null,
    responseLanguage: saved?.responseLanguage ?? "auto",
    asrLanguage: saved?.asrLanguage ?? null,
    ttsLanguage: saved?.ttsLanguage ?? null,
    inputMode: saved?.inputMode ?? "auto",
    autoListen: saved?.autoListen ?? true,
  };
}

/**
 * Maps an app UI locale (e.g. `"de"`, `"en"`, `"de-DE"`) to a BCP-47 speech tag
 * when the user leaves Hands-Free language on `"auto"`.
 */
export function resolveFallbackSpeechLocale(appLocale: string | null | undefined): string {
  const normalized = appLocale?.trim();
  if (!normalized || normalized === "auto" || normalized === "system") return "en-US";
  const exact = HANDS_FREE_LANGUAGE_OPTIONS.find(
    (option) => option.code.toLowerCase() === normalized.toLowerCase(),
  );
  if (exact) return exact.code;
  const base = normalized.split("-")[0]?.toLowerCase();
  const byBase = HANDS_FREE_LANGUAGE_OPTIONS.find(
    (option) => option.code.split("-")[0]?.toLowerCase() === base,
  );
  return byBase?.code ?? normalized;
}

export interface ResolvedHandsFreeLanguages {
  /** BCP-47 tag sent to the assistant in `handsFree.responseLanguage`. */
  readonly responseLanguage: string;
  /** ISO-639-1 or `"auto"` passed to server/cloud ASR (`speechLanguage`). */
  readonly asrSpeechLanguage: string;
  /** BCP-47 tag or `"auto"` passed to TTS (`ReadAloudSettings.language`). */
  readonly ttsLanguage: string;
}

/** Converts a BCP-47 tag like `"de-DE"` into the ISO-639-1 code server/cloud ASR expects. */
export function toAsrSpeechLanguage(language: string): string {
  const trimmed = language.trim();
  if (!trimmed || trimmed === "auto") return "auto";
  const base = trimmed.split(/[-_]/)[0]?.toLowerCase();
  return base && base.length >= 2 ? base : "auto";
}

export function resolveHandsFreeLanguages(
  prefs: Pick<HandsFreePreferences, "responseLanguage" | "asrLanguage" | "ttsLanguage">,
  appLocale: string | null | undefined,
): ResolvedHandsFreeLanguages {
  const rawResponse = prefs.responseLanguage ?? "auto";
  const responseLanguage =
    rawResponse === "auto" ? resolveFallbackSpeechLocale(appLocale) : rawResponse;
  const rawAsr = prefs.asrLanguage ?? rawResponse;
  const effectiveAsr = rawAsr === "auto" ? "auto" : rawAsr;
  const rawTts = prefs.ttsLanguage ?? rawResponse;
  const ttsLanguage = rawTts === "auto" ? responseLanguage : rawTts;
  return {
    responseLanguage,
    asrSpeechLanguage: toAsrSpeechLanguage(effectiveAsr),
    ttsLanguage,
  };
}

export function formatHandsFreeLanguageLabel(code: string): string {
  const found = HANDS_FREE_LANGUAGE_OPTIONS.find(
    (option) => option.code.toLowerCase() === code.toLowerCase(),
  );
  return found ? found.nativeName : code;
}

function findReasoningDescriptor(model: ServerProviderModel | undefined) {
  return model?.capabilities?.optionDescriptors?.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        descriptor.id === "thought_level" ||
        descriptor.id === "thinking_level"),
  );
}

function isUsableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable" &&
    provider.models.length > 0
  );
}

function buildAntigravityDefaultSelection(provider: ServerProvider): ModelSelection | null {
  const baseHydrogen = provider.models.find(
    (model) => model.slug === HANDS_FREE_DEFAULT_AGY_BASE_MODEL,
  );
  if (baseHydrogen) {
    const reasoning = findReasoningDescriptor(baseHydrogen);
    const hasMedium =
      reasoning?.type === "select" &&
      reasoning.options.some((option) => option.id === HANDS_FREE_DEFAULT_AGY_THOUGHT_LEVEL);
    return {
      instanceId: provider.instanceId,
      model: baseHydrogen.slug,
      ...(reasoning && hasMedium
        ? { options: [{ id: reasoning.id, value: HANDS_FREE_DEFAULT_AGY_THOUGHT_LEVEL }] }
        : {}),
    };
  }
  const flatMedium = provider.models.find(
    (model) =>
      model.slug === `${HANDS_FREE_DEFAULT_AGY_BASE_MODEL}-${HANDS_FREE_DEFAULT_AGY_THOUGHT_LEVEL}`,
  );
  if (flatMedium) {
    return { instanceId: provider.instanceId, model: flatMedium.slug };
  }
  const anyHydrogen = provider.models.find((model) =>
    model.slug.startsWith(`${HANDS_FREE_DEFAULT_AGY_BASE_MODEL}-`),
  );
  if (anyHydrogen) {
    return { instanceId: provider.instanceId, model: anyHydrogen.slug };
  }
  const providerDefault = provider.models.find((model) => model.isDefault) ?? provider.models[0];
  return providerDefault ? { instanceId: provider.instanceId, model: providerDefault.slug } : null;
}

/**
 * Picks the default Hands-Free model for an environment:
 * Antigravity `gemini-4-hydrogen` (`thought_level: "medium"`), falling back
 * to the first ready provider's default model.
 */
export function resolveDefaultHandsFreeModelSelection(
  serverConfig: ServerConfig | null | undefined,
): ModelSelection | null {
  if (!serverConfig) return null;
  const usable = serverConfig.providers.filter(isUsableProvider);
  const antigravity = usable.find((provider) => provider.driver === "antigravity");
  if (antigravity) {
    const selection = buildAntigravityDefaultSelection(antigravity);
    if (selection) return selection;
  }
  const first = usable[0];
  if (!first) return null;
  const fallbackModel = first.models.find((model) => model.isDefault) ?? first.models[0];
  return fallbackModel ? { instanceId: first.instanceId, model: fallbackModel.slug } : null;
}

export function resolveHandsFreeModelSelection(
  serverConfig: ServerConfig | null | undefined,
  savedSelection: ModelSelection | null | undefined,
): ModelSelection | null {
  if (savedSelection && serverConfig) {
    const provider = serverConfig.providers.find(
      (candidate) => candidate.instanceId === savedSelection.instanceId,
    );
    if (
      provider &&
      isUsableProvider(provider) &&
      findSelectedModel(provider, savedSelection.model)
    ) {
      return savedSelection;
    }
  }
  return resolveDefaultHandsFreeModelSelection(serverConfig) ?? savedSelection ?? null;
}

export function modelSupportsAudioInput(
  serverConfig: ServerConfig | null | undefined,
  selection: ModelSelection | null | undefined,
): boolean {
  if (!serverConfig || !selection) return false;
  const provider = serverConfig.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  return findSelectedModel(provider, selection.model)?.supportsAudioInput === true;
}

export function resolveEffectiveHandsFreeInputMode(
  preferredMode: HandsFreeInputMode,
  supportsAudioInput: boolean,
): EffectiveHandsFreeInputMode {
  if (preferredMode === "asr") return "asr";
  return supportsAudioInput ? "acp-audio" : "asr";
}

export function getReasoningDescriptorForSelection(
  serverConfig: ServerConfig | null | undefined,
  selection: ModelSelection | null | undefined,
) {
  if (!serverConfig || !selection) return undefined;
  const provider = serverConfig.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const model = findSelectedModel(provider, selection.model);
  return findReasoningDescriptor(model);
}
