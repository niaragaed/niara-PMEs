// Brings the Sepolia events of a development or preview database up to the finalized block in one go,
// without the 5-minute limit and the daily budget of the scheduled route. It runs the same sync (src/lib/web3/eventsSync.ts): it
// saves after every window, so it can be stopped with Ctrl+C and started again.
//
// Never for production: its schedule catches up by itself, and its keys must not be in a local file.
//
// Usage: npm run backfill:onchain (reads .env.local; needs NEXT_PUBLIC_SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, SEPOLIA_RPC_URL and NEXT_PUBLIC_OFERTAS_ONCHAIN of that project).
import { config } from "dotenv";
config({ path: ".env.local" });

import { createClient } from "@supabase/supabase-js";
import { syncOnChainEvents } from "@/lib/web3/eventsSync";
import { safeErrorText } from "@/lib/web3/serverRpc";

async function main() {
  // Not createAdminClient(): it imports "server-only", which throws outside Next.js (see seed-demo.ts).
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let nextLine = 0;
  const report = await syncOnChainEvents({
    admin,
    budgetMs: Infinity,
    // No daily budget either: on a Free plan key the whole history costs several million compute units.
    spend: async () => {},
    whenAnotherRunIsFaster: "continue",
    onWindow: ({ to, finalized, newEvents }) => {
      if (Date.now() < nextLine) return;
      nextLine = Date.now() + 10_000;
      console.log(`Saved up to block ${to} of ${finalized} (${finalized - to} left), ${newEvents} new event(s).`);
    },
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Backfill failed:", safeErrorText(error));
  process.exitCode = 1;
});
