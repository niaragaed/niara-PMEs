// Checked by next.config.ts, which Next.js loads on `next build`, `next start` and `next dev`. Without
// it, a missing variable only shows up later, as a generic 500 on every page: src/proxy.ts creates a
// Supabase client on every request. Next.js copies both values into the code during the build, so
// setting them afterwards needs a new build.
const REQUIRED = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"] as const;

/** Throws one message naming every required variable that is missing or blank. */
export function assertRequiredEnv(env: Record<string, string | undefined> = process.env): void {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length === 0) return;
  const error = new Error(
    `Missing environment variable: ${missing.join(", ")}. ` +
      "Set it in .env.local (see .env.example) or, on Vercel, for the environment being deployed, then build again.",
  );
  // The stack only points at next.config.ts and would bury the message.
  error.stack = `${error.name}: ${error.message}`;
  throw error;
}
