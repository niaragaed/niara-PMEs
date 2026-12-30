import "server-only";

// A single timeline of "all the activity on the site" for the internal /socios dashboard — it
// combines real on-chain events (Sepolia: src/lib/web3/events.ts; Solana Devnet:
// src/lib/solana/events.ts) with the off-chain activity in Supabase:
// investor sign-up, issuer sign-up, offering created, investment (investments, in any status —
// reserved/paid/settled/refunded/cancelled) and each event of the payment trail (payment_events:
// payment confirmed, tokens issued). Explicit request from the user: a single table, not split
// into sections — each row carries its own origin (real on-chain / demo off-chain) for anyone who
// wants to know where it came from, but there is only one list, sorted by date.
//
// Same GOLDEN RULE already used in investments.ts/mockTransacoes.ts: an explicit allowlist of
// columns, never select('*') — even though it's an internal dashboard, there's no reason to pull
// CPF/documents that don't show up on screen.
import { createAdminClient } from "@/lib/supabase/admin";
import { formatUnits } from "viem";
import { formatBRL } from "@/lib/format";
import { type ActivityEvent, type OnChainSummary, readContractFacts, readOnChainActivity, summarize, type SyncStatus } from "@/lib/web3/events";
import { safeErrorText } from "@/lib/web3/serverRpc";
import { loadConfirmedOnChainOfferings } from "@/lib/web3/confirmedOfferings";
import { linkExplorerSolanaTx, SOLANA_MBRL_DECIMALS, solanaExplorerAccountLink } from "@/lib/solana/config";
import { readSolanaEvents, type SolanaEvent, type SolanaSummary } from "@/lib/solana/events";
import { getDictionary } from "@/lib/i18n/server";
import type { Dictionary } from "@/lib/i18n/dictionaries";

export type TransactionOrigin = "onchain" | "offchain";
/** Network of an on-chain row (null on off-chain rows); decides the badge in the Origin column. */
export type TransactionNetwork = "sepolia" | "solana-devnet" | null;

export type Transaction = {
  id: string;
  timestamp: number; // epoch seconds, to sort and format the same way on both sides
  origin: TransactionOrigin;
  network: TransactionNetwork;
  type: string; // already translated, ready to display
  actor: string | null; // name (off-chain) or truncated address (on-chain)
  value: string | null; // already formatted (BRL or token), ready to display
  link: string | null; // external link (Sepolia Etherscan / Solana Explorer), when there is one
  final?: false; // set on a Sepolia event whose block isn't finalized yet
};

export type TransactionsSummary = {
  onChain: OnChainSummary | null;
  /** True when `onChain` is null because of a failure, not because nothing is configured. */
  onChainFailed: boolean;
  /** How far the saved Sepolia events go; null if they couldn't be read. */
  onChainSync: SyncStatus | null;
  /** null = Solana Devnet couldn't be read right now (RPC down); the rest of the dashboard carries on. */
  solana: SolanaSummary | null;
  totalMockInvestmentsCents: number; // status paid/settled, same rule as the old computeResumoMock
  uniqueMockInvestors: number;
};

