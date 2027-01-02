import assert from "node:assert/strict";
import { before, beforeEach, test, type TestContext } from "node:test";
import { decodeFunctionData, encodeErrorResult } from "viem";
import { getBlockNumber, getPublicClient } from "wagmi/actions";
import { en } from "@/lib/i18n/en";
import { mockBrlAbi } from "@/lib/web3/abis/mockBrl";
import { ofertaCaptacaoAbi } from "@/lib/web3/abis/ofertaCaptacao";
import { config } from "@/lib/web3/config";
import { describeOnChainError } from "@/lib/web3/errors";
import { useInvestOnChain } from "@/lib/web3/hooks/useOnChainActions";
import { address, hash, mockChain } from "./support/chain";
import { databaseClient, migratedDatabase, type Database } from "./support/database";
import { reset, state } from "./support/state";
import { browserAt, connectedWallet, renderHook, SEPOLIA } from "./support/wallet";

// A visitor with a connected wallet, before and after the site has used up its personal reads. The wagmi
// configuration, the hook that invests, the route and the counters are the site's own. Only the wallet and
// both RPCs (the site's and the wallet's) are local.

const [MONEY, TOKEN, OFFERING, ACCOUNT] = [address(0xb1), address(0xd1), address(0xc1), address(0xacc)];
const ADDRESSES = { token: TOKEN, offering: OFFERING };
const PRICE = BigInt(10) ** BigInt(19);

let db: Database;
let tests = 0;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});
beforeEach(async () => {
  reset();
  await db.exec("truncate rpc_usage, rpc_budget, rpc_public_reads");
  state.admin = databaseClient(db);
});

async function setup(t: TestContext, { budget, blockAfterMs = 0 }: { budget: string; blockAfterMs?: number }) {
  t.mock.method(console, "error", () => {});
  const allowances: Record<string, bigint> = {};
  let invested = BigInt(0);
  const contracts = {
    [MONEY]: { decimals: 18, symbol: "mBRL", balanceOf: PRICE * BigInt(5), allowance: (owner: string) => allowances[owner.toLowerCase()] ?? BigInt(0) },
    [TOKEN]: { decimals: 18, symbol: "PME1", balanceOf: BigInt(0) },
    [OFFERING]: {
      estado: 0, totalArrecadado: () => invested, metaMinima: PRICE, metaMaxima: PRICE * BigInt(20), precoPorCota: PRICE, prazo: PRICE, tetoPorInvestidor: PRICE * BigInt(20), taxaBps: BigInt(0),
      recursosLiberados: false, moeda: MONEY, aportadoPor: () => invested, cotasResgatadas: false, reembolsado: false, aportar: (() => {}) as unknown,
    },
  };
  const initial = { head: 1000, finalized: 990, deployed: {}, contracts };
  const [site, walletRpc] = [await mockChain(t, initial), await mockChain(t, initial)];
  walletRpc.mined = site.mined;
  Object.assign(process.env, { SEPOLIA_RPC_URL: site.url, NEXT_PUBLIC_MOCKBRL_ADDRESS: MONEY, NEXT_PUBLIC_OFERTAS_ONCHAIN: `${TOKEN}:${OFFERING}`, SEPOLIA_PERSONAL_CU_PER_DAY: budget });
  const sent: string[] = [];
  const wallet = await connectedWallet(t, ACCOUNT, walletRpc.url, ({ to, data }) => {
    const { functionName, args } = decodeFunctionData({ abi: [...mockBrlAbi, ...ofertaCaptacaoAbi], data });
    sent.push(`${functionName} on ${to.toLowerCase()}`);
    const id = hash(5000 + ++tests);
    const mine = () => {
      site.head = walletRpc.head += 1;
      site.mined[id] = site.head;
      if (functionName === "approve") allowances[ACCOUNT] = args[1] as bigint;
      else invested += args[0] as bigint;
    };
    if (blockAfterMs) setTimeout(mine, blockAfterMs);
    else mine();
    return id;
  });
  browserAt(t, `198.51.100.${++tests}`);
  const client = getPublicClient(config);
  const position = () =>
    client.multicall({
      contracts: [
        { address: OFFERING, abi: ofertaCaptacaoAbi, functionName: "aportadoPor", args: [ACCOUNT] },
        { address: MONEY, abi: mockBrlAbi, functionName: "balanceOf", args: [ACCOUNT] },
        { address: MONEY, abi: mockBrlAbi, functionName: "allowance", args: [ACCOUNT, OFFERING] },
      ],
    });
  const raised = () => client.readContract({ address: OFFERING, abi: ofertaCaptacaoAbi, functionName: "totalArrecadado" });
  const spent = async () => Object.fromEntries((await db.query<{ scope: string; cu: number }>("select scope, spent_cu as cu from rpc_budget")).rows.map(({ scope, cu }) => [scope, cu]));
  return { site, walletRpc, wallet, sent, client, position, raised, spent };
}
const BOTH = [`approve on ${MONEY}`, `aportar on ${OFFERING}`];

