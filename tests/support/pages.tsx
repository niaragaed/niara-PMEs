import type { Metadata } from "next";
import type { ComponentType, ReactNode } from "react";
import { prerender } from "react-dom/static";
import RootLayout, { generateMetadata as layoutMetadata } from "@/app/layout";
import type { Locale } from "@/lib/i18n/locale";
import { ACCOUNT_ID, OFFERING_ID, USER_ID, reset, state } from "./state";

type Props = { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> };
type PageModule = { default: ComponentType<Props>; generateMetadata?: (props: Props) => Promise<Metadata> };

export type Visitor = "signedOut" | "noAccount" | "investor" | "issuer" | "partner";
export type PageVisit = { page: string; visitor: Visitor; params?: Record<string, string>; search?: Record<string, string>; rows?: (rows: Rows) => void };
type Rows = Record<string, Record<string, unknown>[]>;

export const SOLANA_OFFERING_ID = "4c3d3e3f-3333-4333-8333-333333333334";
export const DRAFT_ID = "5c3d3e3f-3333-4333-8333-333333333335";
export const ACTIVE_ID = "6c3d3e3f-3333-4333-8333-333333333336";

const address = (digit: string) => `0x${digit.repeat(40)}`;
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

// What people typed is shown as they typed it, so these texts have no word of either language.
const COMPANY = { legal_name: "Zzcompany Ltda", trade_name: "Zzbrand", sector: "Zzsector", business_summary: "Zzsummary", tax_id: "11222333000181", publish_cnpj: true, category: "pmes", logo_path: null, banner_path: null };

function rowsOf(visitor: Visitor): Rows {
  const offering = (over: Record<string, unknown>) => ({
    id: OFFERING_ID, issuer_id: ACCOUNT_ID, status: "draft", rede: "sepolia", category: "pmes", sync_status: "nao_onchain",
    base_cap_cents: 400_000_000, target_min_cents: 100_000_000, hard_cap_cents: 500_000_000, share_price_cents: 100_000,
    opens_at: inDays(-1), closes_at: inDays(29), created_at: inDays(-2), onchain_confirmed_at: inDays(-1),
    tx_hash: null, contract_address: null, token_address: null, onchain_last_error: null, issuers: COMPANY, ...over,
  });
  const person = { created_at: inDays(-9), phone: "11987654321", address_zip: "01001000", wallet_address: address("7"), solana_wallet_address: null, annual_revenue_cents: 100_000_000 };
  return {
    investors: visitor === "issuer" ? [] : [{ ...person, id: ACCOUNT_ID, user_id: visitor === "investor" ? USER_ID : "other", full_name: "Zzperson", tax_id: "52998224725", birth_date: "1990-12-31", kyc_status: "pending", annual_limit_cents: 2_000_000 }],
    issuers: [{ ...person, ...COMPANY, id: ACCOUNT_ID, user_id: visitor === "issuer" ? USER_ID : "other" }],
    offerings: [
      offering({ sync_status: "confirmada", contract_address: address("a"), token_address: address("b"), tx_hash: `0x${"c".repeat(64)}` }),
      offering({ id: SOLANA_OFFERING_ID, rede: "solana-devnet", sync_status: "confirmada", contract_address: "So11111111111111111111111111111111111111112", token_address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }),
      offering({ id: DRAFT_ID }),
      offering({ id: ACTIVE_ID, status: "active" }),
      ...["closed", "funded", "failed", "settled", "cancelled"].map((status, index) => offering({ id: `7c3d3e3f-3333-4333-8333-33333333333${index}`, status })),
    ],
    investments: ["reserved", "paid"].map((status, index) => ({
      id: `8c3d3e3f-3333-4333-8333-33333333333${index}`, offering_id: ACTIVE_ID, investor_id: ACCOUNT_ID, amount_cents: 123_456, status, payment_ref: status === "paid" ? "MOCK-ESCROW-1" : null, created_at: inDays(-1),
      investors: { full_name: "Zzperson" }, offerings: { issuers: { legal_name: "Zzcompany Ltda" } },
    })),
    payment_events: [],
  };
}

/** Signs `visitor` in with the language in the cookie (none: a first visit). */
export function arrive(visitor: Visitor, language: string | null, change?: (rows: Rows) => void): void {
  reset();
  state.cookies = language === null ? [] : [{ name: "niara_ui_lang", value: language }];
  state.user = visitor === "signedOut" ? null : { id: USER_ID, email: "zz@example.com" };
  process.env.NIARA_SOCIOS_EMAILS = visitor === "partner" ? "zz@example.com" : "";
  state.rows = rowsOf(visitor);
  change?.(state.rows);
}

const text = async (stream: ReadableStream): Promise<string> => new Response(stream).text();

/** The whole HTML document: the real root layout around `children`, once everything in it has loaded. */
export async function document(children: ReactNode): Promise<string> {
  const errors: unknown[] = [];
  const { prelude } = await prerender(<RootLayout>{children}</RootLayout>, { onError: (error) => void errors.push(error) });
  const html = await text(prelude);
  if (errors.length > 0) throw errors[0];
  return html;
}

const metadataText = ({ title, description }: Metadata) => [title, description].filter((value) => typeof value === "string");

/** A page as Next.js would answer it, and its title and description. */
export async function open({ page, visitor, params = {}, search = {}, rows }: PageVisit, language: Locale | string | null) {
  const { default: Page, generateMetadata } = (await import(`../../src/app/${page}`)) as PageModule;
  arrive(visitor, language, rows);
  const props = () => ({ params: Promise.resolve(params), searchParams: Promise.resolve(search) });
  const meta = [...metadataText(await layoutMetadata()), ...(generateMetadata ? metadataText(await generateMetadata(props())) : [])];
  return { html: await document(<Page {...props()} />), meta: meta as string[] };
}

const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const SPOKEN = /\s(?:aria-label|aria-description|aria-valuetext|title|alt|placeholder)="([^"]*)"/g;

/** Every text a person can see, or that a screen reader says, one per element or attribute. */
export function visibleTexts(html: string): string[] {
  const body = html.replace(/<(script|style|template)\b[\s\S]*?<\/\1>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  return [...[...body.matchAll(SPOKEN)].map((match) => match[1]), ...body.split(/<[^>]*>/)].map((value) => decode(value).trim()).filter(Boolean);
}
