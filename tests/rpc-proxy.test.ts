import assert from "node:assert/strict";
import { before, beforeEach, test, type TestContext } from "node:test";
import { getBalance, getBlockNumber, getGasPrice, getPublicClient } from "wagmi/actions";
import { type Abi, encodeFunctionData, multicall3Abi } from "viem";
import { POST } from "@/app/api/rpc/sepolia/route";
import { mockBrlAbi } from "@/lib/web3/abis/mockBrl";
import { en } from "@/lib/i18n/en";
import { pt } from "@/lib/i18n/pt-br";
import { config } from "@/lib/web3/config";
import { describeOnChainError } from "@/lib/web3/errors";
import { READS_USED_UP, RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";
import { CALLS_PER_DAY, CALLS_PER_MINUTE, READS_PER_MINUTE, visitorOf } from "@/lib/web3/rpcQuota";
import { address, hash, mockChain } from "./support/chain";
import { as, databaseClient, migratedDatabase, type Database } from "./support/database";
import { secondServer } from "./support/second-server";
import { reset, state } from "./support/state";

// The browser's Sepolia reads go through /api/rpc/sepolia. The RPC is a server on 127.0.0.1 and the
// counters are the real migration on a real Postgres.

const SITE = "https://site.test";
/** The payment token that is configured. */
const TOKEN = address(0xc0);
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const KEY = "SECRET-RPC-KEY-0123456789";
let db: Database;
/** Each test is another visitor, and the ones that use up the budget are on another day: the site remembers a refusal until the end of the minute. */
let visitor = "203.0.113.0";
let tests = 0;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});
beforeEach(async () => {
  reset();
  visitor = `198.51.100.${++tests}`;
  await db.exec("truncate rpc_usage, rpc_budget, offerings cascade");
  state.admin = databaseClient(db);
});

async function setup(t: TestContext) {
  const printed: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) t.mock.method(console, method, (...args: unknown[]) => printed.push(args.map(String).join(" ")));
  const chain = await mockChain(t, { head: 1000, finalized: 990, deployed: {}, contracts: { [TOKEN]: { balanceOf: BigInt(7), decimals: 18 } } });
  process.env.SEPOLIA_RPC_URL = chain.url;
  process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS = TOKEN;
  delete process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN;
  delete process.env.NEXT_PUBLIC_ORQUESTRADOR_ADDRESS;
  delete process.env.SEPOLIA_BROWSER_CU_PER_DAY;
  return { chain, printed };
}

type Options = { ip?: string; headers?: Record<string, string | null> };
function send(body: unknown, { ip = visitor, headers = {} }: Options = {}) {
  const all = { host: "site.test", origin: SITE, "content-type": "application/json", "x-forwarded-for": ip, ...headers };
  return POST(new Request(`${SITE}${RPC_PROXY_PATH}`, {
    method: "POST",
    headers: Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}
const call = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, params });
/** Reads that no other one can answer: transactions that don't exist, each asked for once. */
let asked = 0;
const batch = (size: number) => Array.from({ length: size }, (_, id) => call("eth_getTransactionReceipt", [hash(1_000_000 + asked++)], id));
const one = () => batch(1)[0];
const balance = (data = encodeFunctionData({ abi: mockBrlAbi, functionName: "balanceOf", args: [TOKEN] })) => call("eth_call", [{ to: TOKEN, data }, "latest"]);
/** One eth_call, and the same reads through Multicall3, which is how wagmi sends them. */
const ethCall = (to: string, data: string, id: unknown = 1) => call("eth_call", [{ to, data }, "latest"], id);
const DECIMALS = encodeFunctionData({ abi: mockBrlAbi, functionName: "decimals" });
const together = (...targets: string[]) =>
  encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args: [targets.map((target) => ({ target: target as `0x${string}`, allowFailure: true, callData: DECIMALS }))] });
