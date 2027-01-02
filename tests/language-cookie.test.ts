import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { createElement } from "react";
import { switchLocale } from "@/app/actions/set-locale";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { langCookieOptions, localeFromCookie, localeFromDocumentCookie } from "@/lib/i18n/locale";
import { getLocale } from "@/lib/i18n/server";
import { proxy } from "@/proxy";
import { document, visibleTexts } from "./support/pages";
import { reset, state } from "./support/state";

// docs/language.md, with a browser that only speaks Portuguese (see `headers` in support/stubs.mjs).

beforeEach(reset);

const YEAR = 31_536_000;
type Stored = { value: string; domain: string | null; expires: number | null };

/** The cookies of a browser, and what it sees of the site: the proxy, the page or action, and the answers. */
function browser(host = "site.test", jar = new Map<string, Stored>()) {
  let now = 0;
  const alive = () => [...jar].filter(([, { expires }]) => expires === null || expires > now);
  const header = () => alive().map(([name, { value }]) => `${name}=${value}`).join("; ");
  const store = (line: string) => {
    const [pair, ...attributes] = line.split("; ");
    const at = pair.indexOf("=");
    const attribute = (name: string) => attributes.find((part) => part.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
    const maxAge = attribute("max-age");
    if (maxAge !== null && Number(maxAge) <= 0) jar.delete(pair.slice(0, at));
    else jar.set(pair.slice(0, at), { value: pair.slice(at + 1), domain: attribute("domain"), expires: maxAge === null ? null : now + Number(maxAge) });
  };
  /** Through the proxy. Whatever runs after it sees the cookies that the proxy passes on. */
  const request = async (method: "GET" | "POST") => {
    const before = state.onGetUser;
    reset();
    state.onGetUser = before;
    state.headers = { host };
    const response = await proxy(new NextRequest(`https://${host}/`, { method, headers: { cookie: header(), host, "accept-language": "pt-BR,pt;q=0.9" } }));
    const passed = response.headers.get("x-middleware-request-cookie") ?? "";
    state.cookies = passed.split("; ").filter(Boolean).map((pair) => ({ name: pair.slice(0, pair.indexOf("=")), value: pair.slice(pair.indexOf("=") + 1) }));
    const written = response.headers.getSetCookie();
    written.forEach(store);
    return written;
  };
  return {
    jar,
    header,
    /** Opens or reloads a page: the HTML document and the cookies the answer wrote. */
    async open() {
      const written = await request("GET");
      const html = await document(createElement("p", null, `locale:${await getLocale()}`));
      return { html, written, lang: /<html lang="([^"]+)"/.exec(html)![1] };
    },
    async choose(locale: string) {
      const written = await request("POST");
      const form = new FormData();
      form.set("locale", locale);
      await switchLocale(form);
      for (const { name, value, options } of state.setCookies) {
        store([`${name}=${value}`, `Max-Age=${options.maxAge}`, ...(options.domain ? [`Domain=${options.domain}`] : [])].join("; "));
      }
      return { written, set: state.setCookies };
    },
    /** Closes the browser, and opens it again after `seconds`. */
    later(seconds: number) {
      now += seconds;
      for (const [name, { expires }] of jar) if (expires === null) jar.delete(name);
    },
  };
}

test("the first visit is in English, whatever the browser says, and writes nothing", async () => {
  const visitor = browser();
  const { html, lang, written } = await visitor.open();
  assert.equal(lang, "en");
  assert.ok(visibleTexts(html).includes(dictionaries.en.common.skipToContent));
  assert.deepEqual([written, visitor.header()], [[], ""]);
});

test("a choice stays after a reload, a new session and almost a year, and then it is English again", async () => {
  const visitor = browser();
  await visitor.choose("pt");
  for (const seconds of [0, 0, 60, YEAR - 120]) {
    visitor.later(seconds);
    const { html, lang } = await visitor.open();
    assert.equal(lang, "pt-BR");
    assert.ok(visibleTexts(html).includes(dictionaries.pt.common.skipToContent));
  }
  visitor.later(120);
  assert.equal((await visitor.open()).lang, "en");

  await visitor.choose("pt");
  await visitor.choose("en");
  assert.equal((await visitor.open()).lang, "en");
  await visitor.choose("de");
  assert.deepEqual([state.setCookies, visitor.header()], [[], "niara_ui_lang=en"]);
});

