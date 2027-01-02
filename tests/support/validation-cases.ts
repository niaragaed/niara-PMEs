// Every zod schema of the site, through the code that uses it: the field sets of
// registration-schemas.ts directly, the ones private to the Server Actions through the action.
// tests/validation.test.ts checks each case against `accepted` and against the verdicts recorded
// (tests/fixtures/zod-4.4.3-verdicts.json). The clock is stopped at NOW.
import { z } from "zod";
import { createAccount } from "@/app/cadastro/actions";
import { activateOffering, closeOffering, createOffering } from "@/app/empresa/ofertas/actions";
import { checkConsistency, confirmPublication, registerAttempt } from "@/app/empresa/ofertas/onchain-actions";
import { confirmPublicationSolana, registerAttemptSolana, verifyConsistencySolana } from "@/app/empresa/ofertas/solana-actions";
import { confirmInvestment, loadPublicOffering, reserveInvestment } from "@/app/investir/actions";
import { saveWallet, updateProfile } from "@/app/perfil/actions";
import { prepareSolanaLink, saveSolanaWallet } from "@/app/perfil/solana-actions";
import { en } from "@/lib/i18n/en";
import { LANG_COOKIE, type Locale } from "@/lib/i18n/locale";
import { pt } from "@/lib/i18n/pt-br";
import { LIMITS } from "@/lib/input-limits";
import { investorFields, issuerFields } from "@/lib/registration-schemas";
import { loadConfirmedOnChainOfferingById } from "@/lib/web3/confirmedOfferings";
import { ACCOUNT_ID, OFFERING_ID, outcome, signInAs, state, writes } from "./state";

const e = en.serverErrors;

export type ValidationCase = { name: string; accepted: boolean; run: () => Promise<{ accepted: boolean; detail: unknown }> };

const MISSING = Symbol("missing");
const long = "x".repeat(100_000);

/** In unix seconds. Deadlines are checked against the current time, so the cases need a fixed one. */
export const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;

type Field = { ok?: unknown[]; bad?: unknown[] };
type ObjectSpec = {
  name: string;
  valid: Record<string, unknown>;
  /** Extra values per field; null, a missing key and a wrong type are added to every field. */
  fields: Record<string, Field>;
  run: (input: unknown) => ReturnType<ValidationCase["run"]>;
};

