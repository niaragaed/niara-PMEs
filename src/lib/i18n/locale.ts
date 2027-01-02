/**
 * The part of the language handling that does not depend on the server: the locale type, the
 * cookie contract shared by every Niara product (docs/language.md) and normalization. Kept apart
 * from server.ts on purpose: that module imports `next/headers`, which only exists on the server,
 * and a client component importing a constant from there would break the build.
 */

export type Locale = "en" | "pt";

/** In the order the switcher shows them. */
export const LOCALES: readonly Locale[] = ["en", "pt"];

/** Before the person chooses, always this, whatever the browser says. */
export const DEFAULT_LOCALE: Locale = "en";

/** The choice, shared by every Niara product. The rules are in docs/language.md. */
export const LANG_COOKIE = "niara_ui_lang";

/** What this site used before LANG_COOKIE. Only read by src/proxy.ts, once, and then deleted. */
export const OLD_LOCALE_COOKIE = "niara_locale";

const SHARED_DOMAIN = "niaraglobal.com";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/** Any value other than exactly "en" or "pt" becomes null. */
export function parseLocale(value: string | undefined | null): Locale | null {
  return value === "en" || value === "pt" ? value : null;
}

/** What a LANG_COOKIE value means: anything that isn't a language (or no cookie) is English. */
export function localeFromCookie(value: string | undefined | null): Locale {
  return parseLocale(value) ?? DEFAULT_LOCALE;
}

/** The value of LANG_COOKIE in document.cookie. */
export function localeFromDocumentCookie(documentCookie: string): Locale {
  const pair = documentCookie.split("; ").find((part) => part.startsWith(`${LANG_COOKIE}=`));
  return localeFromCookie(pair?.slice(LANG_COOKIE.length + 1));
}

/**
 * The Domain of LANG_COOKIE: shared on niaraglobal.com and its subdomains, and none (host-only)
 * anywhere else, such as previews and localhost, where a browser would refuse it.
 */
function cookieDomain(host: string | null | undefined): string | undefined {
  const name = (host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  return name === SHARED_DOMAIN || name.endsWith(`.${SHARED_DOMAIN}`) ? SHARED_DOMAIN : undefined;
}

/** The host the visitor typed: behind a proxy it is in x-forwarded-host. */
export function visitorHost(headers: Pick<Headers, "get">): string | null {
  return headers.get("x-forwarded-host") ?? headers.get("host");
}

/** How LANG_COOKIE is written, always. Not HttpOnly: LanguageSync reads it in the browser. */
export function langCookieOptions(host: string | null | undefined) {
  const domain = cookieDomain(host);
  return {
    path: "/",
    maxAge: ONE_YEAR_SECONDS,
    sameSite: "lax" as const,
    secure: true,
    ...(domain ? { domain } : {}),
  };
}

/** Value for <html lang>. */
export function htmlLang(locale: Locale): string {
  return locale === "pt" ? "pt-BR" : "en";
}

/** BCP 47 tag for Intl formatting and sorting in the interface language. */
export function intlLocale(locale: Locale): string {
  return locale === "pt" ? "pt-BR" : "en-US";
}

/**
 * Demo content written in both languages next to the data itself (fictitious companies in the
 * mock catalog) instead of in the dictionaries — see src/lib/mock/offerings.ts.
 */
export type LocalizedText = Record<Locale, string>;

export function localize(text: LocalizedText, locale: Locale): string {
  return text[locale];
}
