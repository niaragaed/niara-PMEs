import "server-only";
import { cookies } from "next/headers";
import { formatters, type Formatters } from "@/lib/format";
import { dictionaries, type Dictionary } from "./dictionaries";
import { LANG_COOKIE, localeFromCookie, type Locale } from "./locale";

/**
 * The visitor's language, for Server Components and Server Actions: what the person chose, or
 * English. The browser's Accept-Language is never used (docs/language.md). Routes don't change with
 * the language.
 */
export async function getLocale(): Promise<Locale> {
  return localeFromCookie((await cookies()).get(LANG_COOKIE)?.value);
}

/** The interface copy in the visitor's language. */
export async function getDictionary(): Promise<Dictionary> {
  return dictionaries[await getLocale()];
}

/** Numbers, money and dates in the visitor's language. */
export async function getFormat(): Promise<Formatters> {
  return formatters(await getLocale());
}