test("the cookie has exactly the attributes of the contract, and a domain only on niaraglobal.com", async () => {
  const attributes = { path: "/", maxAge: YEAR, sameSite: "lax", secure: true };
  for (const host of ["niaraglobal.com", "sme.niaraglobal.com", "a.b.niaraglobal.com", "SME.NiaraGlobal.com:443"]) {
    const { set } = await browser(host).choose("pt");
    assert.deepEqual(set[0], { name: "niara_ui_lang", value: "pt", options: { ...attributes, domain: "niaraglobal.com" } }, host);
  }
  for (const host of ["evilniaraglobal.com", "niaraglobal.com.evil.com", "niaraglobal.com.br", "niara-pmes.vercel.app", "localhost:3000", "127.0.0.1", ""]) {
    assert.deepEqual(langCookieOptions(host), attributes, host);
  }
  assert.deepEqual(langCookieOptions(null), attributes);
  // Behind a proxy, the host that the visitor typed is in another header.
  reset();
  state.headers = { host: "internal.vercel.app", "x-forwarded-host": "sme.niaraglobal.com" };
  const form = new FormData();
  form.set("locale", "pt");
  await switchLocale(form);
  assert.equal(state.setCookies[0].options.domain, "niaraglobal.com");
});

const old = (value: string, more: [string, string][] = []) =>
  new Map<string, Stored>([["niara_locale", value] as [string, string], ...more].map(([name, text]) => [name, { value: text, domain: null, expires: null }]));
const DELETED = /^niara_locale=; Path=\/; .*Max-Age=0/;

test("a choice made with the old cookie is kept: read once, written in the new one, and deleted", async () => {
  for (const [value, lang] of [["pt", "pt-BR"], ["en", "en"]]) {
    const visitor = browser("sme.niaraglobal.com", old(value));
    const first = await visitor.open();
    assert.equal(first.lang, lang, "already on this page");
    assert.equal(first.written.length, 2);
    assert.match(first.written[0], new RegExp(`^niara_ui_lang=${value}; Path=/; .*Max-Age=${YEAR}; Domain=niaraglobal\\.com; Secure; SameSite=lax$`));
    assert.match(first.written[1], DELETED);
    assert.equal(visitor.header(), `niara_ui_lang=${value}`);
    const second = await visitor.open();
    assert.deepEqual([second.lang, second.written], [lang, []]);
  }
});

test("the new cookie wins over the old one, and an old one that isn't a language is only deleted", async () => {
  for (const jar of [old("pt", [["niara_ui_lang", "en"]]), old("pt", [["niara_ui_lang", "xx"]]), old("fr"), old("")]) {
    const visitor = browser("site.test", jar);
    const { lang, written } = await visitor.open();
    assert.equal(lang, "en");
    assert.equal(written.length, 1);
    assert.match(written[0], DELETED);
  }
});

test("the old choice also survives a session that is refreshed in the same request", async () => {
  state.onGetUser = ({ cookies }) => cookies.setAll([{ name: "sb-token", value: "new", options: { path: "/" } }]);
  const visitor = browser("site.test", old("pt", [["sb-token", "old"]]));
  const { lang } = await visitor.open();
  assert.equal(lang, "pt-BR");
  assert.deepEqual([...visitor.jar].map(([name, { value }]) => `${name}=${value}`).sort(), ["niara_ui_lang=pt", "sb-token=new"]);
});

test("choosing a language with the old cookie still there writes only the choice", async () => {
  const visitor = browser("site.test", old("pt"));
  const { written } = await visitor.choose("en");
  assert.deepEqual(written, []); // the proxy leaves the answer of an action alone
  assert.equal(visitor.header(), "niara_ui_lang=en");
  assert.equal((await visitor.open()).lang, "en");
});

test("anything else in the cookie is English", async () => {
  for (const value of ["PT", "pt-BR", "en-US", "fr", "", "%70t", "pt;", " pt", "null", "constructor", "__proto__", "p".repeat(4000)]) {
    assert.equal(localeFromCookie(value), "en", value);
  }
  for (const value of ["PT", "pt-BR", "fr", "%70t", "__proto__"]) {
    const jar = new Map<string, Stored>([["niara_ui_lang", { value, domain: null, expires: null }]]);
    assert.equal((await browser("site.test", jar).open()).lang, "en", value);
  }
  assert.deepEqual(
    ["", "niara_ui_lang=pt", "a=1; niara_ui_lang=pt; b=2", "x_niara_ui_lang=pt", "niara_ui_lang=PT", "niara_locale=pt"].map(localeFromDocumentCookie),
    ["en", "pt", "pt", "en", "en", "en"],
  );
});

test("the browser renders the same HTML as the server, so nothing changes on the screen", async (t) => {
  for (const [language, other] of [["en", "pt"], ["pt", "en"]] as const) {
    const visitor = browser();
    if (language === "pt") await visitor.choose("pt");
    const { html } = await visitor.open();
    // The browser renders with what the page sent it. Its own language and clock must not matter.
    const real = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: other, languages: [other], userAgent: "test" } });
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      assert.equal(await document(createElement("p", null, `locale:${await getLocale()}`)), html);
    } finally {
      Object.defineProperty(globalThis, "navigator", real);
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
    assert.equal(html.includes(dictionaries[language].common.skipToContent), true);
    assert.equal(html.includes(dictionaries[other].common.skipToContent), false);
  }
  t.diagnostic("the hydration in a real browser is checked by hand, see docs/language.md");
});