/** Time only passes when the test says so, for the site and for the database. */
const clock = (t: TestContext, now = Date.UTC(2027, 0, 1, 12)) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  return (seconds: number) => t.mock.timers.tick(seconds * 1000);
};
/** Whether the answer is "no more today", which viem doesn't ask for again. */
const usedUp = async (body: unknown, options?: Options) => {
  const response = await send(body, options);
  return response.status === 200 && (await response.json()).error?.code === READS_USED_UP;
};
const spent = async () => (await db.query<{ scope: string; spent_cu: number; refused: boolean }>("select scope, spent_cu, refused from rpc_budget order by day desc, scope")).rows;
const usage = async () => (await db.query<{ day_calls: number; minute_calls: number; minute_reads: number }>("select day_calls, minute_calls, minute_reads from rpc_usage order by day_calls, minute_reads")).rows;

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

test("only the site's own contracts are read, and another one is refused before it costs anything", async (t) => {
  const { chain } = await setup(t);
  const [token, offering, orchestrator, other] = [address(0xd1), address(0xd2), address(0xd3), address(0xe1)];
  for (const contract of [token, offering, orchestrator, other]) chain.contracts[contract] = { decimals: 18 };
  chain.contracts[offering].moeda = TOKEN;
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = `${token}:${offering}`;
  process.env.NEXT_PUBLIC_ORQUESTRADOR_ADDRESS = orchestrator.replace("d3", "D3");
  for (const contract of [TOKEN, token, offering, orchestrator]) assert.equal((await send(ethCall(contract, DECIMALS))).status, 200, contract);
  assert.equal((await send(ethCall(MULTICALL3, together(TOKEN, token, offering, orchestrator)))).status, 200);
  const balance = encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [other] });
  assert.equal((await send(ethCall(MULTICALL3, balance))).status, 200, "a wallet's own balance");

  // To be sure that `other` isn't a payment token, the site asks the offering for its own once a day.
  const before = chain.calls.length;
  assert.equal((await send(ethCall(other, DECIMALS))).status, 400);
  assert.equal(chain.calls.length, before + 1);
  const aggregate = encodeFunctionData({ abi: multicall3Abi as Abi, functionName: "aggregate3", args: [[{ target: MULTICALL3, allowFailure: true, callData: together(other) }]] });
  for (const body of [
    ethCall(other, DECIMALS), ethCall(MULTICALL3, together(TOKEN, other)), [ethCall(TOKEN, DECIMALS), ethCall(other, DECIMALS, 2)],
    // Multicall3 in a shape the site never sends: inside itself, another function, or nothing readable.
    ethCall(MULTICALL3, aggregate), ethCall(MULTICALL3, "0x252dba42"), ethCall(MULTICALL3, "0x"), ethCall(MULTICALL3, `${together(other)}`.slice(0, -64)),
  ]) assert.equal((await send(body)).status, 400, JSON.stringify(body).slice(0, 300));
  assert.equal(chain.calls.length, before + 1, "a refused read reached the RPC");
  assert.ok((await usage())[0].minute_reads > before, "a refused read isn't counted");
});

