import "server-only";
import { type Abi, decodeFunctionResult, encodeFunctionData, multicall3Abi, parseAbi } from "viem";
import { sepolia } from "wagmi/chains";
import { mockBrlAbi } from "./abis/mockBrl";
import { ofertaCaptacaoAbi } from "./abis/ofertaCaptacao";
import { participacaoTokenAbi } from "./abis/participacaoToken";
import { OFFERING_READS, TOKEN_READS } from "./publicReads";
import { PUBLIC_READS } from "./rpcBudget";
import { publicRead, type RpcAnswer } from "./sharedReads";

// The public state of every offering of the site, read in one call for all visitors. A visitor's read is
// answered from here one function at a time, so the order, the grouping or a part of what a page asks for
// never makes another call to the RPC. Only the site's own list of contracts decides what is read.

/** All lowercase, like every address here. */
export const MULTICALL3 = sepolia.contracts.multicall3.address.toLowerCase();

const DAY_SECONDS = 86_400;
const blockNumberAbi = parseAbi(["function getBlockNumber() view returns (uint256)"]);

type Hex = `0x${string}`;
export type Read = { target: string; data: string };
type Result = { success: boolean; returnData: Hex };
export type PublicState = {
  /** The Sepolia block that everything in `results` is from. */
  block: number;
  /** The payment token of each offering, from OfertaCaptacao.moeda(). Never a constant: see contracts.ts. */
  paymentTokens: string[];
  /** The result of one read, or undefined if it isn't one that is the same for everybody. */
  find(read: Read): Promise<Result | undefined>;
};

const encode = (abi: unknown, names: readonly string[]) => names.map((functionName) => encodeFunctionData({ abi: abi as Abi, functionName }).toLowerCase());
const BLOCK_NUMBER = encode(blockNumberAbi, ["getBlockNumber"]);
const OF_OFFERING = encode(ofertaCaptacaoAbi, OFFERING_READS);
const OF_TOKEN = encode(participacaoTokenAbi, TOKEN_READS);
const OF_PAYMENT_TOKEN = encode(mockBrlAbi, TOKEN_READS);
const [MOEDA] = encode(ofertaCaptacaoAbi, ["moeda"]);

const key = ({ target, data }: Read) => `${target} ${data}`;
const readsOf = (contract: string, functions: string[]): Read[] => functions.map((data) => ({ target: contract, data }));

const last = new Map<string, { from: string; value: unknown }>();
/** `make()`, but only when `from` is another one than last time: thousands of requests a minute use the same state. */
function unlessSame<T>(what: string, from: string, make: () => T): T {
  const kept = last.get(what);
  if (kept?.from === from) return kept.value as T;
  const value = make();
  last.set(what, { from, value });
  return value;
}

/** Results in the order of `reads`, or throws: the page must not take an RPC failure for an answer. */
async function readAll(name: "offerings" | "payment_tokens", reads: Read[], seconds: number = PUBLIC_READS[name].seconds): Promise<Result[]> {
  if (reads.length === 0) return [];
  const data = unlessSame(`${name} call`, reads.map(key).join(), () => {
    const args = [reads.map(({ target, data }) => ({ target: target as Hex, allowFailure: true, callData: data as Hex }))] as const;
    return encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args });
  });
  const answer: RpcAnswer = await publicRead(name, [{ to: MULTICALL3, data }, "latest"], seconds);
  if ("error" in answer) throw new Error(`"${name}" couldn't be read: ${answer.error.message}`);
  const result = answer.result as Hex;
  return unlessSame(`${name} answer`, result, () =>
    decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: result }).map(({ success, returnData }) => ({ success, returnData })),
  );
}

/** Everything public of these offerings and of their payment tokens. `mockBrl` is the configured one. */
export async function publicState(offerings: { offering: string; token: string | null }[], mockBrl: string | null): Promise<PublicState> {
  const unique = (addresses: (string | null)[]) => [...new Set(addresses.filter((address) => address !== null))].sort();
  const contracts = unique(offerings.map(({ offering }) => offering));
  const reads = [
    ...readsOf(MULTICALL3, BLOCK_NUMBER),
    ...contracts.flatMap((contract) => readsOf(contract, OF_OFFERING)),
    ...unique(offerings.map(({ token }) => token)).flatMap((contract) => readsOf(contract, OF_TOKEN)),
  ];
  const state = await readAll("offerings", reads);

  // An offering that the node hasn't got yet, or that isn't one, has no payment token.
  const moeda = reads.flatMap(({ data }, i) => (data === MOEDA && state[i].success && state[i].returnData.length === 66 ? `0x${state[i].returnData.slice(26)}`.toLowerCase() : []));
  const paymentTokens = unique([mockBrl, ...moeda]);
  const facts = paymentTokens.flatMap((contract) => readsOf(contract, OF_PAYMENT_TOKEN));
  const readFacts = async () => {
    // They never change, but an answer with a hole in it must not stay for a day.
    const forToday = await readAll("payment_tokens", facts, DAY_SECONDS);
    return forToday.every(({ success }) => success) ? forToday : readAll("payment_tokens", facts);
  };

  const places = (list: Read[]) => new Map(list.map((read, i) => [key(read), i]));
  const [inState, inFacts] = [places(reads), places(facts)];
  return {
    block: Number(state[0].success ? state[0].returnData : 0),
    paymentTokens,
    async find(read) {
      const place = inState.get(key(read));
      if (place !== undefined) return state[place];
      const fact = inFacts.get(key(read));
      return fact === undefined ? undefined : (await readFacts())[fact];
    },
  };
}
