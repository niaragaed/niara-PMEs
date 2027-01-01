import "server-only";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, multicall3Abi } from "viem";
import { sepolia } from "wagmi/chains";
import { shared } from "@/lib/shared-cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { ofertaCaptacaoAbi } from "./abis/ofertaCaptacao";
import { readableAddresses } from "./addresses";
import { loadPublishedContracts } from "./eventsStore";
import { getOrchestratorContract } from "./orchestrator";
import { sharedRead } from "./sharedReads";

// The contracts that the browser may read through /api/rpc/sepolia: the configured ones, the offerings
// published through the site with their tokens, and the payment token of each offering. Anything else
// would be somebody using the site's RPC key for something of their own.
//
// Nothing that a visitor says makes a contract known. One that was just published becomes known when
// confirmPublication() (empresa/ofertas/onchain-actions.ts) writes its address, and that only happens
// after the server found it in the orchestrator's own event and in the factories' registry. Until then
// the page only needs the transaction's receipt, which names no contract.

/** All lowercase, like every address here. */
const MULTICALL3 = sepolia.contracts.multicall3.address.toLowerCase();

const PUBLISHED_SECONDS = 60;
const DAY_SECONDS = 86_400;
const INCOMPLETE_SECONDS = 60;

/**
 * The contracts that one eth_call reads, or null if the site never sends such a call. wagmi sends its
 * reads through Multicall3, so what counts is what is inside.
 */
export function contractsReadBy({ to, data }: { to: string; data: `0x${string}` }, inside = false): string[] | null {
  if (to !== MULTICALL3) return [to];
  try {
    const call = decodeFunctionData({ abi: multicall3Abi, data });
    // An account's own balance (useBalance): it runs no other contract.
    if (call.functionName === "getEthBalance") return [];
    if (call.functionName !== "aggregate3" || inside) return null;
    const reads = call.args[0].map(({ target, callData }) => contractsReadBy({ to: target.toLowerCase(), data: callData }, true));
    return reads.some((read) => read === null) ? null : reads.flatMap((read) => read ?? []);
  } catch {
    return null;
  }
}

/** The payment token of each offering, which never changes: OfertaCaptacao.moeda(). */
async function paymentTokens(offerings: string[], pay: () => Promise<void>): Promise<string[]> {
  if (offerings.length === 0) return [];
  const callData = encodeFunctionData({ abi: ofertaCaptacaoAbi, functionName: "moeda" });
  const data = encodeFunctionData({
    abi: multicall3Abi,
    functionName: "aggregate3",
    args: [offerings.map((offering) => ({ target: offering as `0x${string}`, allowFailure: true, callData }))],
  });
  const read = async (seconds: number) => {
    const answer = await sharedRead("eth_call", [{ to: MULTICALL3, data }, "latest"], pay, seconds);
    if ("error" in answer) throw new Error(`the payment tokens couldn't be read: ${answer.error.message}`);
    return decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: answer.result as `0x${string}` }).flatMap(({ success, returnData }) =>
      success && returnData.length === 66 ? `0x${returnData.slice(26)}`.toLowerCase() : [],
    );
  };
  const tokens = await read(DAY_SECONDS);
  // A node that hasn't got the newest offering yet says nothing about it: don't believe that for a day.
  return tokens.length === offerings.length ? tokens : read(INCOMPLETE_SECONDS);
}

/** Whether the site knows all of them. `pay` runs before the rare call this needs, one a day per new offering. */
export async function areKnown(contracts: string[], pay: () => Promise<void>): Promise<boolean> {
  const { mockBrl, offerings } = readableAddresses();
  const configured = [mockBrl, getOrchestratorContract()?.address, ...offerings.flatMap(({ offering, token }) => [offering, token])].flatMap((address) => address?.toLowerCase() ?? []);
  const allIn = (known: string[]) => contracts.every((contract) => known.includes(contract));
  if (allIn(configured)) return true;

  const check = async (published: { offering: string; token: string | null }[]) => {
    const known = [...configured, ...published.flatMap(({ offering, token }) => (token ? [offering, token] : [offering]))];
    if (allIn(known)) return true;
    const all = [...new Set([...offerings, ...published].map(({ offering }) => offering.toLowerCase()))];
    return allIn([...known, ...(await paymentTokens(all, pay))]);
  };
  const admin = createAdminClient();
  const recent = await shared("sepolia-published", [], PUBLISHED_SECONDS, () => loadPublishedContracts(admin));
  if (await check(recent)) return true;
  // Published less than a minute ago? The list only grows: an address is written once and never changes.
  const now = await loadPublishedContracts(admin);
  return now.length > recent.length && check(now);
}
