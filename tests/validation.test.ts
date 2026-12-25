import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { cases } from "./support/validation-cases";

const FIXTURE = "tests/fixtures/zod-4.4.3-verdicts.json";
type Verdict = { accepted: boolean; detail: unknown };

// RECORD_VERDICTS=1 writes the fixture instead of checking it. It was recorded with zod 4.4.3, before
// the upgrade: record it again only for a schema change, never to make a zod upgrade pass.
const recording = process.env.RECORD_VERDICTS === "1";
const recorded: Record<string, Verdict> = recording ? {} : JSON.parse(readFileSync(FIXTURE, "utf8"));

// The one difference in zod 4.6.7: the text for Infinity. It is still rejected.
const infinity = recorded["createOffering: additionalLotPct = Infinity"];
if (infinity) {
  recorded["createOffering: additionalLotPct = Infinity"] = JSON.parse(
    JSON.stringify(infinity).replace("expected number, received number", "expected number, received Infinity"),
  );
}

test("each schema accepts and rejects what it should, with the verdicts recorded with zod 4.4.3", async (t) => {
  t.mock.method(console, "error", () => {});
  const names = cases.map(({ name }) => name);
  assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), [], "duplicate case names");
  const wrong: string[] = [];
  const now: Record<string, Verdict> = {};
  for (const { name, accepted, run } of cases) {
    const verdict = await run();
    if (verdict.accepted !== accepted) wrong.push(`${name}: expected ${accepted ? "accepted" : "rejected"}, got ${JSON.stringify(verdict)}`);
    now[name] = verdict;
  }
  assert.deepEqual(wrong, []);
  if (recording) writeFileSync(FIXTURE, `${JSON.stringify(now, null, 1)}\n`);
  else assert.deepEqual(now, recorded);
  t.diagnostic(`${cases.length} cases`);
});
