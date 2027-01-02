import { dictionaries } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/locale";
import { MOCK_CATALOG, MOCK_POSITIONS } from "@/lib/mock/assets";
import { OFFERINGS } from "@/lib/mock/offerings";

export type Entry = { path: string; value: unknown };
/** Every string, and every function with the text it returns for made-up arguments. */
export function entries(node: unknown, path = ""): Entry[] {
  if (typeof node === "function") return [{ path: `${path}(${node.length})`, value: node(...Array.from({ length: 8 }, (_, index) => `⟨${index}⟩`)) }];
  if (node === null || typeof node !== "object") return [{ path, value: node }];
  return Object.entries(node).flatMap(([key, value]) => entries(value, `${path}.${key}`));
}
/** Keys whose value is read by the code, never shown. */
export const isCode = ({ path }: Entry) => /\.(href|id|unit|weight)$/.test(path);

/** The words of a text, without what is the same in every language: names in code, addresses, file names. */
export function wordsOf(text: string): string[] {
  const plain = text.replace(/⟨\d⟩/g, " ").replace(/\S*(?:@|:\/\/|[a-z]\.[a-z]|_)\S*/g, " ").replace(/(^|[\s(“"])\/\S*/g, " ");
  return (plain.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /^\p{L}?\p{Ll}+$/u.test(word)).map((word) => word.toLowerCase());
}

/** The demo companies and portfolio carry their texts next to the data. Their names are the same in both. */
export function demoTexts(node: unknown, locale: Locale): string[] {
  if (typeof node === "string") return [node];
  if (node === null || typeof node !== "object") return [];
  const text = node as Partial<Record<Locale, unknown>>;
  if (typeof text.en === "string" && typeof text.pt === "string") return [text[locale] as string];
  return Object.values(node).flatMap((value) => demoTexts(value, locale));
}
export const DEMO = [MOCK_POSITIONS, MOCK_CATALOG, OFFERINGS];
export const textsIn = (locale: Locale) => entries(dictionaries[locale]).filter((entry) => !isCode(entry)).map(({ value }) => String(value));
export const vocabulary = (locale: Locale) => new Set([...textsIn(locale), ...demoTexts(DEMO, locale)].flatMap(wordsOf));

/** The texts of `found` with a word that only the other language has. */
export function foreign(found: string[], own: Set<string>, other: Set<string>): string[] {
  return found.filter((text) => wordsOf(text).some((word) => other.has(word) && !own.has(word)));
}
