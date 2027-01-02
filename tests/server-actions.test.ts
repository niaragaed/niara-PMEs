import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as setLocale from "@/app/actions/set-locale";
import * as signUp from "@/app/cadastro/actions";
import * as offerings from "@/app/empresa/ofertas/actions";
import * as onchain from "@/app/empresa/ofertas/onchain-actions";
import * as solana from "@/app/empresa/ofertas/solana-actions";
import * as signIn from "@/app/entrar/actions";
import * as invest from "@/app/investir/actions";
import * as kyc from "@/app/investir/kyc-actions";
import * as profile from "@/app/perfil/actions";
import * as solanaLink from "@/app/perfil/solana-actions";
import { en } from "@/lib/i18n/en";
import { ACCOUNT_ID, OFFERING_ID, outcome, reset, signInAs, state, writes } from "./support/state";

const e = en.serverErrors;
const error = (message: string) => ({ result: { status: "error", message } });
const SIGN_IN = { redirect: "/entrar" };

const FILES: Record<string, Record<string, unknown>> = {
  "src/app/actions/set-locale.ts": setLocale,
  "src/app/cadastro/actions.ts": signUp,
  "src/app/empresa/ofertas/actions.ts": offerings,
  "src/app/empresa/ofertas/onchain-actions.ts": onchain,
  "src/app/empresa/ofertas/solana-actions.ts": solana,
  "src/app/entrar/actions.ts": signIn,
  "src/app/investir/actions.ts": invest,
  "src/app/investir/kyc-actions.ts": kyc,
  "src/app/perfil/actions.ts": profile,
  "src/app/perfil/solana-actions.ts": solanaLink,
};

const file = () => {
  const data = new FormData();
  data.set("file", new File(["x"], "logo.png", { type: "image/png" }));
  return data;
};
const attempt = { offeringId: OFFERING_ID, deadlineUnixSeconds: Math.floor(Date.now() / 1000) + 86_400 };
const evmAttempt = { ...attempt, txHash: `0x${"ab".repeat(32)}` };
const solanaAttempt = { ...attempt, signature: "5".repeat(88), lastValidBlockHeight: 1 };
const newOffering = { baseCapReais: "100.00", targetMinReais: "50.00", additionalLotPct: 0, windowDays: 30, sharePriceReais: "10.00", category: "pmes", network: "sepolia" };

type Outcome = Awaited<ReturnType<typeof outcome>>;
/** What each action answers a caller with no session, given an otherwise valid input. */
const protectedActions: Record<string, { args: unknown[]; noSession: Outcome; role?: "investor" | "issuer" }> = {
  createAccount: { args: ["investor", {}], noSession: SIGN_IN },
  createOffering: { args: [newOffering], noSession: error(e.issuersOnly.createOfferings), role: "issuer" },
  activateOffering: { args: [OFFERING_ID], noSession: error(e.issuersOnly.activateOfferings), role: "issuer" },
  closeOffering: { args: [OFFERING_ID], noSession: error(e.issuersOnly.closeFundraising), role: "issuer" },
  registerAttempt: { args: [evmAttempt], noSession: error(e.issuersOnly.publish), role: "issuer" },
  confirmPublication: { args: [OFFERING_ID], noSession: error(e.issuersOnly.confirm), role: "issuer" },
  checkConsistency: { args: [OFFERING_ID], noSession: error(e.issuersOnly.verify), role: "issuer" },
  registerAttemptSolana: { args: [solanaAttempt], noSession: error(e.issuersOnly.publish), role: "issuer" },
  confirmPublicationSolana: { args: [OFFERING_ID], noSession: error(e.issuersOnly.confirm), role: "issuer" },
  verifyConsistencySolana: { args: [OFFERING_ID], noSession: error(e.issuersOnly.verify), role: "issuer" },
  reserveInvestment: { args: [{ offeringId: OFFERING_ID, amountReais: "100.00" }], noSession: error(e.investorsOnly.reserve), role: "investor" },
  confirmInvestment: { args: [OFFERING_ID], noSession: error(e.investorsOnly.confirmPayment), role: "investor" },
  submitKyc: { args: [], noSession: error(e.investorsOnly.kyc), role: "investor" },
  loadProfile: { args: [], noSession: SIGN_IN },
  loadMyOfferingsSummary: { args: [], noSession: { result: [] } },
  updateProfile: { args: [{}], noSession: SIGN_IN },
  saveWallet: { args: [`0x${"1".repeat(40)}`], noSession: SIGN_IN },
  unlinkWallet: { args: [], noSession: SIGN_IN },
  uploadIssuerLogo: { args: [file()], noSession: SIGN_IN },
  removeIssuerLogo: { args: [], noSession: SIGN_IN },
  uploadIssuerBanner: { args: [file()], noSession: SIGN_IN },
  removeIssuerBanner: { args: [], noSession: SIGN_IN },
  prepareSolanaLink: { args: ["FKefGFhUmgXBM1xCtSFBWpoNnp3wuPJs6Yddpsp67J2y"], noSession: SIGN_IN },
  saveSolanaWallet: { args: [{}], noSession: SIGN_IN },
  unlinkSolanaWallet: { args: [], noSession: SIGN_IN },
};
const publicActions = ["switchLocale", "resolvePostLoginDestination", "loadPublicOffering"];

