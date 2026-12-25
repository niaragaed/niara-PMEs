import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { BN } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import idl from "@/lib/solana/idl/niara_pmes_solana.json";
import { txCreateOffering, txFaucet, txInvest } from "@/lib/solana/instructions";
import { normalizeOffering, offeringPda, smesProgram } from "@/lib/solana/program";
import { jsonRpc, localServer } from "./support/local-server";

const root = createRequire(join(process.cwd(), "package.json"));
/** The version of `name` that `from` (a chain of packages) resolves. */
function versionSeenBy(from: string[], name: string): string {
  let require = root;
  for (const parent of [...from, name]) {
    const dirs = require.resolve.paths(parent) ?? [];
    const found = dirs.map((dir) => join(dir, parent, "package.json")).find((path) => {
      try {
        return readFileSync(path);
      } catch {
        return false;
      }
    });
    assert.ok(found, `${parent} not found`);
    require = createRequire(found);
  }
  return (require("./package.json") as { version: string }).version;
}

test("Connection talks JSON-RPC through jayson 5: a result and an error", async (t) => {
  assert.match(versionSeenBy(["@solana/web3.js"], "jayson"), /^5\./);
  const rpc = await localServer(t, jsonRpc({ getBlockHeight: 123_456, getSlot: new Error("Node is behind by 42 slots") }));
  const connection = new Connection(rpc.url, "confirmed");

  assert.equal(await connection.getBlockHeight("confirmed"), 123_456);
  const { method, params, jsonrpc, id } = JSON.parse(rpc.requests[0].body);
  assert.deepEqual({ method, params, jsonrpc }, { method: "getBlockHeight", params: [{ commitment: "confirmed" }], jsonrpc: "2.0" });
  assert.ok(id);

  await assert.rejects(connection.getSlot(), (error: Error & { code?: number }) => {
    assert.match(error.message, /failed to get slot: Node is behind by 42 slots/);
    assert.equal(error.code, -32005);
    return true;
  });
});

// Recorded with @anchor-lang/core 1.2.1 (RECORD_SOLANA=1 writes it again).
const FIXTURE = "tests/fixtures/anchor-1.2.1-bytes.json";

test("Anchor encodes and decodes the deployed program's IDL as version 1.2.1 did", async () => {
  const connection = new Connection("http://127.0.0.1:1");
  const key = (byte: number) => Keypair.fromSeed(new Uint8Array(32).fill(byte)).publicKey;
  const [wallet, investor] = [key(1), key(2)];
  const address = offeringPda(wallet, 3);
  const { coder } = smesProgram(connection);
  const amount = (value: number) => new BN(value);
  const account = {
    emissor: wallet, indice: 3, mintCota: key(4), cofre: key(5), nome: "Demo", simbolo: "DEMO", empresa: "Demo Ltda", cnpjRef: Array(32).fill(7), serie: "S1",
    metaMinima: amount(1_000_000), metaMaxima: amount(2_000_000), precoPorCota: amount(100_000), abertura: amount(1_800_000_000), prazo: amount(1_900_000_000),
    tetoPorInvestidor: amount(500_000), taxaBps: 100, protocoloWallet: key(6), estado: { encerradaSucesso: {} }, pausada: false, totalArrecadado: amount(1_500_000),
    totalInvestidores: 2, recursosLiberados: true,
  };
  // The bumps are the only fields the site doesn't read.
  const fields = (idl.types.find(({ name }) => name === "Oferta")!.type as { fields: { name: string }[] }).fields.map(({ name }) => name);
  const bumps = Object.fromEntries(fields.filter((name) => name.includes("bump")).map((name) => [name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), 255]));

  const data = await coder.accounts.encode("oferta", { ...account, ...bumps });
  const offering = normalizeOffering(address, coder.accounts.decode("oferta", data));
  assert.deepEqual(
    [offering.issuer, offering.state, offering.maxTarget, offering.deadline, offering.company, offering.fundsReleased],
    [wallet.toBase58(), "EncerradaSucesso", BigInt(2_000_000), 1_900_000_000, "Demo Ltda", true],
  );

  const event = Buffer.concat([
    Buffer.from(idl.events.find(({ name }) => name === "Aporte")!.discriminator),
    coder.types.encode("aporte", { oferta: address, investidor: investor, valor: amount(5), totalArrecadado: amount(9) }),
  ]).toString("base64");
  const decoded = coder.events.decode(event);
  assert.equal(decoded?.name, "aporte");
  assert.equal((decoded!.data as { investidor: PublicKey }).investidor.toBase58(), investor.toBase58());

  const created = await txCreateOffering(connection, wallet.toBase58(), 3, {
    name: "Demo", symbol: "DEMO", company: "Demo Ltda", cnpjRefHex: `0x${"07".repeat(32)}`, series: "S1",
    minTarget: BigInt(1_000_000), maxTarget: BigInt(2_000_000), pricePerShare: BigInt(100_000), deadlineUnix: 1_900_000_000,
  });
  assert.equal(created.oferta, address.toBase58());
  const instructions = [created.tx, await txFaucet(connection, investor.toBase58(), BigInt(1_000_000)), await txInvest(connection, investor.toBase58(), offering, BigInt(100_000))]
    .flatMap((tx) => tx.instructions)
    .map(({ programId, keys, data }) => ({
      programId: programId.toBase58(),
      keys: keys.map(({ pubkey, isSigner, isWritable }) => `${pubkey.toBase58()}${isSigner ? " signer" : ""}${isWritable ? " writable" : ""}`),
      data: data.toString("hex"),
    }));
  const now = { account: data.toString("hex"), event, instructions };
  if (process.env.RECORD_SOLANA === "1") writeFileSync(FIXTURE, `${JSON.stringify(now, null, 1)}\n`);
  assert.deepEqual(now, JSON.parse(readFileSync(FIXTURE, "utf8")));
});

