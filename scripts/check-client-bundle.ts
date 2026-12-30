// Runs after `next build` (see "build" in package.json) and fails if a private RPC URL is in anything
// the browser downloads: the JavaScript and CSS, and the pages rendered during the build. The usual
// way for one to get there is a NEXT_PUBLIC_ variable, which Next.js copies into the code.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnvConfig } from "@next/env";
import { rpcKeys } from "@/lib/web3/serverRpc";

// A URL of a company that gives each customer a key. The keyless public RPCs that viem and the Solana
// client name as defaults don't match.
const KEYED_RPC =
  /[a-z0-9.-]*\.(?:alchemy\.com|alchemyapi\.io|infura\.io|quiknode\.pro|helius-rpc\.com|chainstack\.com|chainstacklabs\.com|blastapi\.io|getblock\.io|ankr\.com|drpc\.org|nodereal\.io|tenderly\.co|syndica\.io|triton\.one)\/[\w./-]*[\w-]{16,}|[a-z0-9.-]*\.(?:helius-rpc\.com|quiknode\.pro)\b[^"'\s]*/gi;

/** The files of a build that a browser can download, without the ones copied as they are from public/. */
function downloadable(build: string): string[] {
  const list = (folder: string, pattern: RegExp) =>
    existsSync(join(build, folder))
      ? readdirSync(join(build, folder), { recursive: true, encoding: "utf8" }).filter((path) => pattern.test(path)).map((path) => join(build, folder, path))
      : [];
  return [...list("static", /\.(?:js|css|json|map|txt)$/), ...list("server/app", /\.(?:html|rsc|body|meta)$/)];
}

export function findRpcLeaks(build: string): { scanned: number; leaks: string[] } {
  const files = downloadable(build);
  const keys = rpcKeys();
  const leaks = files.filter((file) => {
    const content = readFileSync(file, "utf8");
    return keys.some((key) => content.includes(key)) || content.search(KEYED_RPC) !== -1;
  });
  return { scanned: files.length, leaks };
}

if (process.argv[1]?.endsWith("check-client-bundle.ts")) {
  loadEnvConfig(process.cwd(), false, { info: () => {}, error: console.error });
  const { scanned, leaks } = findRpcLeaks(process.argv[2] ?? ".next");
  if (scanned === 0) {
    console.error("Client bundle check: no build found.");
    process.exit(1);
  }
  if (leaks.length > 0) {
    console.error(`Client bundle check: a private RPC URL is in ${leaks.length} file(s) that every visitor can download:\n${leaks.join("\n")}`);
    console.error("Its key must be replaced if this was ever deployed. Only the server may use it: SEPOLIA_RPC_URL (see .env.example).");
    process.exit(1);
  }
  console.log(`Client bundle check: ${scanned} files, no private RPC URL.`);
}
