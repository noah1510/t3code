import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useLocale } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";

import { DEFAULT_LOCALE } from "../../i18n/locales";
import { mobilePreferencesAtom } from "../../state/preferences";
import { republishHandsFreeAndroidAutoState } from "./handsFreeRuntime";

/**
 * Root coordinator keeping Android Auto labels & Labs availability in sync with the
 * active app UI language and Labs preference while the React tree is mounted.
 */
export function HandsFreeCarCoordinator() {
  const locale = useLocale();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const handsFreeEnabled =
    AsyncResult.isSuccess(preferencesResult) && preferencesResult.value.handsFreeEnabled === true;
  const lastSynced = useRef({ locale: DEFAULT_LOCALE, handsFreeEnabled: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- republishes localized Android Auto labels and Labs gate state to the native CarApp bridge on locale or flag changes
  useEffect(() => {
    if (Platform.OS !== "android") return;
    if (
      lastSynced.current.locale === locale &&
      lastSynced.current.handsFreeEnabled === handsFreeEnabled
    ) {
      return;
    }
    lastSynced.current = { locale, handsFreeEnabled };
    void republishHandsFreeAndroidAutoState(true);
  }, [locale, handsFreeEnabled]);

  return null;
}
