"use client";

import { createContext, useContext, useState } from "react";
import { formatters, type Formatters } from "@/lib/format";
import { dictionaries, type Dictionary } from "./dictionaries";
import { DEFAULT_LOCALE, type Locale } from "./locale";

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

/**
 * Mounted once in the root layout, with the locale resolved on the server from the cookie, so the
 * browser's first render is in the same language as the HTML. Client components read the copy
 * through useDictionary(); both dictionaries are in the client bundle, so switching never waits for
 * a fetch.
 */
export function I18nProvider({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

export function useDictionary(): Dictionary {
  return dictionaries[useLocale()];
}

/** Numbers, money and dates in the interface language. */
export function useFormat(): Formatters {
  return formatters(useLocale());
}

/**
 * For forms: what is already typed has to follow a language switch, because amounts and dates are
 * read in the format of the language. `onChange` runs during render and may only set state.
 */
export function useLocaleChange(onChange: (from: Locale, to: Locale) => void) {
  const locale = useLocale();
  const [previous, setPrevious] = useState(locale);
  if (locale !== previous) {
    setPrevious(locale);
    onChange(previous, locale);
  }
}