function epoch(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

function centsToBRL(cents: number): string {
  return formatBRL(cents / 100);
}

function onChainEventToTransaction(event: ActivityEvent, summary: OnChainSummary | null, dict: Dictionary): Transaction {
  const t = dict.partners.realTable;
  const decimals = summary?.mockBrlDecimals ?? 18;
  const symbol = summary?.mockBrlSymbol ?? "mBRL";

  const value =
    event.amountWei !== null
      ? `${Number(formatUnits(event.amountWei, decimals)).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} ${symbol}`
      : event.shares !== null
        ? dict.partners.activity.shares(formatUnits(event.shares, 18))
        : null;

  return {
    id: `onchain-${event.txHash}-${event.logIndex}`,
    timestamp: event.timestamp,
    origin: "onchain",
    network: "sepolia",
    type: t.types[event.type],
    actor: event.investor ? `${event.investor.slice(0, 6)}…${event.investor.slice(-4)}` : null,
    value,
    link: `https://sepolia.etherscan.io/tx/${event.txHash}`,
    ...(event.final ? {} : { final: false as const }),
  };
}

function shortAddress(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function formatSolanaMbrl(units: bigint): string {
  return `${Number(formatUnits(units, SOLANA_MBRL_DECIMALS)).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} mBRL`;
}

/**
 * niara-pmes-solana program event → timeline row. Actor: the offering's company (name recorded
 * on-chain) and, when the event has a wallet, its short address.
 */
function solanaEventToTransaction(event: SolanaEvent, companies: Map<string, string>, dict: Dictionary): Transaction {
  const t = dict.partners.solana.types;
  const company = event.offering ? (companies.get(event.offering) ?? shortAddress(event.offering)) : null;
  const actor = [company, event.wallet ? shortAddress(event.wallet) : null].filter(Boolean).join(" — ") || null;

  let type: string = t[event.type];
  if (event.type === "OfertaEncerrada") type = event.flag ? t.closedSuccess : t.closedFailure;
  if (event.type === "OfertaPausadaAlterada") type = event.flag ? t.paused : t.resumed;
  if (event.type === "EmissorDefinido") type = event.flag ? t.issuerAuthorized : t.issuerDeauthorized;
  if (event.type === "QualificacaoAlterada") type = event.flag ? t.qualified : t.unqualified;

  let value: string | null = null;
  if (event.type === "RecursosLiberados" && event.amount !== null) {
    value = dict.partners.solana.released(formatSolanaMbrl(event.amount), formatSolanaMbrl(event.fee ?? BigInt(0)));
  } else if (event.type === "OfertaCriada" && event.amount !== null) {
    value = dict.partners.solana.maxTarget(formatSolanaMbrl(event.amount));
  } else if (event.amount !== null) {
    value = formatSolanaMbrl(event.amount);
  } else if (event.shares !== null) {
    value = dict.partners.activity.shares(event.shares.toLocaleString("pt-BR"));
  }

  return {
    id: `solana-${event.signature}-${event.index}`,
    timestamp: event.timestamp ?? 0,
    origin: "onchain",
    network: "solana-devnet",
    type,
    actor,
    value,
    link: linkExplorerSolanaTx(event.signature),
  };
}

type SingleNameOrList<T> = T | T[] | null;

function first<T>(value: SingleNameOrList<T>): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

type InvestorRow = { id: string; full_name: string; created_at: string };
type IssuerRow = { id: string; legal_name: string; created_at: string };
type OfferingRow = {
  id: string;
  created_at: string;
  issuers: SingleNameOrList<{ legal_name: string }>;
};
type InvestmentRow = {
  id: string;
  amount_cents: number;
  status: "reserved" | "paid" | "settled" | "refunded" | "cancelled";
  created_at: string;
  investors: SingleNameOrList<{ full_name: string }>;
  offerings: SingleNameOrList<{ issuers: SingleNameOrList<{ legal_name: string }> }>;
};
type PaymentEventRow = {
  id: string;
  event_type: string;
  created_at: string;
  investments: SingleNameOrList<{
    amount_cents: number;
    investors: SingleNameOrList<{ full_name: string }>;
    offerings: SingleNameOrList<{ issuers: SingleNameOrList<{ legal_name: string }> }>;
  }>;
};

async function listInvestorRegistrations(dict: Dictionary): Promise<Transaction[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("investors")
    .select("id, full_name, created_at")
    .order("created_at", { ascending: false })
    .returns<InvestorRow[]>();

  return (data ?? []).map((row) => ({
    id: `investor-signup-${row.id}`,
    timestamp: epoch(row.created_at),
    origin: "offchain" as const,
    network: null,
    type: dict.partners.activity.investorSignup,
    actor: row.full_name,
    value: null,
    link: null,
  }));
}

async function listIssuerRegistrations(dict: Dictionary): Promise<Transaction[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("issuers")
    .select("id, legal_name, created_at")
    .order("created_at", { ascending: false })
    .returns<IssuerRow[]>();

  return (data ?? []).map((row) => ({
    id: `issuer-signup-${row.id}`,
    timestamp: epoch(row.created_at),
    origin: "offchain" as const,
    network: null,
    type: dict.partners.activity.issuerSignup,
    actor: row.legal_name,
    value: null,
    link: null,
  }));
}

async function listCreatedOfferings(dict: Dictionary): Promise<Transaction[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("offerings")
    .select("id, created_at, issuers(legal_name)")
    .order("created_at", { ascending: false })
    .returns<OfferingRow[]>();

  return (data ?? []).map((row) => ({
    id: `offering-created-${row.id}`,
    timestamp: epoch(row.created_at),
    origin: "offchain" as const,
    network: null,
    type: dict.partners.activity.offeringCreated,
    actor: first(row.issuers)?.legal_name ?? "—",
    value: null,
    link: null,
  }));
}

// Explicit time zone: the server (Vercel) runs in UTC.
const deadlineFormatter = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: "America/Sao_Paulo" });