test("a contract can be read as soon as its publication is confirmed, and not before", async (t) => {
  const { chain } = await setup(t);
  const pass = clock(t);
  const [token, offering, money] = [address(0xd4), address(0xd5), address(0xd6)];
  for (const contract of [token, offering, money]) chain.contracts[contract] = { decimals: 18 };
  chain.contracts[offering].moeda = money;
  const read = async (...contracts: string[]) => (await send(ethCall(MULTICALL3, together(...contracts)))).status;
  const publish = (sync: string, address: string | null, share: string | null) =>
    db.query(
      `with issuer as (insert into issuers (legal_name, tax_id, annual_revenue_cents) values ('Test', '1', 1) returning id)
       insert into offerings (issuer_id, target_min_cents, base_cap_cents, hard_cap_cents, opens_at, closes_at, rede, sync_status, contract_address, token_address,
                              onchain_emissor_wallet, expected_emissor_wallet, chain_id, tx_hash)
       select id, 1, 100, 100, now(), now() + interval '1 day', 'sepolia', $1, $2, $3, $2, $4, 11155111, $5 from issuer`,
      [sync, address, share, offering, hash(5)],
    );

  // Signed and mined, but the server hasn't checked it yet. The page only needs the receipt, by its hash.
  await publish("pendente", null, null);
  chain.mined[hash(5)] = 1000;
  assert.equal((await send(call("eth_getTransactionReceipt", [hash(5)]))).status, 200);
  assert.equal(await read(offering), 400);
  // confirmPublication() writes the addresses it found in the orchestrator's event.
  await db.exec("truncate offerings cascade");
  await publish("confirmada", offering, token);
  assert.equal(await read(offering, token), 200, "the list from before the publication was believed");
  assert.equal(await read(money), 200, "its payment token");

  // The payment tokens are asked for once a day, not once per visitor.
  const before = chain.calls.length;
  pass(3600);
  assert.equal(await read(money), 200);
  assert.equal(chain.calls.length, before + 1);
  // What can't be checked isn't read.
  state.admin = databaseClient(db, (operation) => {
    if (operation === "select offerings") throw new Error("database down");
  });
  pass(60);
  assert.equal(await read(offering), 502);
  assert.equal(chain.calls.length, before + 1);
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

test("the limit counts every call, and starts again each minute and each day", async (t) => {
  const { chain } = await setup(t);
  const pass = clock(t);
  for (let sent = 0; sent < CALLS_PER_MINUTE; sent += 20) assert.equal((await send(batch(20))).status, 200);
  pass(18);
  const refused = await send(one());
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [429, "42"]);
  assert.equal(chain.calls.length, CALLS_PER_MINUTE, "a refused call reached the RPC");
  assert.equal((await send(one(), { ip: "203.0.113.8" })).status, 200, "another visitor was refused");
  pass(42);
  assert.equal((await send(one())).status, 200, "the next minute");

  await db.exec(`update rpc_usage set day_calls = ${CALLS_PER_DAY}`);
  assert.ok(await usedUp(one()));
  pass(60);
  assert.ok(await usedUp(one()), "the next minute of a used up day");
  pass(12 * 3600);
  assert.equal((await send(one())).status, 200, "the next day");
  assert.deepEqual(await usage(), [{ day_calls: 1, minute_calls: 1, minute_reads: 1 }], "yesterday's rows stay");
});

// Both start 60 calls below the limit: 300 connections at once are more than the local RPC accepts.
const nearTheLimit = async () => {
  await send(one());
  await db.exec(`update rpc_usage set minute_calls = ${CALLS_PER_MINUTE - 60}`);
};

test("two servers share the count", async (t) => {
  const { chain } = await setup(t);
  const second = await secondServer(t, db);
  const ip = visitor;
  await nearTheLimit();
  const statuses = await Promise.all(Array.from({ length: 12 }, async (_, i) => (i % 2 ? (await second({ ip, body: batch(10) })).status : (await send(batch(10), { ip })).status)));
  assert.ok(statuses.includes(200) && statuses.includes(429), statuses.join());
  assert.deepEqual([chain.calls.length, (await usage())[0].minute_calls], [1 + 60, CALLS_PER_MINUTE]);
  assert.deepEqual([(await second({ ip, body: one() })).status, (await send(one(), { ip })).status], [429, 429]);
  assert.equal((await second({ ip: "203.0.113.8", body: one() })).status, 200);
});

test("requests at the same moment can't pass the limit together", async (t) => {
  const { chain } = await setup(t);
  await nearTheLimit();
  await Promise.all(Array.from({ length: 12 }, () => send(batch(10))));
  assert.equal(chain.calls.length, 1 + 60);
});

test("identical reads at once make one call, and everybody has its answer for 12 seconds", async (t) => {
  const { chain } = await setup(t);
  const pass = clock(t);
  const visitors = Array.from({ length: 30 }, (_, i) => `203.0.113.${i + 1}`);
  const answers = await Promise.all(visitors.map(async (ip) => (await send(balance(), { ip })).json()));
  assert.equal(chain.calls.length, 1);
  assert.ok(answers.every(({ result }) => result === hash(7)));
  // Only the one whose read went to the RPC used some of its quota. Everybody asked once.
  const rows = await usage();
  assert.deepEqual(rows.map(({ day_calls }) => day_calls), [...Array(29).fill(0), 1]);
  assert.ok(rows.every(({ minute_reads }) => minute_reads === 1));

  // The same read written in another way is still the same one.
  pass(11);
  await send(balance(encodeFunctionData({ abi: mockBrlAbi, functionName: "balanceOf", args: [TOKEN] }).toUpperCase().replace("0X", "0x") as `0x${string}`));
  assert.equal(chain.calls.length, 1);
  pass(1);
  chain.contracts[TOKEN].balanceOf = BigInt(8);
  assert.equal((await (await send(balance())).json()).result, hash(8));
  assert.equal(chain.calls.length, 2);
  // A different read never gets that answer.
  await send(call("eth_call", [{ to: TOKEN, data: "0x313ce567" }, "latest"]));
  assert.equal(chain.calls.length, 3);
});

test("an error is never kept, and neither is a transaction that isn't mined", async (t) => {
  const { chain } = await setup(t);
  clock(t);
  chain.refuse = () => ({ code: -32000, message: "no" });
  assert.equal((await (await send(balance())).json()).error.message, "no");
  chain.refuse = () => undefined;
  assert.equal((await (await send(balance())).json()).result, hash(7));
  for (const mined of [null, null, "0x3e8"]) {
    if (mined) chain.mined[hash(5)] = 1000;
    const { result } = await (await send(call("eth_getTransactionReceipt", [hash(5)]))).json();
    assert.equal(result?.blockNumber ?? null, mined);
  }
  assert.equal(chain.calls.length, 5);
});

test("a visitor without quota still gets what is shared, and never stops another one", async (t) => {
  const { chain } = await setup(t);
  clock(t);
  const poor = { ip: "203.0.113.1" };
  await send(one(), poor);
  await db.exec(`update rpc_usage set minute_calls = ${CALLS_PER_MINUTE}`);
  // The refused one asks first, and the other waits for the same answer.
  const [refused, answered] = await Promise.all([send(balance(), poor), send(balance())]);
  assert.deepEqual([refused.status, answered.status], [429, 200]);
  assert.equal((await send(balance(), poor)).status, 200);
  assert.equal(chain.calls.length, 2);
});

test("shared reads have a limit of their own, far above the other", async (t) => {
  const { chain } = await setup(t);
  const pass = clock(t);
  const same = Array.from({ length: 20 }, (_, id) => ({ ...balance(), id }));
  for (let sent = 0; sent < READS_PER_MINUTE; sent += 20) assert.equal((await send(same)).status, 200);
  const queries = t.mock.method(state.admin as { rpc: () => unknown }, "rpc");
  assert.deepEqual([(await send(balance())).status, (await send(balance())).status], [429, 429]);
  assert.equal(queries.mock.callCount(), 1, "a flood also floods the database");
  assert.deepEqual((await usage())[0], { day_calls: 1, minute_calls: 1, minute_reads: READS_PER_MINUTE });
  pass(60);
  assert.equal((await send(balance())).status, 200);
  assert.equal(chain.calls.length, 2);
});

test("after a visitor's own transaction, that visitor sees the new state at once", async (t) => {
  const { chain } = await setup(t);
  const pass = clock(t);
  const read = async (cookie: string | null = null) => (await (await send(balance(), { headers: { cookie } })).json()).result;
  const receipt = (cookie: string | null = null) => send(call("eth_getTransactionReceipt", [hash(5)]), { headers: { cookie } });
  assert.equal(await read(), hash(7));
  assert.equal((await receipt()).headers.get("set-cookie"), null);

  pass(1);
  chain.head = chain.mined[hash(5)] = 1001;
  chain.contracts[TOKEN].balanceOf = BigInt(9);
  const set = (await receipt()).headers.get("set-cookie");
  assert.equal(set, "niara_own_block=1001; Path=/api/rpc/sepolia; Max-Age=15; HttpOnly; SameSite=Strict");
  const cookie = `other=1; ${set!.split(";")[0]}`;
  assert.equal(await read(cookie), hash(9));
  assert.equal((chain.calls.at(-1)?.params as unknown[])[1], "0x3e9", "asked for the state at that block, whichever node answers");
  assert.equal(await read(), hash(7), "everybody else waits for the next shared read");
  // When the cookie is gone, what is shared is newer than the transaction.
  pass(15);
  assert.equal(await read(), hash(9));

  // An older receipt doesn't take the visitor back.
  chain.mined[hash(6)] = 900;
  const older = await send(call("eth_getTransactionReceipt", [hash(6)]), { headers: { cookie } });
  assert.match(older.headers.get("set-cookie")!, /^niara_own_block=1001;/);
  // A node that hasn't got the block yet: an answer that viem tries again, and that nobody keeps.
  chain.refuse = ({ method }) => (method === "eth_call" ? { code: -32000, message: "header not found" } : undefined);
  pass(12);
  assert.equal((await send(balance(), { headers: { cookie } })).status, 502);
  chain.refuse = () => undefined;
  assert.equal(await read(cookie), hash(9));
  for (const odd of ["niara_own_block=latest", "niara_own_block=-1", "niara_own_block=1e9", "x_niara_own_block=5", `niara_own_block=${"9".repeat(13)}`]) assert.equal(await read(odd), hash(9), odd);
  assert.ok(chain.calls.every(({ params }) => params[1] === undefined || params[1] === "latest" || params[1] === "0x3e9"));
});

test("all visitors together stop at the daily budget, which is logged once, and start again the next day", async (t) => {
  const { chain, printed } = await setup(t);
  const pass = clock(t, Date.UTC(2027, 1, 1, 12));
  process.env.SEPOLIA_BROWSER_CU_PER_DAY = "106";
  const second = await secondServer(t, db);
  const from = (n: number) => ({ ip: `192.0.2.${n}` });
  await send(call("eth_blockNumber"), from(1)); // 10
  await send(balance(), from(2)); // 26
  await send(call("eth_gasPrice"), from(3)); // 20
  for (let n = 4; n < 6; n++) assert.equal((await (await send(one(), from(n))).json()).result, null); // 20 each
  assert.deepEqual(await spent(), [{ scope: "browser", spent_cu: 96, refused: false }]);

  // None of them used much. The next one would pass the budget.
  for (let n = 6; n < 12; n++) assert.ok(await usedUp(one(), from(n)));
  assert.equal(JSON.parse((await second({ ...from(12), body: one() })).body).error.code, READS_USED_UP);
  const batched = await (await send([balance(), { ...one(), id: 2 }], from(13))).json();
  assert.deepEqual([batched[0].result, batched[1].error.code], [hash(7), READS_USED_UP], "what is shared costs nothing");
  pass(60);
  assert.ok(await usedUp(one(), from(6)));
  assert.equal(chain.calls.length, 5, "a refused call reached the RPC");
  assert.deepEqual(await spent(), [{ scope: "browser", spent_cu: 96, refused: true }]);
  const logged = [...printed, ...second.printed];
  assert.equal(logged.length, 1, logged.join("\n"));
  assert.match(logged[0], /"browser" used up its 106 CU of today/);
  assert.doesNotMatch(logged[0], /192\.0|http|127\.0/);

  pass(12 * 3600);
  assert.equal((await send(one(), from(6))).status, 200);
  assert.equal(chain.calls.length, 6, "the next day");
  assert.deepEqual(await spent(), [{ scope: "browser", spent_cu: 20, refused: false }, { scope: "browser", spent_cu: 96, refused: true }]);
  assert.equal((await usage()).length, 1, "yesterday's visitors are still stored");
  // The totals say nothing about anybody, and stay for a month.
  pass(31 * 86_400);
  await send(one(), from(6));
  assert.equal((await spent()).length, 1);
});

test("two servers share the budget", async (t) => {
  const { chain } = await setup(t);
  clock(t, Date.UTC(2027, 2, 1, 12));
  process.env.SEPOLIA_BROWSER_CU_PER_DAY = "1000";
  const second = await secondServer(t, db);
  await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? second({ ip: `203.0.113.${i}`, body: batch(10) }) : send(batch(10), { ip: `203.0.113.${i}` }))));
  assert.equal(chain.calls.length, 50);
  assert.deepEqual(await spent(), [{ scope: "browser", spent_cu: 1000, refused: true }]);
  process.env.SEPOLIA_BROWSER_CU_PER_DAY = "many";
  assert.equal((await send(one(), { ip: "203.0.113.99" })).status, 503, "a budget that can't be read isn't a permission");
  assert.equal(chain.calls.length, 50);
});

