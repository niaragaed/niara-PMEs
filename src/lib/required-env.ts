// Checked by next.config.ts, which Next.js loads on `next build`, `next start` and `next dev`. Without
// it, a missing or malformed variable only shows up later, as a generic 500 on every page: src/proxy.ts
// creates a Supabase client on every request. Next.js copies every NEXT_PUBLIC_ value into the code
// during the build, so setting them afterwards needs a new build, and a secret key in one of them is
// published to every visitor.
import { personalBudget } from "./web3/rpcBudget";

const URL_NAME = "NEXT_PUBLIC_SUPABASE_URL";
const REQUIRED = [URL_NAME, "NEXT_PUBLIC_SUPABASE_ANON_KEY"] as const;

/** Exactly `https://host[:port]`: supabase-js appends its own paths to this value. */
function isHttpsOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value;
}

/** A Supabase secret key, new format or legacy `service_role` JWT, anywhere in the value. */
function holdsSecretKey(value: string): boolean {
  if (value.includes("sb_secret_")) return true;
  return [...value.matchAll(/eyJ[\w-]*\.([\w-]+)\.[\w-]*/g)].some(([, payload]) => {
    try {
      return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.role === "service_role";
    } catch {
      return false;
    }
  });
}

/** Throws one message naming every variable that is missing, blank or wrong. It never holds a value. */
export function assertRequiredEnv(env: Record<string, string | undefined> = process.env): void {
  const problems: string[] = [];

  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) problems.push(`Missing environment variable: ${missing.join(", ")}.`);

  const url = env[URL_NAME];
  if (url?.trim() && !isHttpsOrigin(url)) {
    problems.push(`Invalid ${URL_NAME}: it must be https://<host> with no path and no trailing slash, such as https://<ref>.supabase.co.`);
  }

  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("NEXT_PUBLIC_") && value && holdsSecretKey(value)) {
      problems.push(
        `Secret key in ${name}: NEXT_PUBLIC_ values are copied into the browser code. ` +
          "Use the publishable key, and replace this secret key if it was ever deployed.",
      );
    }
  }

  try {
    personalBudget(env);
  } catch (error) {
    problems.push((error as Error).message);
  }

  if (problems.length === 0) return;
  const error = new Error(
    `${problems.join(" ")} Fix it in .env.local (see .env.example) or, on Vercel, for the environment being deployed, then build again.`,
  );
  // The stack only points at next.config.ts and would bury the message.
  error.stack = `${error.name}: ${error.message}`;
  throw error;
}