// cents -> mBRL (a number, without a real currency symbol) — the same conversion as
// checkConsistency() (UNIT_ON_CHAIN, src/lib/web3/gates.ts: "1 MockBRL unit = 1 real
// equivalent"), but labeled mBRL here, never R$: the same principle already applied in
// SelfServiceSmesCard.tsx — this is MockBRL with no backing, and the other rows of this SAME
// table (real on-chain investments/events, see onChainEventToTransaction above) already use mBRL
// for the "Amount" of on-chain events, so using R$ here would clash within the column itself.
function formatMbrl(cents: number): string {
  return `${(cents / 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} mBRL`;
}

/**
 * Self-service offerings (published by the issuer itself via OfertaOrquestrador, see CLAUDE.md
 * "/empresa/ofertas screen" → Phase 3) already confirmed on-chain — they show up in the timeline
 * as soon as `sync_status` reaches 'confirmada', reusing loadConfirmedOnChainOfferings() (the same
 * read already used by /investir/onchain and by the /negociar/token-pmes showcase). Display
 * only — no action here; `origin: "onchain"` because the referent (the offering/contract) is real
 * on Sepolia, even though the read itself comes from Supabase (a mirror already checked against
 * the chain at publication time and on each reconciliation, not a made-up value).
 */
async function listConfirmedSelfServiceOfferings(dict: Dictionary): Promise<Transaction[]> {
  const offerings = await loadConfirmedOnChainOfferings();
  const t = dict.partners.activity;

  return offerings.map((offering) => ({
    id: `self-service-offering-${offering.id}`,
    timestamp: offering.onchainConfirmedAt ? epoch(offering.onchainConfirmedAt) : 0,
    origin: "onchain" as const,
    network: offering.rede,
    type: t.selfServiceConfirmed,
    actor: offering.issuerTradeName ?? offering.issuerLegalName,
    value: t.selfServiceTerms(
      `${formatMbrl(offering.targetMinCents)}–${formatMbrl(offering.hardCapCents)}`,
      offering.sharePriceCents === null ? "—" : formatMbrl(offering.sharePriceCents),
      deadlineFormatter.format(new Date(offering.closesAt)),
    ),
    link:
      offering.rede === "sepolia"
        ? `https://sepolia.etherscan.io/address/${offering.contractAddress}`
        : solanaExplorerAccountLink(offering.contractAddress),
  }));
}

async function listInvestments(): Promise<InvestmentRow[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("investments")
    .select("id, amount_cents, status, created_at, investors(full_name), offerings(issuers(legal_name))")
    .order("created_at", { ascending: false })
    .returns<InvestmentRow[]>();
  return data ?? [];
}

function investmentToTransaction(row: InvestmentRow, dict: Dictionary): Transaction {
  const investor = first(row.investors)?.full_name ?? "—";
  const issuer = first(first(row.offerings)?.issuers ?? null)?.legal_name ?? "—";

  return {
    id: `investment-${row.id}`,
    timestamp: epoch(row.created_at),
    origin: "offchain",
    network: null,
    type: dict.partners.activity.investment(dict.partners.mockTable.status[row.status]),
    actor: `${investor} — ${issuer}`,
    value: centsToBRL(row.amount_cents),
    link: null,
  };
}

async function listPaymentEvents(dict: Dictionary): Promise<Transaction[]> {
  const paymentEventTypes: Record<string, string> = dict.partners.activity.paymentEvents;
  const admin = createAdminClient();
  const { data } = await admin
    .from("payment_events")
    .select("id, event_type, created_at, investments(amount_cents, investors(full_name), offerings(issuers(legal_name)))")
    .order("created_at", { ascending: false })
    .returns<PaymentEventRow[]>();

  return (data ?? []).map((row) => {
    const investment = first(row.investments);
    const investor = investment ? first(investment.investors) : null;
    const offering = investment ? first(investment.offerings) : null;
    const issuer = offering ? first(offering.issuers) : null;
    const actor = [investor?.full_name, issuer?.legal_name].filter(Boolean).join(" — ") || null;

    return {
      id: `payment-event-${row.id}`,
      timestamp: epoch(row.created_at),
      origin: "offchain" as const,
      network: null,
      type: paymentEventTypes[row.event_type] ?? row.event_type,
      actor,
      value: investment ? centsToBRL(investment.amount_cents) : null,
      link: null,
    };
  });
}

