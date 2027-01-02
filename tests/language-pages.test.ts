import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import GlobalError from "@/app/global-error";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { OFFERINGS } from "@/lib/mock/offerings";
import { ACTIVE_ID, DRAFT_ID, SOLANA_OFFERING_ID, arrive, document, open, visibleTexts, type PageVisit } from "./support/pages";
import { OFFERING_ID } from "./support/state";
import { foreign, vocabulary } from "./support/vocabulary";

// Every page of the site, for every kind of visitor, in both languages: no page shows a word that only the
// other language has.

const WORDS = { en: vocabulary("en"), pt: vocabulary("pt") };

const SOLANA_ADDRESS = "So11111111111111111111111111111111111111112";
const byOwner: PageVisit["visitor"][] = ["signedOut", "investor", "issuer"];
const publication = (sync_status: string, over: Record<string, unknown> = {}): PageVisit => ({
  page: "empresa/ofertas/[id]/publicar/page.tsx", visitor: "issuer", params: { id: DRAFT_ID },
  rows: (rows) => void Object.assign(rows.offerings.find(({ id }) => id === DRAFT_ID)!, { sync_status, ...over }),
});
const REASON = JSON.stringify({ en: "Zzreason", pt: "Zzreason" });
const mined = { contract_address: `0x${"a".repeat(40)}`, token_address: `0x${"b".repeat(40)}`, tx_hash: `0x${"c".repeat(64)}` };
const onSolana = { rede: "solana-devnet", contract_address: SOLANA_ADDRESS, token_address: SOLANA_ADDRESS, tx_hash: "5".repeat(88) };

const VISITS: PageVisit[] = [
  ...byOwner.map((visitor): PageVisit => ({ page: "page.tsx", visitor })),
  { page: "ativos/page.tsx", visitor: "investor" },
  { page: "cadastro/page.tsx", visitor: "signedOut" },
  { page: "cadastro/page.tsx", visitor: "noAccount" },
  { page: "empresa/ofertas/page.tsx", visitor: "issuer" },
  { page: "empresa/ofertas/diagnostico/page.tsx", visitor: "issuer" },
  publication("nao_onchain"),
  publication("nao_onchain", { rede: "solana-devnet" }),
  publication("nao_onchain", { status: "active" }),
  publication("nao_onchain", { share_price_cents: null }),
  publication("nao_onchain", { hard_cap_cents: 2_000_000_000, closes_at: "2099-01-01T00:00:00Z" }),
  ...[mined, onSolana].flatMap((addresses) => [
    publication("pendente", { ...addresses, contract_address: null, token_address: null }),
    publication("divergente", { ...addresses, contract_address: null, token_address: null, onchain_last_error: REASON }),
    publication("divergente", { ...addresses, onchain_last_error: REASON }),
    publication("confirmada", addresses),
  ]),
  { page: "entrar/page.tsx", visitor: "signedOut" },
  { page: "entrar/page.tsx", visitor: "signedOut", search: { intent: "captacao" } },
  { page: "entrar/page.tsx", visitor: "signedOut", search: { aviso: "login" } },
  { page: "investir/page.tsx", visitor: "investor" },
  { page: "investir/page.tsx", visitor: "investor", rows: (rows) => void Object.assign(rows, { offerings: [], investments: [] }) },
  { page: "investir/[offeringId]/page.tsx", visitor: "investor", params: { offeringId: ACTIVE_ID } },
  { page: "investir/[offeringId]/page.tsx", visitor: "issuer", params: { offeringId: ACTIVE_ID } },
  { page: "investir/onchain/page.tsx", visitor: "signedOut" },
  { page: "investir/onchain/page.tsx", visitor: "partner", search: { rede: "solana" } },
  ...["ativos-e-tokens", "titulos-de-divida", "token-agro", "token-auto", "token-imobiliario", "token-pmes"].flatMap((category) =>
    (["investor", "issuer"] as const).map((visitor): PageVisit => ({ page: `negociar/${category}/page.tsx`, visitor })),
  ),
  ...[...OFFERINGS.map(({ slug }) => slug), OFFERING_ID].map((slug): PageVisit => ({ page: "negociar/oferta/[slug]/page.tsx", visitor: "investor", params: { slug } })),
  { page: "negociar/oferta/[slug]/page.tsx", visitor: "issuer", params: { slug: SOLANA_OFFERING_ID } },
  { page: "perfil/page.tsx", visitor: "investor" },
  { page: "perfil/page.tsx", visitor: "investor", search: { onboarding: "1", aviso: "apenas-empresa" } },
  { page: "perfil/page.tsx", visitor: "issuer", search: { aviso: "apenas-investidor" } },
  { page: "sobre/contato/page.tsx", visitor: "signedOut" },
  { page: "sobre/documentos/page.tsx", visitor: "signedOut" },
  { page: "socios/page.tsx", visitor: "signedOut" },
  { page: "socios/page.tsx", visitor: "investor" },
  { page: "socios/page.tsx", visitor: "partner" },
  { page: "styleguide/page.tsx", visitor: "signedOut" },
  { page: "not-found.tsx", visitor: "signedOut" },
  { page: "error.tsx", visitor: "signedOut" },
  { page: "empresa/ofertas/[id]/not-found.tsx", visitor: "issuer" },
  { page: "investir/[offeringId]/not-found.tsx", visitor: "investor" },
  { page: "negociar/oferta/[slug]/not-found.tsx", visitor: "investor" },
];
/** The styleguide shows the names of the design tokens. */
const TOKENS = ["border", "chip-sage", "full"];
/** /conta only redirects. global-error.tsx is outside the layout, and has its own test below. */
const NOT_VISITED = ["conta/page.tsx", "global-error.tsx"];

