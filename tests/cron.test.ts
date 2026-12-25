import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "@/app/api/cron/sync-onchain/route";
import { jsonRpc, localServer } from "./support/local-server";
import { reset, state } from "./support/state";

const SECRET = "test-cron-secret";
const MOCK_BRL = `0x${"1".repeat(40)}`;
const call = (authorization?: string) => GET(new Request("https://site.test/api/cron/sync-onchain", { headers: authorization === undefined ? {} : { authorization } }));

test("/api/cron/sync-onchain only runs with the right secret", async (t) => {
  t.mock.method(console, "error", () => {});
  const rpc = await localServer(t, jsonRpc({ eth_blockNumber: "0x64" }));
  process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL = rpc.url;
  process.env.NEXT_PUBLIC_MOCKBRL_ADDRESS = MOCK_BRL;
  process.env.NEXT_PUBLIC_OFERTAS_ONCHAIN = `0x${"2".repeat(40)}:0x${"3".repeat(40)}`;
  reset();
  state.rows.onchain_sync_state = [{ id: 1, last_synced_block: 100, mock_brl_address: MOCK_BRL }];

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
  assert.deepEqual([state.calls.length, rpc.requests.length], [0, 0], "a refused request did some work");

  const accepted = await call(`Bearer ${SECRET}`);
  assert.deepEqual([accepted.status, await accepted.json()], [200, { ok: true, totalEventosNoCache: 0 }]);
  assert.equal(rpc.requests.length, 1);
  assert.deepEqual(state.calls.map(({ table }) => table).sort(), ["onchain_events_cache", "onchain_sync_state"]);
});
