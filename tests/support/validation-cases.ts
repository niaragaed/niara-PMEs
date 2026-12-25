// Every zod schema of the site, through the code that uses it: the field sets of
// registration-schemas.ts directly, the ones private to the Server Actions through the action.
// tests/validation.test.ts checks each case against `accepted` and against the verdicts recorded
// with zod 4.4.3 (tests/fixtures/zod-4.4.3-verdicts.json).
import { z } from "zod";
import { createAccount } from "@/app/cadastro/actions";
import { closeOffering, createOffering } from "@/app/empresa/ofertas/actions";
import { checkConsistency, confirmPublication, registerAttempt } from "@/app/empresa/ofertas/onchain-actions";
import { confirmPublicationSolana, registerAttemptSolana, verifyConsistencySolana } from "@/app/empresa/ofertas/solana-actions";
import { confirmInvestment, loadPublicOffering, reserveInvestment } from "@/app/investir/actions";
import { saveWallet, updateProfile } from "@/app/perfil/actions";
import { prepareSolanaLink, saveSolanaWallet } from "@/app/perfil/solana-actions";
import { en } from "@/lib/i18n/en";
import { investorFields, issuerFields } from "@/lib/registration-schemas";
import { loadConfirmedOnChainOfferingById } from "@/lib/web3/confirmedOfferings";
import { ACCOUNT_ID, OFFERING_ID, outcome, signInAs, state, writes } from "./state";

const e = en.serverErrors;

export type ValidationCase = { name: string; accepted: boolean; run: () => Promise<{ accepted: boolean; detail: unknown }> };

const MISSING = Symbol("missing");
const long = "x".repeat(100_000);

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
const moneyOk = ["0", "5000000", "5.000.000,00", "1,5", " 10,00 "];
const moneyBad = ["", "   ", "abc", "-1", "1.00", "1,234", "1,", "5 000", "1e3", 10];
const requiredText: Field = { ok: ["a", "  padded  ", long], bad: ["", "   ", 5] };
const optionalText: Field = { ok: ["", "   ", "text"], bad: [5] };

const address: Record<string, Field> = {
  phone: { ok: ["1133334444", "(11) 93333-4444"], bad: ["", "113333444", "119333344445", 11933334444] },
  cep: { ok: ["01310100"], bad: ["", "0131010", "013101000"] },
  street: requiredText,
  number: requiredText,
  complement: optionalText,
  district: requiredText,
  city: requiredText,
  state: { ok: ["sp", " RJ "], bad: ["", "S", "SPX", "S1"] },
};
const validAddress = { phone: "(11) 3333-4444", cep: "01310-100", street: "Rua A", number: "10", complement: "", district: "Centro", city: "São Paulo", state: "SP" };
const investor = { fullName: "Demo Person", taxId: "123.456.789-01", birthDate: "29/02/2000", ...validAddress };
const issuer = { legalName: "Demo Ltda", tradeName: "", taxId: "12.345.678/0001-90", annualRevenueReais: "1.000.000,00", ...validAddress };
const investorSpec: Record<string, Field> = {
  fullName: requiredText,
  taxId: { ok: ["12345678901"], bad: ["", "1234567890", "123456789012"] },
  birthDate: { ok: ["01/01/1900"], bad: ["", "31/02/2000", "29/02/2001", "01/13/2000", "2000-01-01", "1/1/2000", "31/12/1899", "01/01/9999"] },
  ...address,
};
const issuerSpec: Record<string, Field> = {
  legalName: requiredText,
  tradeName: optionalText,
  taxId: { ok: ["12345678000190"], bad: ["", "1234567800019", "123456780001900"] },
  annualRevenueReais: { ok: moneyOk, bad: moneyBad },
  ...address,
};

