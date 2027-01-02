import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { CU_PER_DAY } from "@/lib/web3/rpcQuota";
import { address, hash } from "./support/chain";
import { migratedDatabase, type Database } from "./support/database";
import { balanceOf, type Call, MONEY_FACTS, multicall, OFFERINGS, positionOf, site, termsOf } from "./support/load";

// An event booth: 30 people with connected wallets on one IP, for three hours. See rpc-load.test.ts.

let db: Database;
before(async (t) => {
  db = await migratedDatabase(t as TestContext);
});

const PEOPLE = 30;
const HOURS = 3;

test("30 connected viewers on one IP for 3 hours, each investing twice: nothing is refused", async (t) => {
  const { ask, pass, spent, cost, chain } = await site(t, db, Date.UTC(2027, 0, 4, 12));
  const offerings = OFFERINGS.slice(0, 5);
  let asked = 0;
  let refused = 0;
  const read = async (calls: Call[]) => {
    asked += calls.length;
    const answers = await ask("203.0.113.1", calls);
    if (typeof answers === "number" || answers.some(({ error }) => error)) refused += 1;
  };
  let transactions = 1;
  const receipts = new Map<number, Call[]>();
  for (let second = 0; second < HOURS * 3600; second++) {
    await Promise.all(Array.from({ length: PEOPLE }, async (_, person) => {
      // They open the page two seconds apart, on five offerings.
      const open = second - person * 2;
      if (open < 0) return;
      const offering = offerings[person % offerings.length];
      const position = () => multicall(positionOf(address(0xa000 + person), offering));
      const calls: Call[] = [];
      if (open % 15 === 0) calls.push(multicall(termsOf(offering)));
      if (open === 0) calls.push(multicall(MONEY_FACTS));
      if (open % 300 === 0) calls.push(position());
      // An investment as rpc-wallet.test.ts measured it, rounded up: the allowance, the simulation, and for each of
      // the two transactions a receipt that isn't there yet, the transaction, and the receipt 12 s later. Each
      // signature also takes the page out of focus, and it reads the position again when it comes back.
      const step = open % 5400 - 600;
      if (step === 0) calls.push(balanceOf(address(0xa000 + person)));
      if (step === 5 || step === 30) {
        const id = hash(transactions++);
        calls.push(position(), { method: "eth_getTransactionReceipt", params: [id] }, { method: "eth_getTransactionByHash", params: [id] });
        receipts.set(person, [{ method: "eth_getTransactionReceipt", params: [id] }]);
      }
      if (step === 17 || step === 42) calls.push(...receipts.get(person)!, { method: "eth_blockNumber", params: [] });
      if (step === 20) calls.push(balanceOf(address(0xb000 + person)));
      if (step === 43) calls.push(position(), multicall(termsOf(offering)));
      if (calls.length > 0) await read(calls);
    }));
    pass(1);
  }
  const personal = await spent("personal");
  t.diagnostic(`${asked} reads, ${refused} refused, ${chain.calls.length} calls to the RPC; personal: ${personal} CU, ${Math.round((personal / CU_PER_DAY) * 100)}% of what one IP has for the day; public: ${await spent("public")} CU`);
  assert.equal(refused, 0);
  assert.equal(cost(), personal + (await spent("public")));
  assert.ok(personal <= CU_PER_DAY * 0.6, "the limit leaves too little room");
});
