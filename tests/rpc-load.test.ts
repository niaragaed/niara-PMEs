import assert from "node:assert/strict";
import { before, beforeEach, test, type TestContext } from "node:test";
import { type Abi, encodeFunctionData, multicall3Abi } from "viem";
import { POST } from "@/app/api/rpc/sepolia/route";
import { mockBrlAbi } from "@/lib/web3/abis/mockBrl";
import { ofertaCaptacaoAbi } from "@/lib/web3/abis/ofertaCaptacao";
import { participacaoTokenAbi } from "@/lib/web3/abis/participacaoToken";
import { readContractFacts, readOnChainActivity } from "@/lib/web3/events";
import { syncOnChainEvents } from "@/lib/web3/eventsSync";
import { READS_USED_UP, RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";
import { address, mockChain } from "./support/chain";
import { databaseClient, migratedDatabase, type Database } from "./support/database";
import { reset, state } from "./support/state";

// What the site spends at its Sepolia RPC in an hour of a demo, on a day with an abuser and with /socios
// open all day. The route, the counters and the budgets are the real ones; only the clock is simulated.
// The results are the numbers of "What the Sepolia reads cost" in docs/preview-environment.md.

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const [MONEY, TOKEN, OFFERING] = [address(0xb1), address(0xd1), address(0xc1)];
const PRICE: Record<string, number> = { eth_blockNumber: 10, eth_call: 26, eth_getLogs: 60 };

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});
beforeEach(async () => {
  reset();
  await db.exec("truncate rpc_usage, rpc_budget, onchain_events, onchain_cursors");
  state.admin = databaseClient(db);
});

async function setup(t: TestContext, now: number) {
  t.mock.method(console, "error", () => {});
  const unit = BigInt(10) ** BigInt(18);
  const chain = await mockChain(t, {
    head: 1000, finalized: 990, deployed: { [OFFERING]: 100 },
    contracts: {
      [MONEY]: { decimals: 18, symbol: "mBRL", balanceOf: unit, allowance: BigInt(0) },
      [TOKEN]: { decimals: 18, symbol: "PME1", balanceOf: BigInt(0) },
      [OFFERING]: {
        estado: 0, totalArrecadado: unit, metaMinima: unit, metaMaxima: unit, precoPorCota: unit, prazo: unit, tetoPorInvestidor: unit, taxaBps: BigInt(0),
        recursosLiberados: false, moeda: MONEY, aportadoPor: BigInt(0), cotasResgatadas: false, reembolsado: false,
      },
    },
  });
  process.env.SEPOLIA_RPC_URL = chain.url;
  process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS = MONEY;
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = `${TOKEN}:${OFFERING}`;
  delete process.env.SEPOLIA_BROWSER_CU_PER_DAY;
  t.mock.timers.enable({ apis: ["Date"], now });
  const cost = () => chain.calls.reduce((sum, { method }) => sum + (PRICE[method] ?? 20), 0);
  const spent = async (scope: string) => (await db.query<{ cu: number }>("select spent_cu as cu from rpc_budget where scope = $1 order by day desc limit 1", [scope])).rows[0]?.cu ?? 0;
  return { chain, cost, spent, pass: (seconds: number) => t.mock.timers.tick(seconds * 1000) };
}

/** One answer per call, or the HTTP status if the whole request was refused. */
async function ask(ip: string, calls: { to: string; data: string }[]): Promise<{ result?: unknown; error?: { code: number } }[] | number> {
  const body = calls.map((call, id) => ({ jsonrpc: "2.0", id, method: "eth_call", params: [call, "latest"] }));
  const headers = { host: "site.test", origin: "https://site.test", "content-type": "application/json", "x-forwarded-for": ip };
  const response = await POST(new Request(`https://site.test${RPC_PROXY_PATH}`, { method: "POST", headers, body: JSON.stringify(body) }));
  return response.status === 200 ? response.json() : response.status;
}

// The reads of src/lib/web3/hooks/useOnChainOffering.ts, each one a multicall as wagmi sends it.
type Read = [address: `0x${string}`, abi: unknown, functionName: string, args?: unknown[]];
const multicall = (reads: Read[]) => ({
  to: MULTICALL3,
  data: encodeFunctionData({
    abi: multicall3Abi, functionName: "aggregate3",
    args: [reads.map(([target, abi, functionName, args]) => ({ target, allowFailure: true, callData: encodeFunctionData({ abi: abi as Abi, functionName, args }) }))],
  }),
});
const TERMS = multicall([
  ...["estado", "totalArrecadado", "metaMinima", "metaMaxima", "precoPorCota", "prazo", "tetoPorInvestidor", "taxaBps", "recursosLiberados", "moeda"].map((name): Read => [OFFERING, ofertaCaptacaoAbi, name]),
  [TOKEN, participacaoTokenAbi, "decimals"], [TOKEN, participacaoTokenAbi, "symbol"],
]);
const MONEY_FACTS = multicall([[MONEY, mockBrlAbi, "decimals"], [MONEY, mockBrlAbi, "symbol"]]);
const WHICH_MONEY = multicall([[OFFERING, ofertaCaptacaoAbi, "moeda"]]);
const position = (wallet: `0x${string}`) =>
  multicall([
    [OFFERING, ofertaCaptacaoAbi, "aportadoPor", [wallet]], [OFFERING, ofertaCaptacaoAbi, "cotasResgatadas", [wallet]], [OFFERING, ofertaCaptacaoAbi, "reembolsado", [wallet]],
    [MONEY, mockBrlAbi, "balanceOf", [wallet]], [MONEY, mockBrlAbi, "allowance", [wallet, OFFERING]], [TOKEN, participacaoTokenAbi, "balanceOf", [wallet]],
  ]);

