import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createAccount } from "@/app/cadastro/actions";
import { createOffering } from "@/app/empresa/ofertas/actions";
import { registerAttempt } from "@/app/empresa/ofertas/onchain-actions";
import { registerAttemptSolana } from "@/app/empresa/ofertas/solana-actions";
import { reserveInvestment } from "@/app/investir/actions";
import { updateProfile } from "@/app/perfil/actions";
import { en } from "@/lib/i18n/en";
import { pt } from "@/lib/i18n/pt-br";
import { isPasswordTooLong, LIMITS } from "@/lib/input-limits";
import { isValidEmail } from "@/lib/masks";
import { reaisToCents } from "@/lib/money";
import { ACCOUNT_ID, OFFERING_ID, outcome, signInAs, state, writes } from "./support/state";

const DAY = 86_400;
const languages = [["pt", pt.serverErrors], ["en", en.serverErrors]] as const;
const speak = (locale: string) => state.cookies.push({ name: "niara_ui_lang", value: locale });

/** Every text a dictionary section can produce, with the number a message was built with left out. */
const texts = (section: unknown): string[] =>
  typeof section === "string" ? [section] : typeof section === "function" ? [] : Object.values(section as object).flatMap(texts);

test("a refused form answers only with messages of the visitor's language", async () => {
  const x = "x".repeat(3000);
  const people = ["fullName", "legalName", "tradeName", "taxId", "birthDate", "annualRevenueReais", "phone", "cep", "street", "number", "complement", "district", "city", "state"];
  const profile = [...people, "sector", "businessSummary", "publishCnpj"];
  const offering = ["baseCapReais", "targetMinReais", "additionalLotPct", "windowDays", "sharePriceReais", "category", "network"];
  const forms = [
    ["createAccount investor", null, people, (input: unknown) => createAccount("investor", input)],
    ["createAccount issuer", null, people, (input: unknown) => createAccount("issuer", input)],
    ["updateProfile investor", "investor", profile, updateProfile],
    ["updateProfile issuer", "issuer", profile, updateProfile],
    ["createOffering", "issuer", offering, createOffering],
    ["reserveInvestment", "investor", ["offeringId", "amountReais"], reserveInvestment],
  ] as const;
  for (const [locale, e] of languages) {
    const known = new Set([...texts(e), ...Object.values(LIMITS).map((max) => e.tooLong(max))]);
    for (const [name, role, fields, call] of forms) {
      for (const value of [undefined, null, "", 5, 1.5, NaN, Infinity, true, [], {}, x]) {
        signInAs(role);
        speak(locale);
        const { result } = await outcome(() => call(Object.fromEntries(fields.map((field) => [field, value]))));
        const { status, message, fieldErrors } = result as { status: string; message: string; fieldErrors: Record<string, string> };
        assert.equal(status, "error");
        for (const text of [message, ...Object.values(fieldErrors)]) assert.ok(known.has(text), `${locale} ${name} ${String(value).slice(0, 9)}: ${text}`);
        assert.deepEqual(writes(), []);
      }
    }
  }
});

test("an empty lot or period is refused with its own message, never stored as 0", async () => {
  for (const [locale, e] of languages) {
    const cents = locale === "pt" ? ",00" : ".00";
    const valid = { baseCapReais: `100${cents}`, targetMinReais: `50${cents}`, additionalLotPct: "0", windowDays: "30", sharePriceReais: `10${cents}`, category: "pmes", network: "sepolia" };
    for (const [field, message] of [["additionalLotPct", e.offerings.lotRequired], ["windowDays", e.offerings.windowRequired]] as const) {
      for (const value of [undefined, null, "", "  ", []]) {
        signInAs("issuer");
        speak(locale);
        assert.deepEqual(await createOffering({ ...valid, [field]: value }), { status: "error", message: e.fixFields, fieldErrors: { [field]: message } });
        assert.deepEqual(writes(), []);
      }
    }
    signInAs("issuer");
    speak(locale);
    assert.deepEqual(await createOffering(valid), { status: "success" });
    assert.equal(writes()[0].values?.hard_cap_cents, "10000");
  }
});

test("a publication deadline is bounded by the opens_at that is stored", async (t) => {
  // Half a second past the whole one: the window counts from opens_at, not from a rounded second.
  const now = 1_800_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 + 500 });
  const actions = [
    [registerAttempt, { txHash: `0x${"ab".repeat(32)}` }],
    [registerAttemptSolana, { signature: "5".repeat(88), lastValidBlockHeight: 1 }],
  ] as const;
  for (const [call, rest] of actions) {
    const send = async (deadlineUnixSeconds: unknown, locale: string) => {
      signInAs("issuer");
      speak(locale);
      Object.assign(state.rows.issuers[0], { wallet_address: "0xabc", solana_wallet_address: "So1" });
      state.rows.offerings = [{ id: OFFERING_ID, issuer_id: ACCOUNT_ID, sync_status: "nao_onchain" }];
      return call({ offeringId: OFFERING_ID, deadlineUnixSeconds, ...rest });
    };
    for (const deadline of [now + 1, now + 180 * DAY]) {
      assert.deepEqual(await send(deadline, "en"), { status: "success" });
      const { opens_at, closes_at } = writes()[0].values as Record<string, string>;
      assert.equal(opens_at, new Date(now * 1000 + 500).toISOString());
      assert.equal(closes_at, new Date(deadline * 1000).toISOString());
    }
    for (const [locale, e] of languages) {
      for (const deadline of [now, now + 180 * DAY + 1, 9_000_000_000_000, Number.MAX_SAFE_INTEGER, 2 ** 53, -1, 1.5, NaN, Infinity, "1", null, undefined]) {
        assert.deepEqual(await send(deadline, locale), { status: "error", message: e.publication.invalidDeadline }, String(deadline));
        assert.deepEqual(state.calls.filter(({ table }) => table === "offerings"), []);
      }
    }
  }
});

test("email and password stop where Supabase Auth does", () => {
  const email = (length: number) => `${"a".repeat(length - 6)}@b.com`;
  assert.equal(isValidEmail(email(LIMITS.email)), true);
  assert.equal(isValidEmail(email(LIMITS.email + 1)), false);
  assert.equal(isPasswordTooLong("x".repeat(72)), false);
  assert.equal(isPasswordTooLong("x".repeat(73)), true);
  assert.equal(isPasswordTooLong("é".repeat(36)), false);
  assert.equal(isPasswordTooLong("é".repeat(37)), true);
});

test("any accepted amount fits a Postgres bigint", () => {
  assert.ok(reaisToCents("9".repeat(LIMITS.money), "en")! <= BigInt("9223372036854775807"));
});

test("every text field of the forms that reach a server has a maxLength, except the password", () => {
  const files = ["cadastro/SignUpPage", "perfil/PersonalDataSection", "entrar/SignInPage", "empresa/OfferingsPage", "investir/OfferingDetailPage", "socios/PartnersLoginForm"];
  for (const file of files) {
    const source = readFileSync(`src/components/${file}.tsx`, "utf8");
    const fields = [...source.matchAll(/<(TextField|TextareaField|input)\s[\s\S]*?\/>/g)].map(([tag]) => tag);
    const text = fields.filter((tag) => !/type="(checkbox|radio|file)"/.test(tag));
    assert.ok(text.length > 0, file);
    for (const tag of text) {
      if (tag.includes('type="password"')) assert.doesNotMatch(tag, /maxLength/, `${file}: ${tag}`);
      else assert.match(tag, /maxLength=\{LIMITS\.\w+\}/, `${file}: ${tag}`);
    }
  }
});
