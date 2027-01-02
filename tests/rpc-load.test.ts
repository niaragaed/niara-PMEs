import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { ofertaCaptacaoAbi } from "@/lib/web3/abis/ofertaCaptacao";
import { readContractFacts, readOnChainActivity } from "@/lib/web3/events";
import { syncOnChainEvents } from "@/lib/web3/eventsSync";
import { PUBLIC_BUDGET, PUBLIC_READS } from "@/lib/web3/rpcBudget";
import { READS_USED_UP } from "@/lib/web3/rpcProxyPath";
import { CU_PER_DAY } from "@/lib/web3/rpcQuota";
import { address, hash } from "./support/chain";
import { migratedDatabase, type Database } from "./support/database";
import { balanceOf, type Call, MONEY_FACTS, multicall, newVisitor, OFFERINGS, positionOf, site, termsOf } from "./support/load";
import { state } from "./support/state";

// Whether visitors can stop each other, or the site, from reading Sepolia. rpc-demo.test.ts has the demo with
// 30 wallets. The results are the numbers of "What the Sepolia reads cost" in docs/preview-environment.md.

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});

const shuffled = <T>(list: T[]): T[] => list.map((item) => [Math.random(), item] as const).sort(([a], [b]) => a - b).map(([, item]) => item);
let unique = 1;
/** Everything that an attacker could try, and no two alike. */
const attacks: (() => Call)[] = [
  () => balanceOf(address(0x1000000 + unique++)),
  () => ({ method: "eth_getTransactionReceipt", params: [hash(0x1000000 + unique++)] }),
  () => ({ method: "eth_getTransactionByHash", params: [hash(0x1000000 + unique++)] }),
  () => ({ method: "eth_getBlockByNumber", params: [`0x${(unique++).toString(16)}`, true] }),
  // A public read at a block of the visitor's choice, and one with something personal mixed in.
  () => ({ method: "eth_call", params: [multicall(termsOf(OFFERINGS[0])).params[0], `0x${(unique++).toString(16)}`] }),
  () => multicall(shuffled([...termsOf(OFFERINGS[1]), ...positionOf(address(0x1000000 + unique++), OFFERINGS[1])])),
  // Public reads in another order, other groups or other parts.
  () => multicall(shuffled(OFFERINGS.flatMap(termsOf)).slice(0, 1 + (unique++ % 40))),
  () => ({ method: "eth_blockNumber", params: [] }),
  () => ({ method: "eth_gasPrice", params: [] }),
];

for (const ips of [1, 20]) {
  test(`${ips} IP${ips > 1 ? "s" : ""} attacking all day: a new visitor opens every offering at any hour, with current data`, async (t) => {
    const world = await site(t, db, Date.UTC(2027, 0, 5 + ips));
    const { ask, pass, cost, spent, chain } = world;
    let answered = 0;
    let refused = 0;
    const attack = async (ip: number) => {
      // The pretended own transaction asks for the newest block there is.
      const answers = await ask(`198.51.100.${ip + 1}`, Array.from({ length: 20 }, (_, i) => attacks[i % attacks.length]()), `niara_own_block=${chain.head}`);
      if (typeof answers === "number") return void (refused += 20);
      for (const { result, error } of answers) {
        if (error?.code === READS_USED_UP) refused += 1;
        else if (result !== undefined) answered += 1;
      }
    };
    /** Every address sends `rounds` full batches. A few at a time: more connections at once are too many for the local RPC. */
    const everybody = async (rounds: number) => {
      for (let round = 0; round < rounds; round++) for (let i = 0; i < ips; i += 5) await Promise.all([0, 1, 2, 3, 4].filter((n) => i + n < ips).map((n) => attack(i + n)));
    };
    // As fast as the limits allow until nothing personal is left, and then again and again until midnight.
    let minutes = 0;
    for (; minutes < 30 && refused < 200 * ips; minutes++) {
      await everybody(ips === 1 ? 40 : 4);
      pass(60);
    }
    const personal = await spent("personal");
    for (let hour = 1; hour < 24; hour++) {
      pass(3_580 - (hour === 1 ? minutes * 60 : 0));
      await everybody(2);
      await newVisitor(world, `203.0.113.${hour}`);
    }
    assert.equal(new Date().getUTCDate(), 5 + ips, "the day ended too soon");
    const shared = await spent("public");
    t.diagnostic(`${answered + refused} reads answered or refused for quota (${refused}); personal: ${personal} CU, gone after ${minutes} min; public: ${shared} of ${PUBLIC_BUDGET} CU; all: ${cost()} CU`);
    assert.ok(personal <= (ips === 1 ? CU_PER_DAY : 200_000) && personal > (ips === 1 ? CU_PER_DAY : 200_000) - 26, `${personal} CU`);
    assert.ok((await spent("personal")) - personal < 26);
    assert.equal(cost(), shared + (await spent("personal")));

    // The sync has its own budget.
    const admin = state.admin as Parameters<typeof syncOnChainEvents>[0]["admin"];
    assert.equal((await syncOnChainEvents({ admin, budgetMs: 3_600_000, whenAnotherRunIsFaster: "stop", clock: { now: () => 0, sleep: async () => {} } })).ok, true, "visitors stopped the sync");
    await Promise.all([readOnChainActivity(admin), readContractFacts(admin)]);
    assert.ok((await spent("sync")) > 0 && (await spent("partners")) > 0);
    assert.equal(await spent("public"), shared, "the sync or /socios spent the visitors' budget");
  });
}

