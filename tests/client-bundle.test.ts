import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// `npm run build` ends with scripts/check-client-bundle.ts, which stops a release whose public files
// hold a private RPC URL.

const KEY = "SECRET-RPC-KEY-0123456789";
const RPC = `https://eth-sepolia.example/v2/${KEY}`;

function check(t: TestContext, files: Record<string, string>) {
  const build = mkdtempSync(join(tmpdir(), "bundle-"));
  t.after(() => rmSync(build, { recursive: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(build, path)), { recursive: true });
    writeFileSync(join(build, path), content);
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", "scripts/check-client-bundle.ts", build], {
    encoding: "utf8",
    env: { ...process.env, SEPOLIA_RPC_URL: RPC },
  });
  return { status, output: stdout + stderr };
}

test("a build without a private RPC URL passes", (t) => {
  const { status, output } = check(t, {
    // The defaults that viem and the Solana client bring, which have no key.
    "static/chunks/a.js": 'http:["https://11155111.rpc.thirdweb.com"],u="https://api.devnet.solana.com",d="https://www.alchemy.com/docs"',
    "server/app/index.html": "<html></html>",
    // Not something a browser can download.
    "server/chunks/route.js": `fetch("${RPC}")`,
  });
  assert.equal(status, 0, output);
  assert.match(output, /2 files/);
});

for (const [name, path, content] of [
  ["the server's RPC URL in the code", "static/chunks/a.js", `http("${RPC}")`],
  ["only its key", "static/chunks/a.js", `k="${KEY}"`],
  ["a page rendered during the build", "server/app/index.rsc", `{"rpc":"${RPC}"}`],
  ["another provider's URL", "static/chunks/a.js", 'http("https://eth-sepolia.g.alchemy.com/v2/abcdefghijklmnop1234")'],
  ["a key in the query", "static/chunks/a.js", 'http("https://devnet.helius-rpc.com/?api-key=0a1b2c3d")'],
]) {
  test(`the build stops: ${name}`, (t) => {
    const { status, output } = check(t, { [path]: content });
    assert.equal(status, 1);
    assert.ok(output.includes(path.split("/").at(-1)!), output);
    assert.ok(!output.includes(KEY) && !output.includes("abcdefghijklmnop1234") && !output.includes("0a1b2c3d"), "the message shows the key");
  });
}

test("an empty build isn't a clean one", (t) => {
  assert.equal(check(t, {}).status, 1);
});

test("the check runs in every build, and no code reads a public RPC variable for Sepolia", () => {
  assert.equal(JSON.parse(readFileSync("package.json", "utf8")).scripts.build, "next build && tsx scripts/check-client-bundle.ts");
  const code = ["src", "scripts"].flatMap((folder) => readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((path) => /\.tsx?$/.test(path)).map((path) => join(folder, path)));
  for (const path of code) assert.doesNotMatch(readFileSync(path, "utf8"), /NEXT_PUBLIC_\w*SEPOLIA\w*RPC/, path);
});
