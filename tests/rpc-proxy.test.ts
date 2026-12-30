import assert from "node:assert/strict";
import { before, beforeEach, test, type TestContext } from "node:test";
import { getBalance, getBlockNumber, getGasPrice, getPublicClient } from "wagmi/actions";
import { encodeFunctionData } from "viem";
import { POST } from "@/app/api/rpc/sepolia/route";
import { mockBrlAbi } from "@/lib/web3/abis/mockBrl";
import { config } from "@/lib/web3/config";
import { RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";
import { CALLS_PER_DAY, CALLS_PER_MINUTE, visitorOf } from "@/lib/web3/rpcQuota";
import { address, hash, mockChain } from "./support/chain";
import { as, databaseClient, migratedDatabase, type Database } from "./support/database";
import { reset, state } from "./support/state";

// The browser's Sepolia reads go through /api/rpc/sepolia. The RPC is a server on 127.0.0.1 and the
// counters are the real migration on a real Postgres.

const SITE = "https://site.test";
const TOKEN = address(0xc0);
const KEY = "SECRET-RPC-KEY-0123456789";
let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});
beforeEach(async () => {
  reset();
  await db.exec("truncate rpc_usage");
  state.admin = databaseClient(db);
});

async function setup(t: TestContext) {
  const printed: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) t.mock.method(console, method, (...args: unknown[]) => printed.push(args.map(String).join(" ")));
  const chain = await mockChain(t, { head: 1000, finalized: 990, deployed: {}, contracts: { [TOKEN]: { balanceOf: BigInt(7), decimals: 18 } } });
  process.env.SEPOLIA_RPC_URL = chain.url;
  return { chain, printed };
}

type Options = { ip?: string; headers?: Record<string, string | null> };
function send(body: unknown, { ip = "203.0.113.7", headers = {} }: Options = {}) {
  const all = { host: "site.test", origin: SITE, "content-type": "application/json", "x-forwarded-for": ip, ...headers };
  return POST(new Request(`${SITE}${RPC_PROXY_PATH}`, {
    method: "POST",
    headers: Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}
const call = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, params });
const batch = (size: number) => Array.from({ length: size }, (_, id) => call("eth_blockNumber", [], id));

test("a read gets its answer, alone or in a batch", async (t) => {
  await setup(t);
  assert.deepEqual(await (await send(call("eth_blockNumber"))).json(), { jsonrpc: "2.0", id: 1, result: "0x3e8" });
  const response = await send([call("eth_blockNumber", [], "a"), call("eth_call", [{ to: TOKEN, data: encodeFunctionData({ abi: mockBrlAbi, functionName: "decimals" }) }, "latest"], 2)]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ jsonrpc: "2.0", id: "a", result: "0x3e8" }, { jsonrpc: "2.0", id: 2, result: hash(18) }]);
});

test("only the reads of the site are forwarded", async (t) => {
  const { chain } = await setup(t);
  const data = "0x313ce567";
  const refused = [
    call("eth_sendRawTransaction", ["0x02"]), call("eth_sendTransaction", [{ to: TOKEN }]), call("eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x2" }]),
    call("eth_estimateGas", [{ to: TOKEN }]), call("eth_getCode", [TOKEN, "latest"]), call("alchemy_getAssetTransfers", [{}]), call("debug_traceTransaction", [hash(1)]),
    call("eth_newFilter", [{}]), call("web3_clientVersion"), call("ETH_CALL", [{ to: TOKEN, data }, "latest"]), call("toString"), call("__proto__"),
    // A known method with parameters the site never sends.
    call("eth_call", [{ to: TOKEN, data }, "latest", { [TOKEN]: { code: "0x00" } }]), call("eth_call", [{ to: TOKEN, data, gas: "0xffffffff" }, "latest"]),
    call("eth_call", [{ data }, "latest"]), call("eth_call", [{ to: TOKEN, data }]), call("eth_call", [{ to: TOKEN, data }, "pending"]), call("eth_getBalance", [TOKEN, "latest"]),
    call("eth_blockNumber", ["x"]), call("eth_getTransactionReceipt", ["0x1"]), call("eth_getBlockByNumber", ["latest", "yes"]),
    // Not a JSON-RPC call, or one that hides something.
    { ...call("eth_blockNumber"), jsonrpc: "1.0" }, { ...call("eth_blockNumber"), extra: 1 }, call("eth_blockNumber", [], null), call("eth_blockNumber", [], "x".repeat(65)), {}, [], null, "not json", '"text"',
  ];
  for (const body of refused) assert.equal((await send(body)).status, 400, JSON.stringify(body).slice(0, 200));
  // One bad call refuses the whole batch, and so do two calls with the same id.
  assert.equal((await send([call("eth_blockNumber"), call("eth_sendRawTransaction", ["0x02"], 2)])).status, 400);
  assert.equal((await send([call("eth_blockNumber"), call("eth_gasPrice")])).status, 400);
  assert.deepEqual(chain.calls, [], "a refused call reached the RPC");
});