test("whatever visitors ask for, the public reads of an hour are the same few, and can't reach their budget", async (t) => {
  const { chain, ask, pass, spent, cost } = await site(t, db, Date.UTC(2027, 0, 7, 12));
  const everything = [...OFFERINGS.flatMap(termsOf), ...MONEY_FACTS];
  for (let second = 0; second < 3600; second += 3) {
    const calls = Array.from({ length: 4 }, () => multicall(shuffled(everything).slice(0, 1 + Math.floor(Math.random() * 40))));
    const [target, , name] = everything[second % everything.length];
    const alone = multicall([[target, ofertaCaptacaoAbi, name === "decimals" || name === "symbol" ? "estado" : name]]);
    const answers = await ask(`203.0.113.${second % 200}`, [...calls, ...(OFFERINGS.some(({ offering }) => offering === target) ? [alone] : []), { method: "eth_blockNumber", params: [] }, { method: "eth_gasPrice", params: [] }]);
    assert.ok(typeof answers !== "number" && answers.every(({ result }) => result !== undefined));
    pass(3);
  }
  const keys = new Set(chain.calls.map(({ method, params }) => `${method} ${JSON.stringify(params)}`));
  assert.equal(keys.size, Object.keys(PUBLIC_READS).length, [...keys].map((key) => key.slice(0, 120)).join("\n"));
  assert.equal(await spent("personal"), 0);
  assert.equal(await spent("public"), cost());
  const day = Object.values(PUBLIC_READS).filter(({ seconds }) => seconds !== 60).reduce((sum, { method, seconds }) => sum + (86_400 / seconds) * { eth_call: 26, eth_blockNumber: 10, eth_gasPrice: 20 }[method], 26);
  assert.equal(cost(), (day - 26) / 24 + 26);
  t.diagnostic(`${keys.size} different reads, ${chain.calls.length} calls, ${cost()} CU in the hour: at most ${day} CU in a day without failures. Budget: ${PUBLIC_BUDGET}`);
});

test("the database allows each public read twice in a period, whoever asks and however often", async (t) => {
  const { pass } = await site(t, db, Date.UTC(2027, 0, 8, 12));
  const take = async (name: string, budget = PUBLIC_BUDGET) => (await db.query<{ answer: string }>("select take_public_read($1, 12, 2, 26, $2) as answer", [name, budget])).rows[0].answer;
  const many = (name: string) => Promise.all(Array.from({ length: 10 }, () => take(name)));
  for (let period = 0; period < 3; period++) {
    assert.deepEqual((await many("offerings")).filter((answer) => answer === "ok").length, 2);
    pass(12);
  }
  assert.equal(await take("gas_price"), "ok");
  await assert.rejects(take("another"), /rpc_public_reads_name_check/);
  await assert.rejects(db.query("select take_public_read('offerings', 0, 2, 26, 9)"), /invalid arguments/);
  // A budget below that maximum would be a mistake in the code. It refuses, and counts nothing.
  assert.equal(await take("offerings", 1), "budget_first");
  assert.equal(await take("offerings", 1), "budget");
  assert.equal(await take("offerings"), "ok");
});

test("a run of the sync and a visit to /socios cost what the docs say", async (t) => {
  const { cost, spent, pass, chain } = await site(t, db, Date.UTC(2027, 0, 7, 12));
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
