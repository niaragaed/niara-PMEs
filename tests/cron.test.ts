import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GET } from "@/app/api/cron/sync-onchain/route";
import { reset, state } from "./support/state";

// What an accepted request does is in onchain-sync.test.ts.

const SECRET = "test-cron-secret";
const call = (authorization?: string) => GET(new Request("https://site.test/api/cron/sync-onchain", { headers: authorization === undefined ? {} : { authorization } }));

test("/api/cron/sync-onchain only runs with the right secret", async (t) => {
  t.mock.method(console, "error", () => {});
  process.env.SEPOLIA_RPC_URL = "http://127.0.0.1:1";
  reset();
  let reads = 0;
  state.admin = {
    from() {
      reads++;
      throw new Error("no database in this test");
    },
  };

  const refused = async (authorization?: string) => {
    const response = await call(authorization);
    assert.equal(response.status, 401, `authorization: ${authorization}`);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  };

  delete process.env.CRON_SECRET;
  for (const header of [undefined, "", "Bearer", "Bearer ", "Bearer undefined"]) await refused(header);
  process.env.CRON_SECRET = "";
  for (const header of [undefined, "Bearer", "Bearer "]) await refused(header);
  process.env.CRON_SECRET = SECRET;
  for (const header of [undefined, "", SECRET, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, `Bearer ${SECRET.toUpperCase()}`, `bearer ${SECRET}`, `Basic ${SECRET}`]) {
    await refused(header);
  }
  assert.deepEqual([state.calls.length, reads], [0, 0], "a refused request did some work");

  assert.equal((await call(`Bearer ${SECRET}`)).status, 503);
  assert.equal(reads, 1, "the accepted request did nothing");
});

test("vercel.json calls the sync every hour, the way the route accepts it", () => {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  // Path schedules send POST by default, and the route only has GET. A leftover `crons` would run it twice.
  assert.equal(config.crons, undefined);
  assert.deepEqual(config.schedules, { "sync-onchain": { schedule: "0 * * * *", path: "/api/cron/sync-onchain", requestMethod: "GET" } });
});