test("every page is visited here", () => {
  const files = readdirSync("src/app", { recursive: true, encoding: "utf8" }).map((file) => file.replaceAll("\\", "/"));
  const pages = files.filter((file) => /(^|\/)(page|not-found|error|global-error|loading|template|default)\.tsx$/.test(file));
  assert.deepEqual([...new Set([...VISITS.map(({ page }) => page), ...NOT_VISITED])].sort(), pages.sort());
});

test("no page shows a word of the other language", async (t) => {
  // The chains can't be read here, and the pages log that.
  const log = console.error;
  console.error = () => {};
  t.after(() => void (console.error = log));
  const wrong: Record<string, string[]> = {};
  for (const visit of VISITS) {
    for (const [language, other] of [["pt", "en"], ["en", "pt"]] as const) {
      const where = `${visit.page} ${visit.visitor} in ${language}`;
      const { html, meta } = await open(visit, language);
      const shown = visibleTexts(html);
      assert.ok(html.includes(`<html lang="${language === "pt" ? "pt-BR" : "en"}"`), where);
      assert.ok(shown.length > 30, where);
      const mixed = foreign([...meta, ...shown], WORDS[language], WORDS[other]).filter((text) => visit.page !== "styleguide/page.tsx" || !TOKENS.includes(text));
      if (mixed.length > 0) wrong[where] = mixed;
    }
  }
  assert.deepEqual(wrong, {});
});

// Outside the layout, so it reads the cookie by itself, and only in the browser: here it is the English one.
test("the error page of the layout itself is in English until the browser reads the cookie", () => {
  const html = renderToStaticMarkup(createElement(GlobalError, { error: null, retry: () => {} }));
  assert.deepEqual(foreign(visibleTexts(html), WORDS.en, WORDS.pt), []);
  assert.ok(html.startsWith('<html lang="en"') && html.includes(dictionaries.en.errorPage.title));
});

test("the test above sees a text that is wrong", async () => {
  arrive("signedOut", "pt");
  const { title, retry } = dictionaries.en.errorPage;
  const html = await document(createElement("button", { "aria-label": retry }, title));
  assert.deepEqual(foreign(visibleTexts(html), WORDS.pt, WORDS.en), [retry, title]);
});
