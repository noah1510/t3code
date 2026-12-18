import { normalizeSpeechLocaleTag } from "@t3tools/shared/speech";

const languageNames = new Map<string, Intl.DisplayNames>();

export function languageLabel(code: string, locale: string): string {
  const normalized = normalizeSpeechLocaleTag(code);
  if (!normalized) return "";
  if (typeof Intl.DisplayNames !== "function") return normalized.toUpperCase();
  let names = languageNames.get(locale);
  if (!names)
    languageNames.set(locale, (names = new Intl.DisplayNames([locale], { type: "language" })));
  try {
    return names.of(normalized) ?? normalized.toUpperCase();
  } catch {
    return normalized.toUpperCase();
  }
}

export function compareLanguageLabels(left: string, right: string, locale: string): number {
  return languageLabel(left, locale).localeCompare(languageLabel(right, locale), locale);
}