test("the size of a batch and of a request is limited", async (t) => {
  const { chain } = await setup(t);
  assert.equal((await send(batch(20))).status, 200);
  assert.equal((await send(batch(21))).status, 400);
  const sized = (bytes: number) => JSON.stringify(call("eth_blockNumber")) + " ".repeat(bytes - JSON.stringify(call("eth_blockNumber")).length);
  assert.equal((await send(sized(64 * 1024))).status, 200);
  assert.equal((await send(sized(64 * 1024 + 1))).status, 413);
  // The limit is on what arrives, not on what Content-Length says.
  assert.equal((await send(sized(200_000), { headers: { "content-length": "10" } })).status, 413);
  assert.equal(chain.calls.length, 21);
});

test("only a page of this site may ask", async (t) => {
  const { chain } = await setup(t);
  for (const origin of [null, "null", "", "https://other.test", "https://site.test.other.test", "https://site.test:8443"]) {
    assert.equal((await send(call("eth_blockNumber"), { headers: { origin } })).status, 403, String(origin));
  }
  // A form or a "simple" request from another page can't use this type without a preflight.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", null]) {
    assert.equal((await send(call("eth_blockNumber"), { headers: { "content-type": type } })).status, 415, String(type));
  }
  assert.deepEqual(chain.calls, []);
  assert.equal((await send(call("eth_blockNumber"), { headers: { "content-type": "application/json; charset=utf-8" } })).status, 200);
});

test("the limit counts every call, for every server instance, and starts again each minute and each day", async (t) => {
  const { chain } = await setup(t);
  // The counters are only in the database, so a second instance is just another request.
  for (let sent = 0; sent < CALLS_PER_MINUTE; sent += 20) assert.equal((await send(batch(20))).status, 200);
  const refused = await send(call("eth_blockNumber"));
  assert.equal(refused.status, 429);
  const wait = Number(refused.headers.get("retry-after"));
  assert.ok(wait >= 1 && wait <= 60, `retry-after: ${wait}`);
  assert.equal(chain.calls.length, CALLS_PER_MINUTE, "a refused call reached the RPC");
  assert.equal((await send(call("eth_blockNumber"), { ip: "203.0.113.8" })).status, 200, "another visitor was refused");

  await db.exec("update rpc_usage set minute = minute - interval '1 minute'");
  assert.equal((await send(call("eth_blockNumber"))).status, 200, "the next minute");

  await db.exec(`update rpc_usage set day_calls = ${CALLS_PER_DAY}, minute = minute - interval '1 minute'`);
  const spent = await send(call("eth_blockNumber"));
  assert.deepEqual([spent.status, spent.headers.get("retry-after")], [429, null]);
  await db.exec("update rpc_usage set day = day - 1");
  assert.equal((await send(call("eth_blockNumber"))).status, 200, "the next day");
  assert.equal((await db.query("select 1 from rpc_usage where day < (now() at time zone 'utc')::date")).rows.length, 0, "yesterday's rows stay");
});

test("requests at the same moment can't pass the limit together", async (t) => {
  const { chain } = await setup(t);
  const statuses = (await Promise.all(Array.from({ length: 20 }, () => send(batch(20))))).map(({ status }) => status);
  assert.equal(statuses.filter((status) => status === 200).length, CALLS_PER_MINUTE / 20);
  assert.equal(chain.calls.length, CALLS_PER_MINUTE);
});

