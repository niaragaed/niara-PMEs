import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ISSUER_BANNER_BUCKET, ISSUER_BANNER_EXT_BY_TYPE, ISSUER_BANNER_MAX_BYTES } from "@/lib/storage/issuer-banner";
import { ISSUER_LOGO_BUCKET, ISSUER_LOGO_EXT_BY_TYPE, ISSUER_LOGO_MAX_BYTES } from "@/lib/storage/issuer-logo";

test("the bucket migration has the settings the code expects", () => {
  const sql = readFileSync("supabase/migrations/0019_storage_buckets.sql", "utf8");
  const rows = [...sql.matchAll(/^ {2}\('([\w-]+)',\s+'([\w-]+)',\s+(\w+), (\d+), array\[(.*)\]\)/gm)].map(([, id, name, isPublic, size, types]) => ({
    id, name, isPublic, size: Number(size), types: [...types.matchAll(/'([^']+)'/g)].map(([, type]) => type).sort(),
  }));
  const expected = (bucket: string, size: number, extensions: object) => ({ id: bucket, name: bucket, isPublic: "true", size, types: Object.keys(extensions).sort() });
  assert.deepEqual(rows, [
    expected(ISSUER_LOGO_BUCKET, ISSUER_LOGO_MAX_BYTES, ISSUER_LOGO_EXT_BY_TYPE),
    expected(ISSUER_BANNER_BUCKET, ISSUER_BANNER_MAX_BYTES, ISSUER_BANNER_EXT_BY_TYPE),
  ]);
});
