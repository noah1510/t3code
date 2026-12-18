import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";

export async function getLocalVoiceTranscriber(
  _speechLanguage?: string,
): Promise<VoiceTranscriber | null> {
  return null;
}

export async function getSupportedLocalVoiceLocales(): Promise<readonly string[]> {
  return [];
}
