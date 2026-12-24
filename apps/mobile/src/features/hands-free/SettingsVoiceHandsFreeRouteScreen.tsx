import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getLocale, useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { ScrollView as NativeScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import {
  ensureHandsFreeProject,
  findHandsFreeProject,
  HANDS_FREE_PROJECT_NAME,
  writeHandsFreeAgentsMd,
} from "./handsFreeProject";
import {
  formatHandsFreeLanguageLabel,
  getReasoningDescriptorForSelection,
  HANDS_FREE_LANGUAGE_OPTIONS,
  modelSupportsAudioInput,
  normalizeHandsFreePreferences,
  resolveEffectiveHandsFreeInputMode,
  resolveHandsFreeLanguages,
  resolveHandsFreeModelSelection,
  type HandsFreePreferences,
} from "./handsFreeSettings";

type ActiveSheet =
  | "environment"
  | "project"
  | "model"
  | "reasoning"
  | "responseLanguage"
  | "asrLanguage"
  | "ttsLanguage"
  | null;

export function SettingsVoiceHandsFreeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const prefs = normalizeHandsFreePreferences(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value.handsFree : undefined,
  );

  const { environments } = useEnvironments();
  const projects = useProjects();
  const [sheet, setSheet] = useState<ActiveSheet>(null);
  const [busyProjectAction, setBusyProjectAction] = useState(false);

  const selectedEnvironment =
    environments.find((env) => env.environmentId === prefs.environmentId) ??
    environments.find((env) => env.connection.phase === "connected") ??
    environments[0] ??
    null;
  const environmentId: EnvironmentId | null = selectedEnvironment?.environmentId ?? null;
  const serverConfig = useEnvironmentServerConfig(environmentId);

  const environmentProjects = useMemo(
    () =>
      environmentId === null
        ? []
        : projects.filter(
            (project) => project.environmentId === environmentId && project.archivedAt === null,
          ),
    [environmentId, projects],
  );

  const selectedProject =
    environmentId === null
      ? undefined
      : findHandsFreeProject(environmentProjects, environmentId, prefs.projectId);

  const resolvedModelSelection = useMemo(
    () => resolveHandsFreeModelSelection(serverConfig, prefs.modelSelection),
    [serverConfig, prefs.modelSelection],
  );

  const modelOptions = useMemo(
    () =>
      buildModelOptions(
        serverConfig,
        resolvedModelSelection,
        undefined,
        selectedProject?.id ?? null,
      ).filter((option) => !option.isUnavailable && !option.isRetired),
    [serverConfig, resolvedModelSelection, selectedProject?.id],
  );

  const providerGroups = useMemo(() => groupByProvider(modelOptions), [modelOptions]);

  const selectedModelOption = modelOptions.find(
    (option) =>
      resolvedModelSelection !== null &&
      option.selection.instanceId === resolvedModelSelection.instanceId &&
      option.slug === resolvedModelSelection.model,
  );

  const reasoningDescriptor = getReasoningDescriptorForSelection(
    serverConfig,
    resolvedModelSelection,
  );
  const currentReasoningValue =
    reasoningDescriptor?.type === "select"
      ? (resolvedModelSelection?.options?.find((opt) => opt.id === reasoningDescriptor.id)?.value ??
        reasoningDescriptor.currentValue ??
        "")
      : "";
  const currentReasoningLabel =
    reasoningDescriptor?.type === "select"
      ? (reasoningDescriptor.options.find((opt) => opt.id === currentReasoningValue)?.label ??
        String(currentReasoningValue))
      : "";

  const supportsAudio = modelSupportsAudioInput(serverConfig, resolvedModelSelection);
  const effectiveInputMode = resolveEffectiveHandsFreeInputMode(prefs.inputMode, supportsAudio);
  const resolvedLanguages = resolveHandsFreeLanguages(prefs, getLocale());

  const updateHandsFree = (patch: Partial<HandsFreePreferences>) => {
    void savePreferences({
      handsFree: {
        ...prefs,
        ...patch,
      },
    });
  };

  const handleSelectModel = (selection: ModelSelection) => {
    const nextDescriptor = getReasoningDescriptorForSelection(serverConfig, selection);
    const preferredMedium =
      nextDescriptor?.type === "select" &&
      nextDescriptor.options.some((option) => option.id === "medium")
        ? [{ id: nextDescriptor.id, value: "medium" }]
        : selection.options;
    updateHandsFree({
      modelSelection: {
        ...selection,
        ...(preferredMedium ? { options: preferredMedium } : {}),
      },
    });
    setSheet(null);
  };

  const handleSelectReasoning = (value: string) => {
    if (!resolvedModelSelection || !reasoningDescriptor) return;
    const otherOptions = (resolvedModelSelection.options ?? []).filter(
      (option) => option.id !== reasoningDescriptor.id,
    );
    updateHandsFree({
      modelSelection: {
        ...resolvedModelSelection,
        options: [...otherOptions, { id: reasoningDescriptor.id, value }],
      },
    });
    setSheet(null);
  };

  const handleCreateOrEnsureProject = () => {
    if (!environmentId || busyProjectAction) return;
    setBusyProjectAction(true);
    void ensureHandsFreeProject({
      environmentId,
      configuredProjectId: null,
    })
      .then(
        (ensured) => {
          setSheet(null);
          Dialog.alert(
            gt`Hands-Free project ready`,
            ensured.created
              ? gt`Created project “${{ project: ensured.title }}” with ${{ file: "AGENTS.md" }} v2.`
              : gt`Selected existing project “${{ project: ensured.title }}”.`,
          );
        },
        (error: unknown) => {
          Dialog.alert(
            gt`Could not set up project`,
            error instanceof Error ? error.message : gt`An error occurred.`,
          );
        },
      )
      .finally(() => {
        setBusyProjectAction(false);
      });
  };

  const handleWriteAgentsMd = async () => {
    if (!environmentId || !selectedProject || busyProjectAction) return;
    Dialog.confirm({
      title: gt`Write ${{ file: "AGENTS.md" }} v2?`,
      message: gt`This writes the Hands-Free assistant prompt (${{ file: "AGENTS.md" }} v2) into “${{ project: selectedProject.title }}”.`,
      confirmText: gt`Write file`,
      onConfirm: () => {
        setBusyProjectAction(true);
        void writeHandsFreeAgentsMd(environmentId, selectedProject.workspaceRoot)
          .then(
            () => {
              Dialog.alert(
                gt`${{ file: "AGENTS.md" }} updated`,
                gt`Saved the Hands-Free v2 instructions in “${{ project: selectedProject.title }}”.`,
              );
            },
            (error) => {
              Dialog.alert(
                gt`Could not write ${{ file: "AGENTS.md" }}`,
                error instanceof Error ? error.message : gt`An error occurred.`,
              );
            },
          )
          .finally(() => setBusyProjectAction(false));
      },
    });
  };

  const responseLanguageDetail =
    prefs.responseLanguage === "auto"
      ? gt`App language (${{ language: formatHandsFreeLanguageLabel(resolvedLanguages.responseLanguage) }})`
      : formatHandsFreeLanguageLabel(prefs.responseLanguage);

  const asrLanguageDetail =
    prefs.asrLanguage === null
      ? gt`Same as Hands-Free`
      : prefs.asrLanguage === "auto"
        ? gt`Auto-detect`
        : formatHandsFreeLanguageLabel(prefs.asrLanguage);

  const ttsLanguageDetail =
    prefs.ttsLanguage === null
      ? gt`Same as Hands-Free`
      : formatHandsFreeLanguageLabel(prefs.ttsLanguage);

  return (
    <SettingsScreen title={gt`Hands-Free`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <ListActionRow
            icon="waveform"
            label={gt`Start Hands-Free`}
            description={gt`Minimal voice-first view for cooking and driving`}
            disabled={!environmentId}
            onPress={() => navigation.navigate("HandsFree")}
          />
        </SettingsSection>

        <SettingsSection
          title={gt`Hands-Free project`}
          footer={gt`Hands-Free conversations stay in their own project with ${{ file: "AGENTS.md" }} v2 so normal coding threads remain untouched.`}
        >
          {environments.length > 1 ? (
            <ListActionRow
              label={gt`Environment`}
              detail={selectedEnvironment?.label ?? gt`None`}
              disabled={!preferencesReady}
              onPress={() => setSheet("environment")}
            />
          ) : null}
          <ListActionRow
            label={gt`Project`}
            detail={
              selectedProject?.title ?? gt`Auto-create (${{ name: HANDS_FREE_PROJECT_NAME }})`
            }
            disabled={!preferencesReady || !environmentId || busyProjectAction}
            onPress={() => setSheet("project")}
          />
          {selectedProject ? (
            <ListActionRow
              label={gt`Write ${{ file: "AGENTS.md" }} (v2)`}
              description={gt`Install or refresh the verified Hands-Free instructions`}
              disabled={busyProjectAction}
              onPress={() => void handleWriteAgentsMd()}
            />
          ) : null}
          <SettingsSwitchRow
            label={gt`Hide in thread list`}
            subtitle={gt`Keep Hands-Free threads out of the default Home list`}
            value={prefs.hideProjectInThreadList}
            disabled={!preferencesReady}
            onValueChange={(hideProjectInThreadList) =>
              updateHandsFree({ hideProjectInThreadList })
            }
          />
        </SettingsSection>

        <SettingsSection
          title={gt`Assistant model`}
          footer={gt`Choose any ready provider and model. For Antigravity, ${{ model: "gemini-4-hydrogen" }} with medium thinking is the default; low thinking is a faster option.`}
        >
          <ListActionRow
            label={gt({ context: "AI model setting" })`Model`}
            detail={
              selectedModelOption
                ? `${selectedModelOption.providerLabel} · ${selectedModelOption.shortName ?? selectedModelOption.label}`
                : (resolvedModelSelection?.model ?? gt`Default`)
            }
            disabled={!preferencesReady || providerGroups.length === 0}
            onPress={() => setSheet("model")}
          />
          {reasoningDescriptor?.type === "select" ? (
            <ListActionRow
              label={reasoningDescriptor.label}
              detail={currentReasoningLabel || gt`Default`}
              disabled={!preferencesReady}
              onPress={() => setSheet("reasoning")}
            />
          ) : null}
        </SettingsSection>

        <SettingsSection
          title={gt`Voice input path`}
          footer={
            supportsAudio
              ? gt`Direct ${{ protocol: "ACP" }} audio sends compact ${{ format: ".m4a" }} recordings straight to the model without a separate transcription step.`
              : gt`The selected model does not advertise native audio input, so configured speech-to-text is used.`
          }
        >
          <ListChoiceRow
            label={gt`Direct ${{ protocol: "ACP" }} audio`}
            description={
              supportsAudio
                ? gt`Default for audio-capable models: faster and stronger on mixed technical terms.`
                : gt`Not supported by the selected model.`
            }
            selected={effectiveInputMode === "acp-audio"}
            disabled={!preferencesReady || !supportsAudio}
            onPress={() => updateHandsFree({ inputMode: "auto" })}
          />
          <ListChoiceRow
            label={gt`Configured speech-to-text (${{ acronym: "ASR" }})`}
            description={gt`Works with any model, shows live transcript subtitles, and enables local voice commands.`}
            selected={effectiveInputMode === "asr"}
            disabled={!preferencesReady}
            separated
            onPress={() => updateHandsFree({ inputMode: "asr" })}
          />
        </SettingsSection>

        <SettingsSection
          title={gt`Languages`}
          footer={gt`Speech recognition and read aloud follow the Hands-Free language by default, or can be overridden independently.`}
        >
          <ListActionRow
            label={gt`Hands-Free prompt`}
            detail={responseLanguageDetail}
            disabled={!preferencesReady}
            onPress={() => setSheet("responseLanguage")}
          />
          <ListActionRow
            label={gt`Speech recognition (${{ acronym: "ASR" }})`}
            detail={asrLanguageDetail}
            disabled={!preferencesReady}
            onPress={() => setSheet("asrLanguage")}
          />
          <ListActionRow
            label={gt`Read aloud (${{ acronym: "TTS" }})`}
            detail={ttsLanguageDetail}
            disabled={!preferencesReady}
            onPress={() => setSheet("ttsLanguage")}
          />
        </SettingsSection>

        <SettingsSection
          title={gt`Session`}
          footer={gt`Phase 1 prototype runs Hands-Free assistant turns in ${{ mode: "full-access" }} mode without approval prompts.`}
        >
          <SettingsSwitchRow
            label={gt`Auto-listen after reply`}
            subtitle={gt`Open the microphone automatically after each spoken response`}
            value={prefs.autoListen}
            disabled={!preferencesReady}
            onValueChange={(autoListen) => updateHandsFree({ autoListen })}
          />
        </SettingsSection>
      </ScrollView>

      {sheet !== null ? (
        <Sheet
          title={
            sheet === "environment"
              ? gt`Environment`
              : sheet === "project"
                ? gt`Hands-Free project`
                : sheet === "model"
                  ? gt({ context: "AI model setting" })`Model`
                  : sheet === "reasoning"
                    ? (reasoningDescriptor?.label ?? gt`Thinking`)
                    : sheet === "responseLanguage"
                      ? gt`Hands-Free prompt`
                      : sheet === "asrLanguage"
                        ? gt`Speech recognition (${{ acronym: "ASR" }})`
                        : gt`Read aloud (${{ acronym: "TTS" }})`
          }
          onClose={() => setSheet(null)}
        >
          <NativeScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-3 px-5 pt-2 pb-8"
          >
            {sheet === "environment" ? (
              <ListSection>
                {environments.map((env, index) => (
                  <ListChoiceRow
                    key={env.environmentId}
                    label={env.label}
                    description={
                      env.connection.phase === "connected" ? gt`Connected` : gt`Not connected`
                    }
                    selected={env.environmentId === environmentId}
                    separated={index > 0}
                    onPress={() => {
                      updateHandsFree({
                        environmentId: env.environmentId,
                        projectId: null,
                        modelSelection: null,
                      });
                      setSheet(null);
                    }}
                  />
                ))}
              </ListSection>
            ) : sheet === "project" ? (
              <>
                <ListSection>
                  <ListActionRow
                    icon="plus"
                    label={gt`Create “${{ name: HANDS_FREE_PROJECT_NAME }}” with ${{ file: "AGENTS.md" }} v2`}
                    disabled={busyProjectAction}
                    onPress={() => void handleCreateOrEnsureProject()}
                  />
                </ListSection>
                {environmentProjects.length > 0 ? (
                  <ListSection title={gt`Existing projects`}>
                    {environmentProjects.map((project, index) => (
                      <ListChoiceRow
                        key={project.id}
                        label={project.title}
                        description={project.workspaceRoot}
                        selected={selectedProject?.id === project.id}
                        separated={index > 0}
                        onPress={() => {
                          updateHandsFree({
                            environmentId,
                            projectId: project.id as ProjectId,
                          });
                          setSheet(null);
                        }}
                      />
                    ))}
                  </ListSection>
                ) : null}
              </>
            ) : sheet === "model" ? (
              <>
                {providerGroups.map((group) => (
                  <ListSection key={group.providerKey} title={group.providerLabel}>
                    {group.models.map((option, index) => {
                      const audioCapable = modelSupportsAudioInput(serverConfig, option.selection);
                      return (
                        <ListChoiceRow
                          key={option.key}
                          label={option.label}
                          description={
                            audioCapable
                              ? gt`Supports direct ${{ protocol: "ACP" }} audio`
                              : option.subtitle || undefined
                          }
                          selected={
                            resolvedModelSelection?.instanceId === option.selection.instanceId &&
                            resolvedModelSelection?.model === option.slug
                          }
                          separated={index > 0}
                          onPress={() => handleSelectModel(option.selection)}
                        />
                      );
                    })}
                  </ListSection>
                ))}
              </>
            ) : sheet === "reasoning" && reasoningDescriptor?.type === "select" ? (
              <ListSection>
                {reasoningDescriptor.options.map((option, index) => (
                  <ListChoiceRow
                    key={option.id}
                    label={option.label}
                    selected={currentReasoningValue === option.id}
                    separated={index > 0}
                    onPress={() => handleSelectReasoning(option.id)}
                  />
                ))}
              </ListSection>
            ) : sheet === "responseLanguage" ? (
              <ListSection>
                <ListChoiceRow
                  label={gt`Match app language`}
                  selected={prefs.responseLanguage === "auto"}
                  onPress={() => {
                    updateHandsFree({ responseLanguage: "auto" });
                    setSheet(null);
                  }}
                />
                {HANDS_FREE_LANGUAGE_OPTIONS.map((option) => (
                  <ListChoiceRow
                    key={option.code}
                    label={option.nativeName}
                    description={option.code}
                    selected={prefs.responseLanguage === option.code}
                    separated
                    onPress={() => {
                      updateHandsFree({ responseLanguage: option.code });
                      setSheet(null);
                    }}
                  />
                ))}
              </ListSection>
            ) : sheet === "asrLanguage" ? (
              <ListSection>
                <ListChoiceRow
                  label={gt`Same as Hands-Free`}
                  selected={prefs.asrLanguage === null}
                  onPress={() => {
                    updateHandsFree({ asrLanguage: null });
                    setSheet(null);
                  }}
                />
                <ListChoiceRow
                  label={gt`Auto-detect`}
                  selected={prefs.asrLanguage === "auto"}
                  separated
                  onPress={() => {
                    updateHandsFree({ asrLanguage: "auto" });
                    setSheet(null);
                  }}
                />
                {HANDS_FREE_LANGUAGE_OPTIONS.map((option) => (
                  <ListChoiceRow
                    key={option.code}
                    label={option.nativeName}
                    description={option.code}
                    selected={prefs.asrLanguage === option.code}
                    separated
                    onPress={() => {
                      updateHandsFree({ asrLanguage: option.code });
                      setSheet(null);
                    }}
                  />
                ))}
              </ListSection>
            ) : (
              <ListSection>
                <ListChoiceRow
                  label={gt`Same as Hands-Free`}
                  selected={prefs.ttsLanguage === null}
                  onPress={() => {
                    updateHandsFree({ ttsLanguage: null });
                    setSheet(null);
                  }}
                />
                {HANDS_FREE_LANGUAGE_OPTIONS.map((option) => (
                  <ListChoiceRow
                    key={option.code}
                    label={option.nativeName}
                    description={option.code}
                    selected={prefs.ttsLanguage === option.code}
                    separated
                    onPress={() => {
                      updateHandsFree({ ttsLanguage: option.code });
                      setSheet(null);
                    }}
                  />
                ))}
              </ListSection>
            )}
          </NativeScrollView>
        </Sheet>
      ) : null}
    </SettingsScreen>
  );
}