function computeMockSummary(investments: InvestmentRow[]): { totalCents: number; uniqueInvestors: number } {
  const counted = investments.filter((a) => a.status === "paid" || a.status === "settled");
  return {
    totalCents: counted.reduce((total, a) => total + a.amount_cents, 0),
    uniqueInvestors: new Set(counted.map((a) => first(a.investors)?.full_name)).size,
  };
}

/**
 * A single timeline with ALL the activity on the site — on-chain (real Sepolia and Solana Devnet) and off-chain
 * (Supabase: sign-ups, offerings created, investments in any status, payment trail) — most recent
 * first, plus an aggregate summary (the same numbers the KPIs already showed before, now computed
 * together so the read isn't duplicated). Each source is fetched in parallel; an isolated failure
 * (e.g. the on-chain RPC is down) doesn't take down the others — the function never throws, it
 * only logs and carries on without that source.
 */
export async function getTransactionsAndSummary(): Promise<{ transactions: Transaction[]; summary: TransactionsSummary }> {
  const dict = await getDictionary();
  const [onChainResult, solanaResult, investmentsResult, ...offchainResults] = await Promise.allSettled([
    (async () => {
      const [activity, facts] = await Promise.allSettled([readOnChainActivity(), readContractFacts()]);
      if (activity.status === "rejected") throw activity.reason;
      // Without the contract facts there are no totals, but the events are still worth showing.
      return { ...activity.value, facts };
    })(),
    readSolanaEvents(),
    listInvestments(),
    listInvestorRegistrations(dict),
    listIssuerRegistrations(dict),
    listCreatedOfferings(dict),
    listPaymentEvents(dict),
    listConfirmedSelfServiceOfferings(dict),
  ]);

  const transactions: Transaction[] = [];
  let onChainSummary: OnChainSummary | null = null;
  let onChainFailed = true;
  let onChainSync: SyncStatus | null = null;

  if (onChainResult.status === "fulfilled") {
    const { events, status, facts } = onChainResult.value;
    onChainSync = status;
    if (facts.status === "fulfilled") {
      onChainSummary = facts.value && summarize(events, facts.value);
      onChainFailed = false;
    } else {
      console.error("[socios] failed to read the on-chain totals:", safeErrorText(facts.reason));
    }
    transactions.push(...events.map((event) => onChainEventToTransaction(event, onChainSummary, dict)));
  } else {
    console.error("[socios] failed to read on-chain events (the other sources carry on normally):", safeErrorText(onChainResult.reason));
  }

  let solanaSummary: SolanaSummary | null = null;
  if (solanaResult.status === "fulfilled") {
    const { events, companies, summary } = solanaResult.value;
    solanaSummary = summary;
    transactions.push(...events.map((event) => solanaEventToTransaction(event, companies, dict)));
  } else {
    console.error("[socios] failed to read Solana Devnet (the other sources carry on normally):", safeErrorText(solanaResult.reason));
  }

  let investments: InvestmentRow[] = [];
  if (investmentsResult.status === "fulfilled") {
    investments = investmentsResult.value;
    transactions.push(...investments.map((row) => investmentToTransaction(row, dict)));
  } else {
    console.error("[socios] failed to read investments (the other sources carry on normally):", safeErrorText(investmentsResult.reason));
  }

  for (const result of offchainResults) {
    if (result.status === "fulfilled") {
      transactions.push(...result.value);
    } else {
      console.error("[socios] failed to read an off-chain source (the others carry on normally):", safeErrorText(result.reason));
    }
  }

  transactions.sort((a, b) => b.timestamp - a.timestamp);

  const mockSummary = computeMockSummary(investments);

  return {
    transactions,
    summary: {
      onChain: onChainSummary,
      onChainFailed,
      onChainSync,
      solana: solanaSummary,
      totalMockInvestmentsCents: mockSummary.totalCents,
      uniqueMockInvestors: mockSummary.uniqueInvestors,
    },
  };
}
