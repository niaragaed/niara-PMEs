import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { assertRequiredEnv } from "@/lib/required-env";

const URL_NAME = "NEXT_PUBLIC_SUPABASE_URL";
const KEY_NAME = "NEXT_PUBLIC_SUPABASE_ANON_KEY";
const valid = { [URL_NAME]: "https://127.0.0.1:1", [KEY_NAME]: "test-anon-key" };

test("a missing or blank Supabase variable is named, and only that one", () => {
  assert.doesNotThrow(() => assertRequiredEnv(valid));
  for (const [name, other] of [[URL_NAME, KEY_NAME], [KEY_NAME, URL_NAME]]) {
    for (const value of [undefined, "", "  "]) {
      assert.throws(() => assertRequiredEnv({ ...valid, [name]: value }), ({ message }: Error) => message.includes(name) && !message.includes(other));
    }
  }
  assert.throws(() => assertRequiredEnv({}), ({ message }: Error) => message.includes(URL_NAME) && message.includes(KEY_NAME));
});

/** The error text, or "" when the variables are accepted. */
const problem = (env: Record<string, string>) => {
  try {
    assertRequiredEnv({ ...valid, ...env });
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

const BAD_URLS = [
  "abcdefgh.supabase.co", "http://abcdefgh.supabase.co", "http://127.0.0.1:54321", "//abcdefgh.supabase.co", "https:abcdefgh.supabase.co",
  "https://abcdefgh.supabase.co/", "https://abcdefgh.supabase.co/rest/v1", "https://abcdefgh.supabase.co?x=1", "https://abcdefgh.supabase.co#x",
  "https://user@abcdefgh.supabase.co", " https://abcdefgh.supabase.co", "https://abcdefgh.supabase.co\n", '"https://abcdefgh.supabase.co"', "https://",
];

test("the Supabase URL must be a bare https origin", () => {
  for (const url of ["https://abcdefgh.supabase.co", "https://db.example.com", "https://127.0.0.1:54321"]) assert.equal(problem({ [URL_NAME]: url }), "", url);
  for (const url of BAD_URLS) {
    const message = problem({ [URL_NAME]: url });
    assert.match(message, /^Invalid NEXT_PUBLIC_SUPABASE_URL: /, JSON.stringify(url));
    assert.ok(!message.includes("abcdefgh"), "the value is printed");
  }
});

// Built here so no key-shaped literal sits in the repository.
const jwt = (role: string) => [{ alg: "HS256", typ: "JWT" }, { iss: "supabase", role }].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".signature";
const SECRETS = ["sb_secret_FAKEFAKEFAKE", jwt("service_role")];

test("a secret key in any NEXT_PUBLIC_ variable is refused without being printed", () => {
  for (const name of [KEY_NAME, "NEXT_PUBLIC_ANYTHING_ELSE"]) {
    for (const secret of SECRETS) {
      for (const value of [secret, ` "${secret}" `, `https://rpc.example.com/?key=${secret}`]) {
        const message = problem({ [name]: value });
        assert.ok(message.startsWith(`Secret key in ${name}:`), message);
        assert.ok(!message.includes(secret) && !message.includes(secret.slice(-12)), "the secret is printed");
      }
    }
  }
  // Public by design, or not copied into the browser code.
  for (const value of ["sb_publishable_FAKE", jwt("anon"), "eyJ.eyJ.x"]) assert.equal(problem({ [KEY_NAME]: value }), "", value);
  for (const secret of SECRETS) assert.equal(problem({ SUPABASE_SERVICE_ROLE_KEY: secret }), "");
});

test("the daily budget of the browser's reads must be a whole number", () => {
  const name = "SEPOLIA_BROWSER_CU_PER_DAY";
  for (const value of ["", "  ", "0", "150000", " 150000 "]) assert.equal(problem({ [name]: value }), "", value);
  for (const value of ["abc777", "-1", "1.5", "1e5", "150 000", "150.000", "1234567890"]) {
    const message = problem({ [name]: value });
    assert.ok(message.startsWith(`Invalid ${name}:`) && !message.includes(value), message);
  }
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

for (const command of ["build", "start"]) {
  const cases = [
    ["a URL without https", { [URL_NAME]: "abcdefgh.supabase.co" }, `Invalid ${URL_NAME}: `],
    ["a secret key as the public key", { [KEY_NAME]: SECRETS[0] }, `Secret key in ${KEY_NAME}:`],
    ["a service_role JWT in another public variable", { NEXT_PUBLIC_SITE_URL: SECRETS[1] }, "Secret key in NEXT_PUBLIC_SITE_URL:"],
  ] as const;
  for (const [label, env, expected] of cases) {
    test(`next ${command} with ${label} fails with a clear message`, async () => {
      const { code, output } = await next(command, { ...valid, ...env });
      assert.equal(code, 1, output);
      assert.equal(output.split(expected).length, 2, output);
      for (const secret of SECRETS) assert.ok(!output.includes(secret), "the secret is printed");
    });
  }
}
