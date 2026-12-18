import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  baseSpeechLanguageCode,
  cloudSpeechLanguages,
  resolveModelSpeechLanguage,
} from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { ScrollView } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { Sheet } from "../../components/ui/Sheet";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  localVoiceSupportedLocalesAtom,
  speechLanguageAtom,
} from "../voice-input/VoiceInputProvider";
import { voiceSpeechStatusAtom } from "../voice-input/voiceDestination";
import { CatalogPicker } from "./CatalogPicker";
import { SettingsSection } from "./components/SettingsSection";
import { compareLanguageLabels, languageLabel } from "./languageLabel";

function EnvironmentSpeechLanguageSection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const statusResult = useAtomValue(voiceSpeechStatusAtom(props.environmentId));
  const status = AsyncResult.getOrElse(statusResult, () => null);
  if (!status || !status.supported) return null;
  const languages = status.languages ?? cloudSpeechLanguages.languages;
  const supportsLanguageDetection = status.supportsLanguageDetection ?? true;
  return (
    <SpeechLanguagePickerSection
      languages={languages}
      supportsLanguageDetection={supportsLanguageDetection}
      automaticLabel={gt`Auto-detect`}
      footer={
        supportsLanguageDetection
          ? gt`${{ model: status.model }} detects the language automatically.`
          : gt`${{ model: status.model }} uses one fixed language.`
      }
    />
  );
}

export function SpeechLanguageSection(props: {
  readonly destination: VoiceTranscriptionDestination | undefined;
}) {
  const gt = useGT();
  const supportedLocalLocales = useAtomValue(localVoiceSupportedLocalesAtom);
  if (props.destination?.kind === "environment") {
    return <EnvironmentSpeechLanguageSection environmentId={props.destination.environmentId} />;
  }
  if (props.destination?.kind === "cloud") {
    return (
      <SpeechLanguagePickerSection
        languages={cloudSpeechLanguages.languages}
        supportsLanguageDetection={cloudSpeechLanguages.supportsLanguageDetection}
        automaticLabel={gt`Auto-detect`}
        footer={gt`The provider detects your language automatically.`}
      />
    );
  }
  const deviceLanguages =
    supportedLocalLocales.length > 0 ? supportedLocalLocales : cloudSpeechLanguages.languages;
  return (
    <SpeechLanguagePickerSection
      languages={deviceLanguages}
      supportsLanguageDetection
      automaticLabel={gt({ context: "automatic language detection" })`Auto`}
      footer={gt`Automatic uses your device’s language. The first use of a language may download it.`}
    />
  );
}

function SpeechLanguagePickerSection(props: {
  readonly languages: readonly string[];
  readonly supportsLanguageDetection: boolean;
  readonly automaticLabel: string;
  readonly footer: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preference = useAtomValue(speechLanguageAtom);
  const [open, setOpen] = useState(false);

  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const fixedSingleLanguage = props.languages.length === 1;
  const resolved = resolveModelSpeechLanguage(
    {
      languages: props.languages,
      supportsLanguageDetection: props.supportsLanguageDetection,
    },
    preference,
  );
  const effectiveLabel =
    resolved === "auto" ? props.automaticLabel : languageLabel(resolved, locale);
  const unavailable =
    preference !== "auto" && baseSpeechLanguageCode(preference) !== baseSpeechLanguageCode(resolved)
      ? gt`${{ language: languageLabel(preference, locale) }} unavailable`
      : null;
  const detail = unavailable
    ? gt`${{ language: effectiveLabel }} (${{ unavailable }})`
    : preference === "auto" && resolved !== "auto"
      ? gt`Auto (${{ language: effectiveLabel }})`
      : effectiveLabel;

  const sortedLanguages = [...new Set(props.languages)].sort((left, right) =>
    compareLanguageLabels(left, right, locale),
  );
  const items = [
    { id: "auto", name: props.automaticLabel },
    ...(unavailable ? [{ id: preference, name: unavailable }] : []),
    ...sortedLanguages.map((code) => ({ id: code, name: languageLabel(code, locale) })),
  ];

  return (
    <>
      <SettingsSection footer={props.footer}>
        <ListActionRow
          icon="globe"
          label={gt`Language`}
          detail={detail}
          disabled={!ready || fixedSingleLanguage}
          onPress={() => setOpen(true)}
        />
      </SettingsSection>
      {open ? (
        <Sheet title={gt`Transcription language`} onClose={() => setOpen(false)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-3 px-5 pt-2 pb-8"
          >
            <CatalogPicker
              items={items}
              value={preference === "auto" || unavailable ? preference : resolved}
              disabled={!ready}
              onChange={(entry) => {
                if (unavailable && entry.id === preference) return;
                void savePreferences({ speechLanguage: entry.id });
                setOpen(false);
              }}
              searchLabel={gt`Search languages`}
              placeholder={gt`Search languages`}
              empty={<T>No language matches.</T>}
              showAllLabel={(count) =>
                gt`${plural({ count }, { one: part`Show all ${{ count }} languages`, other: part`Show all ${{ count }} languages` })}`
              }
              describe={(entry) =>
                entry.id === "auto" || (unavailable && entry.id === preference)
                  ? undefined
                  : entry.id
              }
            />
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
}