const actions = Object.fromEntries(Object.values(FILES).flatMap((module) => Object.entries(module).filter(([name, v]) => typeof v === "function" && name !== "default"))) as Record<
  string,
  (...args: unknown[]) => Promise<unknown>
>;

test("every Server Action of the site is in the tables above", () => {
  const found = readdirSync("src", { recursive: true, encoding: "utf8" })
    .map((path) => join("src", path).replaceAll("\\", "/"))
    .filter((path) => /\.tsx?$/.test(path) && /^\s*["']use server["']/m.test(readFileSync(path, "utf8")));
  assert.deepEqual(found.sort(), Object.keys(FILES).sort());
  assert.deepEqual(Object.keys(actions).sort(), [...Object.keys(protectedActions), ...publicActions].sort());
});

for (const [name, { args, noSession, role }] of Object.entries(protectedActions)) {
  test(`${name}: refuses a caller with no session, before touching the database`, async () => {
    reset();
    assert.deepEqual(await outcome(() => actions[name](...args)), noSession);
    assert.equal(state.calls.length, 0);
  });

  if (!role) continue;
  test(`${name}: refuses an account that isn't an ${role}`, async () => {
    signInAs(role === "issuer" ? "investor" : "issuer");
    assert.deepEqual(await outcome(() => actions[name](...args)), noSession);
    assert.deepEqual(writes(), []);
  });
}

for (const name of ["uploadIssuerLogo", "removeIssuerLogo", "uploadIssuerBanner", "removeIssuerBanner"]) {
  test(`${name}: refuses an investor`, async () => {
    signInAs("investor");
    const { result } = await outcome(() => actions[name](...protectedActions[name].args));
    assert.equal((result as { status: string }).status, "error");
    assert.deepEqual(writes(), []);
  });
}

test("the actions that take an offering or an investment id only reach the caller's own", async (t) => {
  t.mock.method(console, "error", () => {});
  const OTHER = "44444444-4444-4444-8444-444444444444";
  for (const name of ["activateOffering", "closeOffering", "confirmPublication", "checkConsistency", "confirmPublicationSolana", "verifyConsistencySolana"]) {
    signInAs("issuer");
    state.rows.offerings = [{ id: OFFERING_ID, issuer_id: OTHER, status: "active", sync_status: "confirmada" }];
    assert.deepEqual(await outcome(() => actions[name](OFFERING_ID)), error(e.offeringNotFound), name);
    assert.deepEqual(writes(), [], name);
  }
  for (const [name, input] of [["registerAttempt", evmAttempt], ["registerAttemptSolana", solanaAttempt]] as const) {
    signInAs("issuer");
    Object.assign(state.rows.issuers[0], { wallet_address: "0xabc", solana_wallet_address: "So1" });
    state.rows.offerings = [{ id: OFFERING_ID, issuer_id: OTHER, sync_status: "nao_onchain" }];
    assert.deepEqual(await outcome(() => actions[name](input)), error(e.publication.attemptInProgress), name);
    assert.ok(writes()[0].filters.some(([column, value]) => column === "issuer_id" && value === ACCOUNT_ID), name);
  }
  signInAs("investor");
  state.rows.investments = [{ id: OFFERING_ID, investor_id: OTHER, status: "reserved" }];
  assert.deepEqual(await outcome(() => actions.confirmInvestment(OFFERING_ID)), error(e.invest.investmentNotFound));
  assert.deepEqual(writes(), []);
});

test("the public actions give a caller with no session nothing private", async () => {
  reset();
  assert.deepEqual(await outcome(() => actions.resolvePostLoginDestination()), { result: "/perfil" });
  assert.equal(state.calls.length, 0);

  const locale = new FormData();
  locale.set("locale", "xx");
  await actions.switchLocale(locale);
  assert.deepEqual(state.setCookies, []);
  locale.set("locale", "pt");
  await actions.switchLocale(locale);
  assert.deepEqual(state.setCookies.map(({ name, value }) => [name, value]), [["niara_ui_lang", "pt"], ["niara_locale", ""]]);
  assert.equal(state.calls.length, 0);

  // Reads active offerings only, through its column allowlist, without asking for a session.
  state.rows.offerings = [{ id: OFFERING_ID, status: "draft" }];
  assert.deepEqual(await outcome(() => actions.loadPublicOffering(OFFERING_ID)), { result: null });
  assert.deepEqual(state.calls[0].filters, [["id", OFFERING_ID], ["status", "active"]]);
  assert.deepEqual(writes(), []);
});
