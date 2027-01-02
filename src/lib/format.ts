import { formatUnits } from "viem";
import { intlLocale, type Locale } from "@/lib/i18n/locale";

// Numbers, money, dates and on-chain values as the visitor reads them, in the language of the site
// (docs/language.md). The currency never changes, only how it is written: R$ 5.000,00 in Portuguese,
// R$5,000.00 in English. Components use useFormat(), the server getFormat(); nothing else in src/
// calls Intl or toLocaleString for a value on the screen.

/**
 * The offerings are Brazilian, so a day is a day in Brasília. A fixed zone also gives the server (UTC
 * on Vercel) and the browser the same text, which React requires.
 */
const TIME_ZONE = "America/Sao_Paulo";

/** ICU writes a narrow no-break space before AM/PM in some versions and a plain space in others. */
const plainSpaces = (text: string) => text.replace(/\u202f/g, " ");

function buildFormatters(locale: Locale) {
  const tag = intlLocale(locale);
  const brl = new Intl.NumberFormat(tag, { style: "currency", currency: "BRL" });
  const decimal = new Intl.NumberFormat(tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // English names the month: 03/04 is another day for a reader in the US and one in the UK.
  const dateStyle = locale === "pt" ? "short" : "medium";
  const date = new Intl.DateTimeFormat(tag, { dateStyle, timeZone: TIME_ZONE });
  const dateTime = new Intl.DateTimeFormat(tag, { dateStyle, timeStyle: "short", timeZone: TIME_ZONE });

  /** At most 2 decimals unless told otherwise, and none for a whole number. */
  const formatNumber = (value: number | bigint, maximumFractionDigits = 2): string =>
    new Intl.NumberFormat(tag, { maximumFractionDigits }).format(value);

  /**
   * An on-chain amount (bigint in the contract's raw unit). 2 decimals are enough for shares and
   * mBRL. Never for ETH: a gas cost of 0.004 would read "0", so use formatEth.
   */
  const formatToken = (value: bigint, decimals: number, symbol: string, maximumFractionDigits = 2): string =>
    `${formatNumber(Number(formatUnits(value, decimals)), maximumFractionDigits)} ${symbol}`;

  const formatDateTime = (value: string | number | Date): string => plainSpaces(dateTime.format(new Date(value)));

  return {
    formatBRL: (value: number): string => brl.format(value),
    formatSignedBRL: (value: number): string => `${value < 0 ? "-" : "+"}${brl.format(Math.abs(value))}`,
    formatNumber,
    /** Always 2 decimals. */
    formatDecimal: (value: number): string => decimal.format(value),
    formatPercent: (value: number): string => `${decimal.format(value)}%`,
    formatSignedPercent: (value: number): string => `${value < 0 ? "-" : "+"}${decimal.format(Math.abs(value))}%`,
    formatDate: (value: string | number | Date): string => date.format(new Date(value)),
    formatDateTime,
    formatToken,
    formatEth: (valueWei: bigint): string => formatToken(valueWei, 18, "ETH", 6),
    /** The end of an on-chain offering. It names the zone, because the hour matters. */
    formatDeadline: (unixSeconds: bigint): string =>
      unixSeconds === BigInt(0) ? "—" : `${formatDateTime(Number(unixSeconds) * 1000)} (GMT-3)`,
  };
}

export type Formatters = ReturnType<typeof buildFormatters>;

const FORMATTERS: Record<Locale, Formatters> = { en: buildFormatters("en"), pt: buildFormatters("pt") };

export function formatters(locale: Locale): Formatters {
  return FORMATTERS[locale];
}
