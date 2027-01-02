# The language of every Niara product

One choice for all of them: a person who chooses Portuguese in one product finds the others in Portuguese. This page is
the contract. `niara-PMEs` is the first product that follows it; the code to copy is at the end.

## What the person sees

1. A first visit is in **English**, whatever the browser, the country or the system says. Never read `Accept-Language`,
   `navigator.language` or the IP to pick a language.
2. Portuguese comes only after the person chooses it, and then stays.
3. Numbers, money and dates follow the language. The currency doesn't change, only how it is written.
4. No page mixes the two. Every text exists in both: errors, page titles, `aria-label`, `alt`, emails and PDFs too.

## The cookie

| | |
|---|---|
| Name | `niara_ui_lang` |
| Value | exactly `en` or `pt`. No cookie, or anything else (`PT`, `pt-BR`, empty), is English |
| `Path` | `/` |
| `Max-Age` | `31536000` (one year, counted from the choice) |
| `SameSite` | `Lax` |
| `Secure` | yes |
| `HttpOnly` | no: a page may have to read it in the browser (rule 4 below) |
| `Domain` | `niaraglobal.com` if the host is `niaraglobal.com` or ends in `.niaraglobal.com`. On any other host (previews, `localhost`), no `Domain` at all |

Rules for writing it:

1. Write it **only when the person chooses**. Don't store English on the first visit, and don't renew it: an answer that
   arrives late would undo a newer choice made in another tab or product.
2. On a `niaraglobal.com` host, **never write it without `Domain`**. The browser would keep two cookies with the same name
   and that product would stop following the others.
3. Compare the host by its end, with the dot: `evilniaraglobal.com` and `niaraglobal.com.evil.com` are not ours. Behind
   a proxy, use the host that the visitor typed (`x-forwarded-host`), without the port, in lower case.
4. The choice can change in another tab or product. When the person comes back to a page (`visibilitychange`, `pageshow`),
   compare the cookie with the language on the screen and render again if they differ.

It is a new name on purpose. The Wallet has a cookie `niara_lang` without `Domain`, and a shared cookie with that name
would break its switch.

It holds a preference the person asked for and nothing about the person. Don't put anything else in it.

## Server and browser render the same language

The server reads the cookie, renders in that language and sends the language with the page. The browser's first render
uses **that value**, not the cookie, so nothing changes on the screen. `<html lang>` is `en` or `pt-BR`.

If a product can only read the cookie in the browser, it must not show a text before reading it.

Format dates with a fixed time zone. The server's and the visitor's are different, and the text would change.

## A product that already had its own cookie

Keep the choice people made with it, once:

1. If `niara_ui_lang` is missing and the old cookie has `en` or `pt`, use that value **for this same page** and write it
   in the new cookie.
2. Delete the old cookie, whatever it had. Delete it with the `Path` and `Domain` it was written with.
3. If both exist, the new one wins.
4. Do it only when answering a page read (`GET`): on a `POST`, the person may be choosing a language at that moment.

The Wallet's `niara_lang` is its own: only the Wallet reads, moves or deletes it.

## Formats

| | English | Portuguese |
|---|---|---|
| Money | `R$5,000,000.00` | `R$ 5.000.000,00` |
| Number | `1,234.5` | `1.234,5` |
| Date | `Jul 19, 2026` | `19/07/2026` |
| Date and time | `Jul 19, 2026, 10:30 PM` | `19/07/2026, 22:30` |
| Typed amount | `5,000,000.00` | `5.000.000,00` |
| Typed date | `2026-07-19` | `19/07/2026` |
| `Intl` locale | `en-US` | `pt-BR` |

- English dates name the month when shown, and start with the year when typed: `03/04` is another day in the US and the UK.
- **Refuse an amount typed in the other format, never guess.** `1.500` is fifteen hundred in Portuguese and is not an
  amount in English. A separator before 3 digits is thousands, and before 1 or 2 it is decimals.
- When the person switches with a form half filled, convert what they typed.
- A text that the server stores and shows later, such as the reason of a failure, is stored in both languages.
- What people typed (a company name, a description) is shown as they typed it.

## On a computer that isn't the real site

`Secure` cookies work on `http://localhost` in Chrome, Edge and Firefox. Safari may refuse them there, and every
browser does on `http://` with an IP address, such as a phone opening the computer's dev server. The choice isn't kept in those cases.
Use HTTPS there; don't drop `Secure`.

## Code to copy

No dependencies. In this repository it is `src/lib/i18n/locale.ts`.

```ts
export type Locale = "en" | "pt";
export const LANG_COOKIE = "niara_ui_lang";
const SHARED_DOMAIN = "niaraglobal.com";

export function localeFromCookie(value: string | undefined | null): Locale {
  return value === "pt" ? "pt" : "en";
}

/** `host` is the one the visitor typed: x-forwarded-host, or host. */
export function langCookieOptions(host: string | null | undefined) {
  const name = (host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  const shared = name === SHARED_DOMAIN || name.endsWith(`.${SHARED_DOMAIN}`);
  return {
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
    sameSite: "lax" as const,
    secure: true,
    ...(shared ? { domain: SHARED_DOMAIN } : {}),
  };
}
```

A product with no server writes the same cookie from the browser:

```js
function saveLanguage(locale) {
  const host = location.hostname;
  const shared = host === "niaraglobal.com" || host.endsWith(".niaraglobal.com");
  document.cookie =
    `niara_ui_lang=${locale === "pt" ? "pt" : "en"}; Path=/; Max-Age=31536000; SameSite=Lax; Secure` +
    (shared ? "; Domain=niaraglobal.com" : "");
}
```

## Check before shipping

- [ ] A browser in Portuguese opens the first visit in English, and no cookie is written.
- [ ] After choosing Portuguese: reload, close and open the browser, open another product. All in Portuguese.
- [ ] `pt-BR`, `PT` and an empty cookie give English.
- [ ] The cookie has `Domain=niaraglobal.com` on a real subdomain, and none on a preview.
- [ ] The old cookie's choice is kept, and the old cookie is gone.
- [ ] No text changes on the screen while the page loads, and the console has no hydration error.
- [ ] A test fails when a text exists in one language only, and when a page in Portuguese shows an English word.

In this repository: `tests/language-cookie.test.ts`, `tests/language-texts.test.ts`, `tests/language-pages.test.ts` and
`tests/language-formats.test.ts`.
