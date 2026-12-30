import "server-only";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncOnChainEvents } from "@/lib/web3/eventsSync";
import { safeErrorText } from "@/lib/web3/serverRpc";

// Called by the schedule in vercel.json. Saves the Sepolia events of every offering up to
// the finalized block (src/lib/web3/eventsSync.ts). A run that doesn't get there answers 503 and the
// next one continues where it stopped.
export const maxDuration = 300;

// The rest of maxDuration is for the cold start and the answer.
const BUDGET_MS = 280_000;

function authorized(request: Request): boolean {
  const auth = request.headers.get("authorization");
  const secret = process.env.CRON_SECRET;
  // Without CRON_SECRET configured, refuses by default — never leaves the route open by accident.
  if (!secret) return false;
  return auth === `Bearer ${secret}`;
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const report = await syncOnChainEvents({ admin: createAdminClient(), budgetMs: BUDGET_MS, whenAnotherRunIsFaster: "stop" });
    // Only text built from the report: an error object could carry the RPC URL and its key.
    const line = `[cron/sync-onchain] ${JSON.stringify(report)}`;
    if (report.ok) console.log(line);
    else console.error(line);
    return NextResponse.json(report, { status: report.ok ? 200 : 503 });
  } catch (error) {
    const problem = safeErrorText(error);
    console.error(`[cron/sync-onchain] ${problem}`);
    return NextResponse.json({ ok: false, problems: [problem] }, { status: 500 });
  }
}
