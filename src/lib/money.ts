// Exact conversion of reais (the text of a form field) to cents (bigint) and back — never through a
// float. Amounts are typed in the format of the site's language: 5.000.000,00 in Portuguese,
// 5,000,000.00 in English. The two formats never read the same text as two amounts: a separator
// before 3 digits is thousands and before 1 or 2 is decimals, so a text written in the other format
// is refused, not misread. The thousands separator is optional.
import type { Locale } from "@/lib/i18n/locale";

const FORMATS: Record<Locale, { pattern: RegExp; thousands: string; decimal: string }> = {
  en: { pattern: /^(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d{1,2})?$/, thousands: ",", decimal: "." },
  pt: { pattern: /^(?:\d{1,3}(?:\.\d{3})*|\d+)(?:,\d{1,2})?$/, thousands: ".", decimal: "," },
};

/** null when the text isn't an amount in the format of `locale`. */
export function reaisToCents(value: string, locale: Locale): bigint | null {
  const { pattern, thousands, decimal } = FORMATS[locale];
  if (!pattern.test(value)) return null;
  const [integerPart, decimalPart = ""] = value.replaceAll(thousands, "").split(decimal);
  return BigInt(integerPart) * BigInt(100) + BigInt(decimalPart.padEnd(2, "0"));
}

/** The exact inverse of reaisToCents, with the thousands separators. */
export function centsToReais(cents: bigint, locale: Locale): string {
  const { thousands, decimal } = FORMATS[locale];
  const negative = cents < BigInt(0);
  const absolute = negative ? -cents : cents;
  const integerPart = (absolute / BigInt(100)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, thousands);
  const centsPart = (absolute % BigInt(100)).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${integerPart}${decimal}${centsPart}`;
}

/** An amount already typed, when the person switches the language. Anything else stays as it is. */
export function convertMoneyText(value: string, from: Locale, to: Locale): string {
  const cents = reaisToCents(value.trim(), from);
  // "100" is the same in both.
  if (cents === null || reaisToCents(value.trim(), to) !== null) return value;
  return centsToReais(cents, to);
}