for (const [label, connected, calls] of [["without a wallet", false, 305], ["with a connected wallet", true, 2110]] as const) {
  test(`30 people ${label} on one offering and one IP, for an hour: nothing is refused`, async (t) => {
    const { chain, cost, spent, pass } = await setup(t, Date.UTC(2027, 0, 4, 12));
    let asked = 0;
    let refused = 0;
    const read = async (call: { to: string; data: string }) => {
      asked += 1;
      const answers = await ask("203.0.113.1", [call]);
      if (typeof answers === "number" || answers[0].result === undefined) refused += 1;
    };
    // They open the page two seconds apart. Then the terms are read every 15 s and the position every 60 s.
    for (let second = 0; second < 3600; second++) {
      await Promise.all(Array.from({ length: 30 }, async (_, person) => {
        const open = second - person * 2;
        if (open < 0) return;
        if (open % 15 === 0) await read(TERMS);
        if (open === 0) await read(MONEY_FACTS);
        if (!connected) return;
        if (open === 0) await read(WHICH_MONEY);
        if (open % 60 === 0) await read(position(address(0xa000 + person)));
      }));
      pass(1);
    }
    t.diagnostic(`${asked} reads asked for, ${refused} refused, ${chain.calls.length} calls to the RPC, ${cost()} CU`);
    assert.equal(refused, 0);
    assert.equal(chain.calls.length, calls);
    assert.deepEqual([cost(), await spent("browser")], [calls * 26, calls * 26]);
  });
}

test("one abuser with 20 IPs: the day stops at the budget, the sync goes on, and the next day starts again", async (t) => {
  const { chain, cost, spent, pass } = await setup(t, Date.UTC(2027, 0, 5));
  const sync = () => syncOnChainEvents({ admin: state.admin as Parameters<typeof syncOnChainEvents>[0]["admin"], budgetMs: 3_600_000, whenAnotherRunIsFaster: "stop", clock: { now: () => 0, sleep: async () => {} } });
  let unique = 1;
  // Always the dearest call, and never one that is shared.
  const attack = () => Array.from({ length: 20 }, () => ({ to: MONEY, data: encodeFunctionData({ abi: mockBrlAbi, functionName: "balanceOf", args: [address(0x1000000 + unique++)] }) }));
  let answered = 0;
  let refused = 0;
  let stoppedAfter = 0;
  const oneIp = async (i: number) => {
    const answers = await ask(`198.51.100.${i + 1}`, attack());
    if (typeof answers === "number") return void (refused += 20);
    for (const { result, error } of answers) {
      if (result !== undefined) answered += 1;
      else {
        assert.equal(error?.code, READS_USED_UP);
        refused += 1;
        stoppedAfter ||= Date.now();
      }
    }
  };
  // Five addresses at a time: more connections at once are too many for the local RPC.
  const everyIp = async () => {
    for (let i = 0; i < 20; i += 5) await Promise.all([0, 1, 2, 3, 4].map((n) => oneIp(i + n)));
  };
  // As fast as the limit per IP allows while there is budget, and then every two hours until the day ends.
  for (let round = 0; round < 15; round++) await everyIp();
  pass(60);
  for (let round = 0; round < 15 && !stoppedAfter; round++) await everyIp();
  for (let hour = 2; hour < 24; hour += 2) {
    pass(7200);
    await everyIp();
  }
  t.diagnostic(`${unique - 1} reads asked for, ${answered} answered, ${refused} refused, ${cost()} CU, budget empty after ${(stoppedAfter - Date.UTC(2027, 0, 5)) / 60_000 + 1} min`);
  assert.deepEqual([answered, chain.calls.length, cost(), await spent("browser")], [5769, 5769, 149_994, 149_994]);
  assert.equal(new Date().getUTCDate(), 5);

  assert.equal((await sync()).ok, true, "visitors stopped the sync");
  assert.ok((await spent("sync")) > 0);
  pass(7200);
  assert.equal(new Date().getUTCDate(), 6);
  const visitor = await ask("203.0.113.1", [TERMS]);
  assert.ok(typeof visitor !== "number" && visitor[0].result !== undefined, "the next day");
  assert.equal(await spent("browser"), 26);
});

test("a run of the sync and a visit to /socios cost what the docs say", async (t) => {
  const { cost, spent, pass, chain } = await setup(t, Date.UTC(2027, 0, 7, 12));
  const admin = state.admin as Parameters<typeof syncOnChainEvents>[0]["admin"];
  const sync = () => syncOnChainEvents({ admin, budgetMs: 3_600_000, whenAnotherRunIsFaster: "stop", clock: { now: () => 0, sleep: async () => {} } });
  await sync();
  // An hour later, 300 blocks.
  pass(3600);
  Object.assign(chain, { head: 1300, finalized: 1290 });
  const before = [cost(), await spent("sync")];
  assert.equal((await sync()).ok, true);
  const run = cost() - before[0];
  assert.equal((await spent("sync")) - before[1], run);

  const visit = () => Promise.all([readOnChainActivity(admin), readContractFacts(admin)]);
  const start = cost();
  await visit();
  const one = cost() - start;
  await visit();
  assert.equal(cost() - start, one, "a second visit in the same 30 seconds costs nothing");
  for (let i = 0; i < 9; i++) {
    pass(30);
    await visit();
  }
  assert.equal(cost() - start, one * 10);
  assert.equal(await spent("partners"), one * 10);
  t.diagnostic(`sync: ${run} CU a run, ${run * 24} a day. /socios: ${one} CU a visit, ${one * 2880} a day if somebody opens it every 30 s`);
  assert.deepEqual([run, one], [100, 116]);
});