/** Long strings and clock values out of the recorded detail; everything else is kept as is. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (key, v: unknown) => {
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
  (role: "investor" | "issuer" | null, call: (input: unknown) => Promise<unknown>, rejections: string[]) => async (input: unknown) => {
    signInAs(role);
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

const offering = { baseCapReais: "1.000.000,00", targetMinReais: "500.000,00", additionalLotPct: "25", windowDays: "180", sharePriceReais: "10,00", category: "pmes", network: "sepolia" };
const evmWallet = "0x52908400098527886E0F7030069857D2E4169EE7";
const solanaWallet = "FKefGFhUmgXBM1xCtSFBWpoNnp3wuPJs6Yddpsp67J2y";
const deadline: Field = { ok: [1, 1_900_000_000], bad: ["1900000000", 0, -1, 1.5, NaN, Infinity, 2 ** 53] };

export const cases: ValidationCase[] = [
  ...objectCases({ name: "investorFields", valid: investor, fields: investorSpec, run: parse(z.object(investorFields(e))) }),
  ...objectCases({ name: "issuerFields", valid: issuer, fields: issuerSpec, run: parse(z.object(issuerFields(e))) }),
  ...single("createAccount role", ["investor", "issuer"], ["", "admin", "Investor", 1], action(null, (role) => createAccount(role, role === "issuer" ? issuer : investor), [e.invalidRole])),
  ...objectCases({
    name: "updateProfile (issuer)",
    valid: { ...issuer, sector: "Food", businessSummary: "Bakery", publishCnpj: true },
    fields: { sector: optionalText, businessSummary: { ...optionalText, ok: [long] }, publishCnpj: { ok: [false], bad: ["true", 1, ""] }, annualRevenueReais: { bad: ["x"] } },
    run: action("issuer", updateProfile, [e.fixFields]),
  }),
  ...objectCases({ name: "updateProfile (investor)", valid: investor, fields: { fullName: requiredText }, run: action("investor", updateProfile, [e.fixFields]) }),
  ...objectCases({
    name: "createOffering",
    valid: offering,
    fields: {
      baseCapReais: { ok: moneyOk, bad: moneyBad },
      targetMinReais: { ok: moneyOk, bad: moneyBad },
      sharePriceReais: { ok: moneyOk, bad: moneyBad },
      // z.coerce.number(): null, "" and [] become 0, which is inside 0-25.
      additionalLotPct: { ok: [0, "0", 25, " 5 ", "1e1", "0x10", "25.0", null, "", [], true], bad: [-1, 26, 0.5, "10,5", "abc", NaN, Infinity] },
      windowDays: { ok: [1, "1", 180, true], bad: [0, 181, 1.5, "", "abc", []] },
      category: { ok: ["agro", "imobiliario", "auto", "divida"], bad: ["", "PMES", "other"] },
      network: { ok: ["solana-devnet"], bad: ["", "mainnet", "solana"] },
    },
    run: action("issuer", createOffering, [e.fixFields]),
  }),
  ...objectCases({
    name: "reserveInvestment",
    valid: { offeringId: OFFERING_ID, amountReais: "100,00" },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, amountReais: { ok: moneyOk, bad: moneyBad } },
    run: action("investor", reserveInvestment, [e.fixFields]),
  }),
  ...objectCases({
    name: "registerAttempt",
    valid: { offeringId: OFFERING_ID, txHash: `0x${"aB".repeat(32)}`, deadlineUnixSeconds: 1_900_000_000 },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, txHash: { bad: ["", "ab".repeat(32), `0x${"a".repeat(63)}`, `0x${"a".repeat(65)}`, `0x${"g".repeat(64)}`] }, deadlineUnixSeconds: deadline },
    run: action("issuer", registerAttempt, [e.publication.invalidData]),
  }),
  ...objectCases({
    name: "registerAttemptSolana",
    valid: { offeringId: OFFERING_ID, signature: "5".repeat(88), deadlineUnixSeconds: 1_900_000_000, lastValidBlockHeight: 400_000_000 },
    fields: { offeringId: { ok: uuidOk, bad: uuidBad }, signature: { ok: ["5".repeat(64), "5".repeat(90)], bad: ["", "5".repeat(63), "5".repeat(91), "0".repeat(88), "l".repeat(88)] }, deadlineUnixSeconds: deadline, lastValidBlockHeight: deadline },
    run: action("issuer", registerAttemptSolana, [e.publication.invalidData]),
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