test("@anchor-lang/core loads with toml 5, as CommonJS and as ESM, and the site never reaches its parser", async () => {
  const toml = root("toml") as { parse: (text: string) => Record<string, unknown> };
  assert.match(versionSeenBy(["@anchor-lang/core"], "toml"), /^([6-9]|5\.(0\.[1-9]|[1-9]))/);
  // What dist/cjs/workspace.js reads from Anchor.toml, the package's only use of toml.
  assert.deepEqual(JSON.parse(JSON.stringify(toml.parse('[provider]\ncluster = "devnet"\n[programs.devnet]\ndemo = "abc"\n'))), {
    provider: { cluster: "devnet" },
    programs: { devnet: { demo: "abc" } },
  });

  assert.equal(typeof (root("@anchor-lang/core") as { Program: unknown }).Program, "function");
  const imported = (await import("@anchor-lang/core")) as { Program: unknown };
  assert.equal(typeof imported.Program, "function");

  // dist/esm has extensionless imports, so only a bundler can load it: bundle it the way one does.
  // This also catches 1.2.2, whose browser build requires "fs" and breaks `next build`.
  const bundle = async (platform: "node" | "browser") => {
    const { outputFiles, metafile } = await build({
      stdin: { contents: 'import { BN, Program, utils } from "@anchor-lang/core"; module.exports = { BN, Program, utils };', resolveDir: process.cwd() },
      bundle: true, write: false, metafile: true, platform, format: "cjs", logLevel: "silent",
      mainFields: platform === "node" ? ["module", "main"] : ["browser", "module", "main"],
    });
    return { code: outputFiles[0].text, inputs: Object.keys(metafile.inputs) };
  };
  const [server, browser] = await Promise.all([bundle("node"), bundle("browser")]);
  assert.ok(server.inputs.some((path) => path.endsWith("@anchor-lang/core/dist/esm/index.js")));
  assert.deepEqual(browser.inputs.filter((path) => path.includes("node_modules/toml/")), []);
  const loaded = { exports: {} as { Program?: unknown; utils?: { bytes: { bs58: { encode: (b: Buffer) => string } } } } };
  new Function("module", "exports", "require", server.code)(loaded, loaded.exports, root);
  assert.equal(typeof loaded.exports.Program, "function");
  assert.equal(loaded.exports.utils?.bytes.bs58.encode(Buffer.from([1, 2, 3])), "Ldp");

  // `workspace` is what parses Anchor.toml, on first property access.
  const users = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => [path, readFileSync(join("src", path), "utf8")])
    .filter(([, code]) => code.includes("@anchor-lang/core"));
  assert.ok(users.length > 0);
  for (const [path, code] of users) {
    assert.doesNotMatch(code, /\bworkspace\b|import\s+(\*|\w+\s+from)[^;]*@anchor-lang\/core/, path);
  }
});
