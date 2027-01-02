import { formatters, type Formatters } from "@/lib/format";
import { dictionaries, type Dictionary } from "./dictionaries";
import { LOCALES, type Locale } from "./locale";

/**
 * A text the server stores and shows again later (offerings.onchain_last_error): who reads it may
 * use the other language, so it is stored in both, as {"en": "...", "pt": "..."}.
 */
export type StoredMessage = (dict: Dictionary, format: Formatters) => string;

export function messageIn(message: StoredMessage, locale: Locale): string {
  return message(dictionaries[locale], formatters(locale));
}

export function storeMessage(message: StoredMessage): string {
  return JSON.stringify(Object.fromEntries(LOCALES.map((locale) => [locale, messageIn(message, locale)])));
}

/** What to show of a stored text. Rows from before this format have plain text, shown as it is. */
export function readMessage(stored: string | null, locale: Locale): string | null {
  if (stored === null || !stored.startsWith("{")) return stored;
  try {
    const text = (JSON.parse(stored) as Partial<Record<Locale, unknown>>)[locale];
    return typeof text === "string" ? text : stored;
  } catch {
    return stored;
  }
}