test("no address is stored, and one person can't use a whole IPv6 network", async (t) => {
  await setup(t);
  assert.equal(visitorOf("203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("::ffff:203.0.113.7"), "203.0.113.7");
  for (const ip of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2:3::"]) assert.equal(visitorOf(ip), "2001:db8:1:2::/64", ip);
  assert.equal(visitorOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(visitorOf("::1"), "0:0:0:0::/64");
  for (const ip of ["", "unknown", "203.0.113", "203.0.113.7:80"]) assert.equal(visitorOf(ip), null, ip);

  await send(one());
  await send(one(), { ip: "2001:db8:1:2::1" });
  await send(one(), { ip: "2001:db8:1:2::2" });
  const { rows } = await db.query<{ client: string; day_calls: number }>("select *, (select jsonb_agg(b) from rpc_budget b) as budget from rpc_usage order by day_calls");
  assert.deepEqual(rows.map(({ day_calls }) => day_calls), [1, 2]);
  assert.doesNotMatch(JSON.stringify(rows), /198\.51|2001/);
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

test("when the budget is used up, a page says so in both languages and doesn't insist", async (t) => {
  const { chain } = await setup(t);
  clock(t, Date.UTC(2027, 3, 1, 12));
  process.env.SEPOLIA_BROWSER_CU_PER_DAY = "0";
  let requests = 0;
  t.mock.method(globalThis, "fetch", (async (_: unknown, init?: RequestInit) => {
    requests += 1;
    return send(String(init?.body));
  }) as typeof fetch);
  const client = getPublicClient(config);
  const [{ error }] = await client.multicall({ contracts: [{ address: TOKEN, abi: mockBrlAbi, functionName: "decimals" }] });
  assert.equal(describeOnChainError(error, en.chainErrors.evm), en.chainErrors.evm.readsUsedUp);
  assert.equal(describeOnChainError(error, pt.chainErrors.evm), pt.chainErrors.evm.readsUsedUp);
  const failed = await client.getBlockNumber({ cacheTime: 0 }).catch((reason: unknown) => reason);
  assert.equal(describeOnChainError(failed, en.chainErrors.evm), en.chainErrors.evm.readsUsedUp);
  assert.equal(requests, 2);
  assert.deepEqual(chain.calls, []);
});

test("only service_role reaches the counters, even where 0022 was not applied", async (t) => {
  for (const automaticGrants of [true, false]) {
    const fresh = await migratedDatabase(t, { automaticGrants, skip: [22] });
    const take = () => fresh.query("select take_rpc_quota('browser', 1, 1, $1, 0, 1, 9, 9, 9) as answer", ["a".repeat(64)]);
    for (const role of ["anon", "authenticated"] as const) {
      await assert.rejects(as(fresh, role, take), /permission denied for function/);
      for (const table of ["rpc_usage", "rpc_budget"]) await assert.rejects(as(fresh, role, () => fresh.query(`select * from ${table}`)), /permission denied for table/);
    }
    assert.deepEqual((await as(fresh, "service_role", take)).rows, [{ answer: "ok" }]);
    assert.deepEqual((await as(fresh, "service_role", take)).rows, [{ answer: "budget_first" }]);
    assert.deepEqual((await as(fresh, "service_role", take)).rows, [{ answer: "budget" }]);
    assert.deepEqual((await fresh.query("select relrowsecurity as rls from pg_class where relname in ('rpc_usage', 'rpc_budget')")).rows, [{ rls: true }, { rls: true }]);
    // Calls without a price, or a price without a call, would go past one of the two limits.
    for (const wrong of ["'browser', 0, 1, $1, 0, 1, 9, 9, 9", "'browser', 1, 1, $1, 0, 0, 9, 9, 9", "'browser', -1, 1, $1, 0, 1, 9, 9, 9", "'browser', 0, 1, $1", "'browser', null, 1, $1, 0, 1, 9, 9, 9", "'other', 1, 1, $1, 0, 1, 9, 9, 9"]) {
      await assert.rejects(fresh.query(`select take_rpc_quota(${wrong})`, ["b".repeat(64)]), /invalid arguments|rpc_budget_scope_check/, wrong);
    }
  }
});