const show = (value: unknown) => {
  if (value === MISSING) return "missing";
  const text = typeof value === "number" ? String(value) : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 20)}... (${text.length} chars)` : text;
};

function objectCases({ name, valid, fields, run }: ObjectSpec): ValidationCase[] {
  const cases: ValidationCase[] = [
    { name: `${name}: valid`, accepted: true, run: () => run(valid) },
    { name: `${name}: valid with an unknown key`, accepted: true, run: () => run({ ...valid, unknownKey: "x" }) },
    ...[undefined, null, "text", 1, []].map((input) => ({ name: `${name}: input ${show(input)}`, accepted: false, run: () => run(input) })),
    { name: `${name}: input {}`, accepted: false, run: () => run({}) },
  ];
  for (const [field, { ok = [], bad = [] }] of Object.entries(fields)) {
    const add = (value: unknown, accepted: boolean) => {
      const input: Record<string, unknown> = { ...valid, [field]: value };
      if (value === MISSING) delete input[field];
      cases.push({ name: `${name}: ${field} = ${show(value)}`, accepted, run: () => run(input) });
    };
    for (const value of [MISSING, null, { a: 1 }]) if (!ok.includes(value)) add(value, false);
    for (const value of ok) add(value, true);
    for (const value of bad) add(value, false);
  }
  return cases;
}

const uuidOk = [OFFERING_ID, OFFERING_ID.toUpperCase(), "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"];
const uuidBad = ["", "abc", 7, ` ${OFFERING_ID}`, OFFERING_ID.replaceAll("-", ""), `${OFFERING_ID}0`, "33333333-3333-9333-8333-333333333333", "33333333-3333-4333-1333-333333333333", `${OFFERING_ID}\n`];
// Amounts and dates are typed in the format of the language, and the other one's is refused.
const moneyOk = ["0", "5000000", "5,000,000.00", "1.5", " 10.00 ", "9,999,999,999.99", "9".repeat(LIMITS.money)];
const moneyBad = ["", "   ", "abc", "-1", "1,00", "1.234", "1.", "5 000", "1e3", 10, "10,000,000,000.00", "9".repeat(LIMITS.money + 1)];
const moneyOkPt = ["0", "5000000", "5.000.000,00", "1,5", " 10,00 ", "9.999.999.999,99", "9".repeat(LIMITS.money)];
const moneyBadPt = ["", "   ", "abc", "-1", "1.00", "1,234", "1,", "5 000", "1e3", 10, "10.000.000.000,00", "9".repeat(LIMITS.money + 1)];
// "é" is one character but two bytes, and " " at the ends is trimmed before counting.
const requiredText = (max: number): Field => ({ ok: ["a", "  padded  ", "é".repeat(max), ` ${"x".repeat(max)} `], bad: ["", "   ", 5, "x".repeat(max + 1), long] });
const optionalText = (max: number): Field => ({ ok: ["", "   ", "text", "é".repeat(max)], bad: [5, "x".repeat(max + 1), long] });
/** A formatted value padded with spaces to a given length: its digits alone would still be valid. */
const padded = (value: string, length: number) => value.padStart(length);

const address: Record<string, Field> = {
  phone: { ok: ["1133334444", "(11) 93333-4444", padded("1133334444", LIMITS.phone)], bad: [padded("1133334444", LIMITS.phone + 1), "", "113333444", "119333344445", 11933334444] },
  cep: { ok: ["01310100", padded("01310100", LIMITS.cep)], bad: [padded("01310100", LIMITS.cep + 1), "", "0131010", "013101000"] },
  street: requiredText(LIMITS.street),
  number: requiredText(LIMITS.number),
  complement: optionalText(LIMITS.complement),
  district: requiredText(LIMITS.district),
  city: requiredText(LIMITS.city),
  state: { ok: ["sp", " RJ "], bad: ["", "S", "SPX", "S1"] },
};
const validAddress = { phone: "(11) 3333-4444", cep: "01310-100", street: "Rua A", number: "10", complement: "", district: "Centro", city: "São Paulo", state: "SP" };
const investor = { fullName: "Demo Person", taxId: "123.456.789-01", birthDate: "2000-02-29", ...validAddress };
const issuer = { legalName: "Demo Ltda", tradeName: "", taxId: "12.345.678/0001-90", annualRevenueReais: "1,000,000.00", ...validAddress };
const investorSpec: Record<string, Field> = {
  fullName: requiredText(LIMITS.fullName),
  taxId: { ok: ["12345678901", padded("12345678901", LIMITS.taxId)], bad: [padded("12345678901", LIMITS.taxId + 1), "", "1234567890", "123456789012"] },
  birthDate: { ok: ["1900-01-01"], bad: ["", "2000-02-31", "2001-02-29", "2000-13-01", "01/01/2000", "2000-1-1", "1899-12-31", "9999-01-01"] },
  ...address,
};
const issuerSpec: Record<string, Field> = {
  legalName: requiredText(LIMITS.legalName),
  tradeName: optionalText(LIMITS.tradeName),
  taxId: { ok: ["12345678000190", padded("12345678000190", LIMITS.taxId)], bad: [padded("12345678000190", LIMITS.taxId + 1), "", "1234567800019", "123456780001900"] },
  annualRevenueReais: { ok: moneyOk, bad: moneyBad },
  ...address,
};

/** Long strings and clock values out of the recorded detail; everything else is kept as is. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (key, v: unknown) => {
      if (typeof v === "bigint") return String(v);
      if (key === "opens_at" || key === "closes_at") return "<date>";
      if (typeof v === "string" && v.length > 1000) return `<${v.length} chars>`;
      if (typeof v === "string") return v.replace(/Issued at: \S+/, "Issued at: <date>");
      return v;
    }),
  );
}

/** Runs a schema directly. */
const parse = (schema: z.ZodType) => async (input: unknown) => {
  const parsed = schema.safeParse(input);
  const detail = parsed.success ? parsed.data : parsed.error.issues.map(({ path, code, message }) => ({ path, code, message }));
  return { accepted: parsed.success, detail: normalize(detail) };
};

/** Runs an action as a signed-in account; `rejections` are the messages it answers when its schema refuses the input. */
const action =
  (role: "investor" | "issuer" | null, call: (input: unknown) => Promise<unknown>, rejections: string[], locale: Locale = "en") => async (input: unknown) => {
    signInAs(role);
    state.cookies.push({ name: LANG_COOKIE, value: locale });
    state.rows.issuers?.forEach((row) => Object.assign(row, { wallet_address: "0xabc", solana_wallet_address: "So1" }));
    state.rows.offerings = [{ id: OFFERING_ID, issuer_id: ACCOUNT_ID, sync_status: "nao_onchain", rede: "none" }];
    const done = await outcome(() => call(input));
    const message = (done.result as { message?: string } | undefined)?.message;
    const accepted = !(message !== undefined && rejections.includes(message));
    return { accepted, detail: normalize({ ...done, writes: writes().map(({ table, op, values }) => ({ table, op, values })) }) };
  };

/** Loaders answer null both ways: the input was accepted when the database was asked. */
const loader = (call: (input: never) => Promise<unknown>) => async (input: unknown) => {
  signInAs(null);
  const result = await call(input as never);
  return { accepted: state.calls.length > 0, detail: normalize(result) };
};

const single = (name: string, ok: unknown[], bad: unknown[], run: (input: unknown) => ReturnType<ValidationCase["run"]>): ValidationCase[] =>
  [...ok.map((v) => [v, true] as const), ...[undefined, null, {}, ...bad].map((v) => [v, false] as const)].map(([input, accepted]) => ({
    name: `${name}: ${show(input)}`,
    accepted,
    run: () => run(input),
  }));

const offering = { baseCapReais: "1,000,000.00", targetMinReais: "500,000.00", additionalLotPct: "25", windowDays: "180", sharePriceReais: "10.00", category: "pmes", network: "sepolia" };
const evmWallet = "0x52908400098527886E0F7030069857D2E4169EE7";
const solanaWallet = "FKefGFhUmgXBM1xCtSFBWpoNnp3wuPJs6Yddpsp67J2y";
const blockHeight: Field = { ok: [1, 1_900_000_000], bad: ["1900000000", 0, -1, 1.5, NaN, Infinity, 2 ** 53] };
const deadline: Field = {
  ok: [NOW + 1, NOW + 180 * DAY],
  bad: ["1900000000", 0, -1, 1.5, NaN, Infinity, 2 ** 53, 1, NOW, NOW + 180 * DAY + 1, NOW + 0.5, 1_900_000_000, 9_000_000_000_000, 2 ** 53 - 1],
};

export const cases: ValidationCase[] = [
  ...objectCases({ name: "investorFields", valid: investor, fields: investorSpec, run: parse(z.object(investorFields(e, "en"))) }),
  ...objectCases({ name: "issuerFields", valid: issuer, fields: issuerSpec, run: parse(z.object(issuerFields(e, "en"))) }),
  ...objectCases({
    name: "investorFields (pt)",
    valid: { ...investor, birthDate: "29/02/2000" },
    fields: { birthDate: { ok: ["01/01/1900"], bad: ["", "31/02/2000", "29/02/2001", "01/13/2000", "2000-01-01", "1/1/2000", "31/12/1899", "01/01/9999"] } },
    run: parse(z.object(investorFields(pt.serverErrors, "pt"))),
  }),
  ...objectCases({
    name: "issuerFields (pt)",
    valid: { ...issuer, annualRevenueReais: "1.000.000,00" },
    fields: { annualRevenueReais: { ok: moneyOkPt, bad: moneyBadPt } },
    run: parse(z.object(issuerFields(pt.serverErrors, "pt"))),
  }),
  ...single("createAccount role", ["investor", "issuer"], ["", "admin", "Investor", 1], action(null, (role) => createAccount(role, role === "issuer" ? issuer : investor), [e.invalidRole])),
  ...objectCases({
    name: "updateProfile (issuer)",
    valid: { ...issuer, sector: "Food", businessSummary: "Bakery", publishCnpj: true },
    fields: { sector: optionalText(LIMITS.sector), businessSummary: optionalText(LIMITS.businessSummary), publishCnpj: { ok: [false], bad: ["true", 1, ""] }, annualRevenueReais: { bad: ["x"] } },
    run: action("issuer", updateProfile, [e.fixFields]),
  }),
  ...objectCases({ name: "updateProfile (investor)", valid: investor, fields: { fullName: requiredText(LIMITS.fullName) }, run: action("investor", updateProfile, [e.fixFields]) }),
  ...objectCases({
    name: "createOffering",
    valid: offering,
    fields: {
      baseCapReais: { ok: moneyOk, bad: moneyBad },
      targetMinReais: { ok: moneyOk, bad: moneyBad },
      sharePriceReais: { ok: moneyOk, bad: moneyBad },
      // null, "", [] and true are not numbers: Number() would turn them into 0 and 1.
      additionalLotPct: { ok: [0, "0", 25, " 5 ", "1e1", "0x10", "25.0", " 25 ", "25".padStart(LIMITS.wholeNumber, "0")], bad: ["", "   ", [], true, "25".padStart(LIMITS.wholeNumber + 1, "0"), -1, 26, 0.5, "10,5", "abc", NaN, Infinity] },
      windowDays: { ok: [1, "1", 180, "180"], bad: [true, "   ", "181", 0, 181, 1.5, "", "abc", []] },
      category: { ok: ["agro", "imobiliario", "auto", "divida"], bad: ["", "PMES", "other"] },
      network: { ok: ["solana-devnet"], bad: ["", "mainnet", "solana"] },
    },
    run: action("issuer", createOffering, [e.fixFields]),
  }),
  ...objectCases({
    name: "createOffering (pt)",
    valid: { ...offering, baseCapReais: "1.000.000,00", targetMinReais: "500.000,00", sharePriceReais: "10,00" },
    fields: { baseCapReais: { ok: moneyOkPt, bad: moneyBadPt }, targetMinReais: { ok: moneyOkPt, bad: moneyBadPt }, sharePriceReais: { ok: moneyOkPt, bad: moneyBadPt } },
    run: action("issuer", createOffering, [pt.serverErrors.fixFields], "pt"),
  }),
  ...objectCases({
    name: "reserveInvestment",
    valid: { offeringId: OFFERING_ID, amountReais: "100.00" },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, amountReais: { ok: moneyOk, bad: moneyBad } },
    run: action("investor", reserveInvestment, [e.fixFields]),
  }),
  ...objectCases({
    name: "registerAttempt",
    valid: { offeringId: OFFERING_ID, txHash: `0x${"aB".repeat(32)}`, deadlineUnixSeconds: NOW + 30 * DAY },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, txHash: { bad: ["", "ab".repeat(32), `0x${"a".repeat(63)}`, `0x${"a".repeat(65)}`, `0x${"g".repeat(64)}`] }, deadlineUnixSeconds: deadline },
    run: action("issuer", registerAttempt, [e.publication.invalidData, e.publication.invalidDeadline]),
  }),
  ...objectCases({
    name: "registerAttemptSolana",
    valid: { offeringId: OFFERING_ID, signature: "5".repeat(88), deadlineUnixSeconds: NOW + 30 * DAY, lastValidBlockHeight: 400_000_000 },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, signature: { ok: ["5".repeat(64), "5".repeat(90)], bad: ["", "5".repeat(63), "5".repeat(91), "0".repeat(88), "l".repeat(88)] }, deadlineUnixSeconds: deadline, lastValidBlockHeight: blockHeight },
    run: action("issuer", registerAttemptSolana, [e.publication.invalidData, e.publication.invalidDeadline]),
  }),
  ...objectCases({
    name: "saveSolanaWallet",
    valid: { address: solanaWallet, message: "text", signature: "5".repeat(88) },
    fields: { address: { ok: [` ${solanaWallet} `], bad: ["", "0".repeat(40), "1".repeat(31), "1".repeat(45)] }, message: { ok: ["", "x".repeat(400)], bad: ["x".repeat(401), long] }, signature: { ok: ["5".repeat(64), "5".repeat(90)], bad: ["", "5".repeat(63), "5".repeat(91), "0".repeat(88)] } },
    run: action("investor", saveSolanaWallet, [e.solanaLink.invalidData]),
  }),
  ...single("prepareSolanaLink", [solanaWallet, ` ${solanaWallet} `], ["", "0".repeat(40), "1".repeat(31), "1".repeat(45), 1], action("investor", prepareSolanaLink, [e.solanaLink.invalidAddress])),
  ...single("saveWallet", [evmWallet, ` ${evmWallet} `], ["", evmWallet.slice(2), evmWallet.slice(0, -1), `${evmWallet}0`, `0x${"g".repeat(40)}`, 1], action("investor", saveWallet, [e.wallet.invalidAddress])),
  ...single("confirmInvestment", uuidOk, uuidBad, action("investor", confirmInvestment, [e.invest.invalidInvestment])),
  ...(
    [
      ["activateOffering", activateOffering],
      ["closeOffering", closeOffering],
      ["confirmPublication", confirmPublication],
      ["checkConsistency", checkConsistency],
      ["confirmPublicationSolana", confirmPublicationSolana],
      ["verifyConsistencySolana", verifyConsistencySolana],
    ] as [string, (input: unknown) => Promise<unknown>][]
  ).flatMap(([name, call]) => single(name, uuidOk, uuidBad, action("issuer", call, [e.invalidOffering]))),
  ...single("loadPublicOffering", uuidOk, uuidBad, loader(loadPublicOffering)),
  ...single("loadConfirmedOnChainOfferingById", uuidOk, uuidBad, loader(loadConfirmedOnChainOfferingById)),
];
