import "server-only";
import { decodeFunctionData, multicall3Abi } from "viem";
import { shared } from "@/lib/shared-cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { readableAddresses } from "./addresses";
import { loadPublishedContracts } from "./eventsStore";
import { getOrchestratorContract } from "./orchestrator";
import { MULTICALL3, publicState, type PublicState, type Read } from "./publicState";

// The contracts that the browser may read through /api/rpc/sepolia: the configured ones, the offerings
// published through the site with their tokens, and the payment token of each offering. Anything else
// would be somebody using the site's RPC key for something of their own.
//
// Nothing that a visitor says makes a contract known. One that was just published becomes known when
// confirmPublication() (empresa/ofertas/onchain-actions.ts) writes its address, and that only happens
// after the server found it in the orchestrator's own event and in the factories' registry. Until then
// the page only needs the transaction's receipt, which names no contract.

const PUBLISHED_SECONDS = 12;

/**
 * What one eth_call reads, or null if the site never sends such a call. wagmi sends its reads through
 * Multicall3, so what counts is what is inside.
 */
export function readsIn({ to, data }: { to: string; data: string }, inside = false): Read[] | null {
  if (to !== MULTICALL3) return [{ target: to, data }];
  try {
    const call = decodeFunctionData({ abi: multicall3Abi, data: data as `0x${string}` });
    // An account's own balance (useBalance): it runs no other contract.
    if (call.functionName === "getEthBalance") return [{ target: to, data }];
    if (call.functionName !== "aggregate3" || inside) return null;
    const reads = call.args[0].map(({ target, allowFailure, callData }) => (allowFailure ? readsIn({ to: target.toLowerCase(), data: callData }, true) : null));
    return reads.some((read) => read === null) ? null : reads.flatMap((read) => read ?? []);
  } catch {
    return null;
  }
}

/** The public state of every offering, to be asked for if it is needed, or null if the site doesn't know one of the contracts. */
export async function stateIfKnown(reads: Read[]): Promise<(() => Promise<PublicState>) | null> {
  type Published = { offering: string; token: string | null }[];
  const { mockBrl, offerings } = readableAddresses();
  const lower = (address: string | null | undefined) => address?.toLowerCase() ?? null;
  const configured = offerings.map(({ offering, token }) => ({ offering: offering.toLowerCase(), token: token.toLowerCase() }));
  const unknownWith = (published: Published) => {
    const known = [MULTICALL3, lower(mockBrl), lower(getOrchestratorContract()?.address), ...[...configured, ...published].flatMap(({ offering, token }) => [offering, token])];
    return reads.map(({ target }) => target).filter((target) => !known.includes(target));
  };
  /** One state for the whole request, read only if something asks for it. */
  const stateWith = (load: () => Promise<Published>) => {
    let state: Promise<PublicState> | undefined;
    return () => (state ??= load().then((published) => publicState([...configured, ...published], lower(mockBrl))));
  };

  const admin = createAdminClient();
  const recently = () => shared("sepolia-published", [], PUBLISHED_SECONDS, () => loadPublishedContracts(admin));
  if (unknownWith([]).length === 0) return stateWith(recently);

  const check = async (published: Published) => {
    const state = stateWith(async () => published);
    const others = unknownWith(published);
    if (others.length === 0) return state;
    const { paymentTokens } = await state();
    return others.every((contract) => paymentTokens.includes(contract)) ? state : null;
  };
  const recent = await recently();
  const found = await check(recent);
  if (found) return found;
  // Published a moment ago? The list only grows: an address is written once and never changes.
  const now = await loadPublishedContracts(admin);
  return now.length > recent.length ? check(now) : null;
}
