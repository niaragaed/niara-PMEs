import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { assertRequiredEnv } from "@/lib/required-env";

const URL_NAME = "NEXT_PUBLIC_SUPABASE_URL";
const KEY_NAME = "NEXT_PUBLIC_SUPABASE_ANON_KEY";
const valid = { [URL_NAME]: "http://127.0.0.1:1", [KEY_NAME]: "test-anon-key" };

test("a missing or blank Supabase variable is named, and only that one", () => {
  assert.doesNotThrow(() => assertRequiredEnv(valid));
  for (const [name, other] of [[URL_NAME, KEY_NAME], [KEY_NAME, URL_NAME]]) {
    for (const value of [undefined, "", "  "]) {
      assert.throws(() => assertRequiredEnv({ ...valid, [name]: value }), ({ message }: Error) => message.includes(name) && !message.includes(other));
    }
  }
  assert.throws(() => assertRequiredEnv({}), ({ message }: Error) => message.includes(URL_NAME) && message.includes(KEY_NAME));
});

/** Runs the real Next.js command. An empty value also keeps a developer's .env.local from filling it in. */
function next(command: string, env: Record<string, string>) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const args = ["node_modules/next/dist/bin/next", command, ...(command === "start" ? ["-p", "0"] : [])];
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" }, timeout: 60_000 });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

for (const command of ["build", "start"]) {
  for (const name of [URL_NAME, KEY_NAME]) {
    test(`next ${command} without ${name} fails with one message naming it`, async () => {
      const { code, output } = await next(command, { ...valid, [name]: "" });
      assert.equal(code, 1, output);
      assert.equal(output.split(`Missing environment variable: ${name}.`).length, 2, output);
    });
  }
}
