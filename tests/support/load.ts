import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { type Abi, encodeFunctionData, multicall3Abi } from "viem";
import { POST } from "@/app/api/rpc/sepolia/route";
import { mockBrlAbi } from "@/lib/web3/abis/mockBrl";
import { ofertaCaptacaoAbi } from "@/lib/web3/abis/ofertaCaptacao";
import { participacaoTokenAbi } from "@/lib/web3/abis/participacaoToken";
import { OFFERING_READS, TOKEN_READS } from "@/lib/web3/publicReads";
import { PUBLIC_READS } from "@/lib/web3/rpcBudget";
import { RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";
import { address, mockChain } from "./chain";
import { databaseClient, type Database } from "./database";
import { reset, state } from "./state";

// The site under load: the real route, counters and budgets over a local RPC, with a simulated clock.

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
export const MONEY = address(0xb1);
/** Several offerings, because the cost of the public reads must not depend on how many there are. */
export const OFFERINGS = Array.from({ length: 12 }, (_, i) => ({ offering: address(0xc100 + i), token: address(0xd100 + i) }));
const PRICE: Record<string, number> = { eth_blockNumber: 10, eth_call: 26, eth_getLogs: 60 };

/** One answer per call, or the HTTP status if the whole request was refused. */
type Answers = { result?: `0x${string}`; error?: { code: number } }[] | number;
export type Call = { method: string; params: unknown[] };

// What the hooks of src/lib/web3/hooks/ read, each one a multicall as wagmi sends it.
type Read = [address: `0x${string}`, abi: unknown, functionName: string, args?: unknown[]];
export const multicall = (reads: Read[]): Call => {
  const args = [reads.map(([target, abi, functionName, args]) => ({ target, allowFailure: true, callData: encodeFunctionData({ abi: abi as Abi, functionName, args }) }))] as const;
  return { method: "eth_call", params: [{ to: MULTICALL3, data: encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args }) }, "latest"] };
};
export const termsOf = ({ offering, token }: (typeof OFFERINGS)[number]): Read[] => [
  ...OFFERING_READS.map((name): Read => [offering, ofertaCaptacaoAbi, name]),
  ...TOKEN_READS.map((name): Read => [token, participacaoTokenAbi, name]),
];
export const MONEY_FACTS: Read[] = TOKEN_READS.map((name) => [MONEY, mockBrlAbi, name]);
export const positionOf = (wallet: `0x${string}`, { offering, token }: (typeof OFFERINGS)[number]): Read[] => [
  [offering, ofertaCaptacaoAbi, "aportadoPor", [wallet]], [offering, ofertaCaptacaoAbi, "cotasResgatadas", [wallet]], [offering, ofertaCaptacaoAbi, "reembolsado", [wallet]],
  [MONEY, mockBrlAbi, "balanceOf", [wallet]], [MONEY, mockBrlAbi, "allowance", [wallet, offering]], [token, participacaoTokenAbi, "balanceOf", [wallet]],
];
export const balanceOf = (wallet: `0x${string}`): Call => ({ method: "eth_call", params: [{ to: MONEY, data: encodeFunctionData({ abi: mockBrlAbi, functionName: "balanceOf", args: [wallet] }) }, "latest"] });

export async function site(t: TestContext, db: Database, now: number) {
  reset();
  await db.exec("truncate rpc_usage, rpc_budget, rpc_public_reads, onchain_events, onchain_cursors");
  state.admin = databaseClient(db);
  t.mock.method(console, "error", () => {});
  const unit = BigInt(10) ** BigInt(18);
  const raised = { value: BigInt(0) };
  const chain = await mockChain(t, {
    head: 1000, finalized: 990, deployed: Object.fromEntries(OFFERINGS.map(({ offering }) => [offering, 100])),
    contracts: {
      [MONEY]: { decimals: 18, symbol: "mBRL", balanceOf: unit, allowance: BigInt(0) },
      ...Object.fromEntries(OFFERINGS.flatMap(({ offering, token }) => [
        [token, { decimals: 18, symbol: "PME1", balanceOf: BigInt(0) }],
        [offering, {
          estado: 0, totalArrecadado: () => raised.value, metaMinima: unit, metaMaxima: unit, precoPorCota: unit, prazo: unit, tetoPorInvestidor: unit, taxaBps: BigInt(0),
          recursosLiberados: false, moeda: MONEY, aportadoPor: BigInt(0), cotasResgatadas: false, reembolsado: false,
        }],
      ])),
    },
  });
  process.env.SEPOLIA_RPC_URL = chain.url;
  process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS = MONEY;
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = OFFERINGS.map(({ offering, token }) => `${token}:${offering}`).join(";");
  delete process.env.SEPOLIA_PERSONAL_CU_PER_DAY;
  t.mock.timers.enable({ apis: ["Date"], now });

  const ask = async (ip: string, calls: Call[], cookie = ""): Promise<Answers> => {
    const headers = { host: "site.test", origin: "https://site.test", "content-type": "application/json", "x-forwarded-for": ip, cookie };
    const body = JSON.stringify(calls.map((call, id) => ({ jsonrpc: "2.0", id, ...call })));
    const response = await POST(new Request(`https://site.test${RPC_PROXY_PATH}`, { method: "POST", headers, body }));
    return response.status === 200 ? response.json() : response.status;
  };
  const cost = () => chain.calls.reduce((sum, { method }) => sum + (PRICE[method] ?? 20), 0);
  const spent = async (scope: string) => (await db.query<{ cu: number }>("select spent_cu as cu from rpc_budget where scope = $1 order by day desc limit 1", [scope])).rows[0]?.cu ?? 0;
  return { chain, raised, ask, cost, spent, pass: (seconds: number) => t.mock.timers.tick(seconds * 1000) };
}

/** Somebody who was never here opens every offering. Everything must be there, and no older than the shared period. */
export async function newVisitor({ chain, raised, ask, pass }: Awaited<ReturnType<typeof site>>, ip: string) {
  raised.value += BigInt(1);
  chain.head += 1;
  pass(PUBLIC_READS.offerings.seconds);
  const answers = await ask(ip, [...OFFERINGS.map((offering) => multicall(termsOf(offering))), multicall(MONEY_FACTS), { method: "eth_gasPrice", params: [] }, { method: "eth_blockNumber", params: [] }]);
  assert.ok(typeof answers !== "number", `a new visitor got HTTP ${answers}`);
  assert.ok(answers.every(({ result }) => result !== undefined), "a new visitor was refused a read");
  const now = raised.value.toString(16).padStart(64, "0");
  for (const { result } of answers.slice(0, OFFERINGS.length)) assert.ok(result!.includes(now), "a new visitor saw an old state");
  assert.equal(Number(answers.at(-1)!.result), chain.head);
}
