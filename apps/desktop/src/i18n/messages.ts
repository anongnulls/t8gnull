import * as Effect from "effect/Effect";
import { initializeGT, setLocale } from "gt-i18n";

export { m, onLocaleChange } from "gt-i18n";

const DEFAULT_LOCALE = "en";

void initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [DEFAULT_LOCALE],
  loadTranslations: async () => ({}),
});

export const applyLanguage = Effect.fn("desktop.i18n.applyLanguage")(function* (_language: string) {
  yield* Effect.promise(() => setLocale(DEFAULT_LOCALE));
});
