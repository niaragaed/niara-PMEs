import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createElement } from "react";
import nextConfig from "../next.config";
import { uploadIssuerBanner, uploadIssuerLogo } from "@/app/perfil/actions";
import { BannerUpload } from "@/components/perfil/BannerUpload";
import { LogoUpload } from "@/components/perfil/LogoUpload";
import { en } from "@/lib/i18n/en";
import { pt as ptBR } from "@/lib/i18n/pt-br";
import { ISSUER_BANNER_MAX_BYTES, ISSUER_LOGO_MAX_BYTES } from "@/lib/storage/upload-limits";
import { mountForm } from "./support/form";
import { signInAs, state, writes } from "./support/state";

const image = (size: number) => new File([new Uint8Array(size)], "x.png", { type: "image/png" });
const form = (file: File) => {
  const data = new FormData();
  data.set("file", file);
  return data;
};

test("the Server Action body limit fits the largest upload and Vercel's 4.5 MB", () => {
  const limit = nextConfig.experimental?.serverActions?.bodySizeLimit as number;
  assert.ok(limit >= Math.max(ISSUER_LOGO_MAX_BYTES, ISSUER_BANNER_MAX_BYTES) + 20 * 1024);
  assert.ok(limit < 4_500_000);
});

for (const [name, upload, max, megabytes] of [
  ["logo", uploadIssuerLogo, ISSUER_LOGO_MAX_BYTES, 2],
  ["banner", uploadIssuerBanner, ISSUER_BANNER_MAX_BYTES, 3],
] as const) {
  test(`${name}: a file at the limit is stored, one byte over gets the localized error`, async () => {
    signInAs("issuer");
    assert.equal((await upload(form(image(max)))).status, "success");

    signInAs("issuer");
    state.cookies = [{ name: "niara_ui_lang", value: "en" }];
    assert.deepEqual(await upload(form(image(max + 1))), { status: "error", message: en.serverErrors.upload.maxSize(megabytes) });
    assert.deepEqual(writes(), []);
  });
}

for (const [name, component, messages] of [
  ["logo", LogoUpload, "companyLogo"],
  ["banner", BannerUpload, "companyBanner"],
] as const) {
  for (const [locale, dict] of [["en", en], ["pt", ptBR]] as const) {
    test(`${name} (${locale}): a failed request shows a message in the form`, async () => {
      signInAs("issuer");
      state.onGetUser = () => {
        throw new Error("Body exceeded the limit");
      };
      const props = { initialLogoUrl: null, initialBannerUrl: null };
      const upload = mountForm(() => (component as (p: typeof props) => ReturnType<typeof createElement>)(props), locale);
      await upload.choose(image(10));
      assert.equal(upload.alert(), dict.profile.registrationData[messages].sendFailed);
    });
  }
}

test("only the server lists or reads the Storage buckets, never with the anon key", () => {
  const sources = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => ({ path: path.replaceAll("\\", "/"), code: readFileSync(join("src", path), "utf8") }));
  const using = (pattern: RegExp) => sources.filter(({ code }) => pattern.test(code)).map(({ path }) => path).sort();

  // Every Storage call is in these files, and each one is server code.
  assert.deepEqual(using(/\.storage\b/), ["app/perfil/actions.ts", "lib/storage/issuer-banner.ts", "lib/storage/issuer-logo.ts"]);
  for (const { path, code } of sources.filter(({ code }) => /\.storage\b/.test(code))) {
    assert.match(code, /^("use server"|import "server-only");/, path);
    // Only `admin.storage`: the service role, which bypasses RLS and needs no policy.
    assert.doesNotMatch(code.replaceAll("admin.storage", ""), /\.storage\b/, path);
  }
  // The version helpers take the client as an argument: every caller passes the admin one.
  const calls = sources.flatMap(({ code }) => [...code.matchAll(/await getIssuer(?:Logo|Banner)Version\((\w+)/g)].map(([, client]) => client));
  assert.ok(calls.length > 0);
  assert.deepEqual([...new Set(calls)], ["admin"]);
  // And `admin` is always the service-role client.
  const assigned = sources.flatMap(({ code }) => [...code.matchAll(/const admin = (\w+)\(/g)].map(([, factory]) => factory));
  assert.deepEqual([...new Set(assigned)], ["createAdminClient"]);
});