test("no address is stored, and one person can't use a whole IPv6 network", async (t) => {
  await setup(t);
  assert.equal(visitorOf("203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("::ffff:203.0.113.7"), "203.0.113.7");
  for (const ip of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2:3::"]) assert.equal(visitorOf(ip), "2001:db8:1:2::/64", ip);
  assert.equal(visitorOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(visitorOf("::1"), "0:0:0:0::/64");
  for (const ip of ["", "unknown", "203.0.113", "203.0.113.7:80"]) assert.equal(visitorOf(ip), null, ip);

  await send(call("eth_blockNumber"));
  await send(call("eth_blockNumber"), { ip: "2001:db8:1:2::1" });
  await send(call("eth_blockNumber"), { ip: "2001:db8:1:2::2" });
  const { rows } = await db.query<{ client: string; day_calls: number }>("select * from rpc_usage order by day_calls");
  assert.deepEqual(rows.map(({ day_calls }) => day_calls), [1, 2]);
  assert.doesNotMatch(JSON.stringify(rows), /203\.0\.113|2001/);
});

test("without the limiter, nothing is read", async (t) => {
  const { chain, printed } = await setup(t);
  state.admin = databaseClient(db, () => {
    throw new Error("database down");
  });
  assert.equal((await send(call("eth_blockNumber"))).status, 503);
  state.admin = { rpc: () => ({ abortSignal: async () => ({ data: null, error: null }) }) };
  assert.equal((await send(call("eth_blockNumber"))).status, 503, "an empty answer isn't a permission");
  state.admin = databaseClient(db);
  for (const ip of [null, "unknown"]) assert.equal((await send(call("eth_blockNumber"), { headers: { "x-forwarded-for": ip } })).status, 503, "no address");
  assert.deepEqual(chain.calls, []);
  assert.ok(printed.some((line) => line.includes("database down")), "the reason isn't in the log");
});

test("no answer or log holds the RPC URL or its key", async (t) => {
  const { chain, printed } = await setup(t);
  const { host } = new URL(chain.url);
  const answers: string[] = [];
  const ask = async (expected: number) => {
    const response = await send([call("eth_blockNumber"), call("eth_gasPrice", [], 2)]);
    answers.push(await response.text() + JSON.stringify([...response.headers]));
    assert.equal(response.status, expected, answers.at(-1));
  };

  chain.refuse = () => ({ code: -32000, message: `bad request to ${chain.url} (key ${KEY})` });
  await ask(200);
  assert.match(answers[0], /bad request to \[url\]/);

  process.env.SEPOLIA_RPC_URL = "http://127.0.0.1:1/v2/" + KEY;
  await ask(502);
  process.env.SEPOLIA_RPC_URL = `not a url ${KEY}`;
  await ask(502);
  delete process.env.SEPOLIA_RPC_URL;
  await ask(502);
  assert.ok(printed.some((line) => line.includes("SEPOLIA_RPC_URL")), "the log doesn't name the missing variable");
  for (const text of [...answers, ...printed]) assert.ok(!text.includes(KEY) && !text.includes(host), text);
});

test("wagmi reads through the site, and still gets the name of a contract's error", async (t) => {
  const { chain } = await setup(t);
  let requests = 0;
  // What a browser does with the relative URL of the wagmi config.
  t.mock.method(globalThis, "fetch", ((real) => async (input: string | URL | Request, init?: RequestInit) => {
    if (input !== RPC_PROXY_PATH) return real(input, init);
    requests += 1;
    return send(String(init?.body));
  })(globalThis.fetch));

  const client = getPublicClient(config);
  const [block, gas, balance, reads] = await Promise.all([
    getBlockNumber(config), getGasPrice(config), getBalance(config, { address: TOKEN }),
    client.multicall({ contracts: [{ address: TOKEN, abi: mockBrlAbi, functionName: "decimals" }, { address: TOKEN, abi: mockBrlAbi, functionName: "balanceOf", args: [TOKEN] }] }),
  ]);
  assert.deepEqual([block, gas, balance.value, reads.map(({ result }) => result)], [BigInt(1000), BigInt(1_000_000_000), BigInt(5), [18, BigInt(7)]]);
  assert.ok(requests <= 2, `the reads of one moment took ${requests} requests`);
  // The balance too is a contract read.
  assert.deepEqual([...new Set(chain.calls.map(({ method }) => method))].sort(), ["eth_blockNumber", "eth_call", "eth_gasPrice"]);

  chain.mined[hash(5)] = 1000;
  assert.equal((await client.waitForTransactionReceipt({ hash: hash(5) })).status, "success");

  // ERC20InsufficientBalance(address,uint256,uint256): the page needs the data to say why.
  chain.refuse = ({ method }) => (method === "eth_call" ? { code: 3, message: "execution reverted", data: `0xe450d38c${TOKEN.slice(2).padStart(64, "0")}${"0".repeat(128)}` } : undefined);
  const failed = client.simulateContract({ address: TOKEN, abi: mockBrlAbi, functionName: "transfer", args: [TOKEN, BigInt(1)], account: TOKEN });
  await assert.rejects(failed, /ERC20InsufficientBalance/);
  assert.equal(chain.calls.at(-1)?.method, "eth_call");
});

test("only service_role reaches the counters, even where 0022 was not applied", async (t) => {
  for (const automaticGrants of [true, false]) {
    const fresh = await migratedDatabase(t, { automaticGrants, skip: [22] });
    const take = () => fresh.query("select take_rpc_quota($1, 1, 1, 1) as answer", ["a".repeat(64)]);
    for (const role of ["anon", "authenticated"] as const) {
      await assert.rejects(as(fresh, role, take), /permission denied for function/);
      await assert.rejects(as(fresh, role, () => fresh.query("select * from rpc_usage")), /permission denied for table/);
    }
    assert.deepEqual((await as(fresh, "service_role", take)).rows, [{ answer: "ok" }]);
    assert.deepEqual((await as(fresh, "service_role", take)).rows, [{ answer: "day" }]);
    assert.deepEqual((await fresh.query("select relrowsecurity as rls from pg_class where relname = 'rpc_usage'")).rows, [{ rls: true }]);
  }
});