test("a connected wallet invests, and the site reads everything itself", async (t) => {
  const { wallet, sent, position, raised, spent, site } = await setup(t, { budget: "", blockAfterMs: 5_000 });
  assert.deepEqual((await position()).map(({ result }) => result), [BigInt(0), PRICE * BigInt(5), BigInt(0)]);
  const before = (await spent()).personal;
  await renderHook(() => useInvestOnChain(ADDRESSES)).invest(PRICE);
  assert.deepEqual(sent, BOTH);
  const cost = (await spent()).personal - before;
  t.diagnostic(`one investment, with two transactions mined after 5 s: ${cost} CU of the visitor's quota`);
  assert.ok(cost > 0 && cost <= 400, `${cost} CU`);
  assert.equal(await raised(), PRICE, "the page shows the investment at once");
  assert.equal((await position())[0].result, PRICE);
  assert.deepEqual(wallet.reads(), []);
  assert.ok(site.calls.length > 0);
});

test("with the personal budget used up, a connected wallet still sees its position and invests", async (t) => {
  const { wallet, walletRpc, sent, position, raised, spent } = await setup(t, { budget: "0" });
  assert.equal(await raised(), BigInt(0));
  assert.deepEqual(wallet.reads(), [], "what is the same for everybody still comes from the site");
  assert.deepEqual((await position()).map(({ result }) => result), [BigInt(0), PRICE * BigInt(5), BigInt(0)]);
  assert.deepEqual(wallet.reads(), ["eth_call"]);

  await renderHook(() => useInvestOnChain(ADDRESSES)).invest(PRICE);
  assert.deepEqual(sent, BOTH);
  assert.equal(await raised(), PRICE, "the page shows the investment at once");
  assert.equal((await position())[0].result, PRICE);
  assert.ok(await getBlockNumber(config, { cacheTime: 0 }));
  assert.equal((await spent()).personal, 0);
  assert.equal((await spent()).public > 0, true);
  // Nothing but reads, a network check around each one, and the two signatures.
  assert.deepEqual([...new Set(wallet.requests.map(({ method }) => method))].sort(), ["eth_call", "eth_chainId", "eth_getTransactionReceipt", "eth_sendTransaction"]);
  assert.ok(walletRpc.calls.length > 0);
});

test("a wallet on another network answers nothing, not even if it changes in the middle", async (t) => {
  const { wallet, position, client } = await setup(t, { budget: "0" });
  const refused = async () => {
    const [{ status, error }] = await position();
    assert.equal(status, "failure");
    assert.equal(describeOnChainError(error, en.chainErrors.evm), en.chainErrors.evm.readsUsedUp);
  };
  wallet.chainId = "0x1";
  await refused();
  assert.deepEqual(wallet.reads(), [], "mainnet was asked");
  wallet.chainId = SEPOLIA;
  wallet.onRead = () => (wallet.chainId = "0x1");
  await refused();
  assert.deepEqual(wallet.reads(), ["eth_call"], "the answer was thrown away");
  await assert.rejects(client.getTransactionReceipt({ hash: hash(1) }));
});

test("a contract's error that comes through the wallet still has its name", async (t) => {
  const { wallet, sent, client } = await setup(t, { budget: "0" });
  const data = encodeErrorResult({ abi: ofertaCaptacaoAbi, errorName: "AporteNaoMultiploDoPreco", args: [BigInt(1), PRICE] });
  // As the RPC says it, and as older versions of MetaMask wrap it.
  for (const error of [{ code: 3, message: "execution reverted", data }, { code: -32603, message: "Internal JSON-RPC error.", data: { code: 3, message: "execution reverted", data } }]) {
    wallet.onRead = ({ params }) => {
      if (JSON.stringify(params).includes(ACCOUNT)) throw Object.assign(new Error(error.message), error);
    };
    const failed = await client.simulateContract({ address: OFFERING, abi: ofertaCaptacaoAbi, functionName: "aportar", args: [BigInt(1)], account: ACCOUNT }).catch((reason: unknown) => reason);
    assert.equal(describeOnChainError(failed, en.chainErrors.evm), en.chainErrors.evm.custom.AporteNaoMultiploDoPreco, error.message);
  }
  assert.deepEqual(sent, []);
});

test("any other failure of the site is never read through the wallet", async (t) => {
  // Later than the 15 s in which the last test's transaction makes the wallet answer first.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const { wallet, site, position } = await setup(t, { budget: "" });
  site.refuse = () => ({ code: -32000, message: "no" });
  const [{ status }] = await position();
  assert.equal(status, "failure");
  assert.deepEqual(wallet.requests, []);
});
