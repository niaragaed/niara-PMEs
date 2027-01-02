// Preloaded with `node --import tsx --import ./tests/support/hooks.mjs`. Replaces the modules that only
// work inside a Next.js request (or that would reach Supabase) with the in-memory versions in
// tests/support/stubs.mjs, and blocks every network connection that doesn't go to 127.0.0.1.
import { registerHooks } from "node:module";
import net from "node:net";

const stubs = new URL("./stubs.mjs", import.meta.url).href;
const STUBBED = new Set([
  "server-only",
  "next/headers",
  "next/cache",
  "next/navigation",
  "next/font/google",
  "@supabase/ssr",
  "@supabase/supabase-js",
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only for this repository's own code: packages, and the stubs themselves, get the real modules.
    const from = context.parentURL ?? "";
    if ((STUBBED.has(specifier) || specifier.endsWith(".css")) && !from.includes("/node_modules/") && from !== stubs) {
      return { url: stubs, format: "module", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const LOCAL = new Set(["127.0.0.1", "localhost", "::1"]);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === "object" ? options?.host : typeof args[1] === "string" ? args[1] : "localhost";
  const isPipe = typeof options === "object" && options?.path;
  if (!isPipe && host && !LOCAL.has(host)) throw new Error(`tests: blocked a connection to ${host}`);
  return connect.apply(this, args);
};

// Nothing from the developer's shell or .env may reach a test.
for (const name of Object.keys(process.env)) {
  if (/^(NEXT_PUBLIC_|SUPABASE_|SEPOLIA_|NIARA_|DATABASE_URL|DIRECT_URL|CRON_SECRET)/.test(name)) delete process.env[name];
}
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://127.0.0.1:1";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
