import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { cases, NOW } from "./support/validation-cases";

const FIXTURE = "tests/fixtures/zod-4.4.3-verdicts.json";
type Verdict = { accepted: boolean; detail: unknown };

// RECORD_VERDICTS=1 writes the fixture instead of checking it. The first recording was with zod 4.4.3,
// before the upgrade; the inputs whose answer changed on purpose since then were recorded again.
// Record it only for a schema change, and never to make a zod upgrade pass.
const recording = process.env.RECORD_VERDICTS === "1";
const recorded: Record<string, Verdict> = recording ? {} : JSON.parse(readFileSync(FIXTURE, "utf8"));

test("each schema accepts and rejects what it should, as recorded", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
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
