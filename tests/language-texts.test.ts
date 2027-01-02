import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { LOCALES, type Locale } from "@/lib/i18n/locale";
import idl from "@/lib/solana/idl/niara_pmes_solana.json";
import { DEMO, demoTexts, entries, isCode, textsIn, wordsOf } from "./support/vocabulary";

// Every visible text exists in English and in Portuguese. tests/language-pages.test.ts reads the pages.

test("every key of the dictionaries exists in both languages, with a text", () => {
  const paths = (locale: Locale) => entries(dictionaries[locale]).map(({ path }) => path).sort();
  assert.deepEqual(paths("pt"), paths("en"));
  for (const locale of LOCALES) {
    const empty = entries(dictionaries[locale]).filter((entry) => !isCode(entry)).filter(({ value }) => typeof value !== "string" || value.trim() === "");
    assert.deepEqual(empty.map(({ path }) => path), [".investOnChain.invest.status.idle"], locale);
  }
});

test("every demo text is written in both languages", () => {
  const halves = (node: unknown, path: string): string[] => {
    if (node === null || typeof node !== "object") return [];
    const keys = LOCALES.filter((locale) => locale in node);
    if (keys.length > 0) return keys.every((key) => String((node as Record<string, unknown>)[key]).trim() !== "") && keys.length === 2 ? [] : [path];
    return Object.entries(node).flatMap(([key, value]) => halves(value, `${path}.${key}`));
  };
  assert.deepEqual(halves(DEMO, "demo"), []);
  assert.ok(demoTexts(DEMO, "en").length > 50);
});

// The words of 3 letters or more that are in both dictionaries: the same in the two languages, names, or terms
// that Portuguese speakers use in English. When this test finds another one, translate it; add it here only
// if it really is one of those.
const SHARED = new Set(
  `admin agro alt auto avatar banner base blockchain bps brasília bytes cap capital chain checklist classes
   complete crowdfunding data demo design devnet digital dividend email english escrow ethereum etherscan
   exchange explorer false faucet final for gas google grotesk hash hashes ink inter interface link login logo
   mainnet menu military name niara off onboarding online original payout peach peer phantom pmes português
   prazo real register release res salmon script sepolia site solana solidity space status supabase surface
   symbol table testnet time token tokens total true use via yield zero`.split(/\s+/),
);

test("no English word is left in the Portuguese dictionary", () => {
  const english = new Set(textsIn("en").flatMap(wordsOf));
  const shared = [...new Set(textsIn("pt").flatMap(wordsOf))].filter((word) => word.length > 2 && english.has(word)).sort();
  assert.deepEqual(shared.filter((word) => !SHARED.has(word)), []);
  assert.deepEqual([...SHARED].filter((word) => !shared.includes(word)), [], "no longer needed");
});

test("every error of the Solana program has a text in both languages", () => {
  for (const locale of LOCALES) {
    const custom: Record<string, string> = dictionaries[locale].chainErrors.solana.custom;
    assert.deepEqual(idl.errors.map(({ name }) => name).filter((name) => !custom[name]), [], locale);
  }
});

// --- Texts written in the code instead of the dictionaries ---

/** Names, units and symbols that are the same in both languages. */
const NAMES = /^(?:Niara(?: PMEs)?|· PMEs|— logo|mBRL|MockBRL|SOL|ETH|CVM|R\$|API|Etherscan|MetaMask|Phantom|Google)$/;
const SPOKEN = new Set(["aria-label", "aria-description", "aria-valuetext", "title", "alt", "placeholder", "label", "description", "hint", "subtitle"]);

/** The texts a .tsx file shows without asking a dictionary. */
function hardCoded(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const report = (node: ts.Node, text: string) => {
    const value = text.replace(/\s+/g, " ").trim();
    if (/\p{L}{2}/u.test(value) && !NAMES.test(value)) found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${value}`);
  };
  /** What an expression can evaluate to: both sides of a condition, the pieces of a template. */
  const shown = (node: ts.Expression | undefined): void => {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) report(node, node.text);
    else if (ts.isTemplateExpression(node)) [node.head, ...node.templateSpans.map(({ literal }) => literal)].forEach((piece) => report(piece, piece.text));
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(shown);
    else if (ts.isBinaryExpression(node)) [node.left, node.right].forEach((side) => (/^(?:\|\||&&|\?\?|\+)$/.test(node.operatorToken.getText()) ? shown(side) : undefined));
    else if (ts.isParenthesizedExpression(node)) shown(node.expression);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) report(node, node.text);
    else if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) shown(node.expression);
    else if (ts.isJsxAttribute(node) && SPOKEN.has(node.name.getText()) && node.initializer) {
      if (ts.isStringLiteral(node.initializer)) report(node, node.initializer.text);
      else if (ts.isJsxExpression(node.initializer)) shown(node.initializer.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

test("no component has a text of its own", () => {
  const example = `<p title="Close" alt={ok ? "Photo" : t.photo}>Hello {name} {ok && "Yes"} {\`\${n} items\`} {t.text} <b className="card" id="main">mBRL</b></p>`;
  assert.deepEqual(hardCoded("x.tsx", example).map((line) => line.replace("x.tsx:1 ", "")), ["Close", "Photo", "Hello", "Yes", "items"]);

  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".tsx"));
  assert.ok(files.length > 80);
  // The styleguide shows the names of the design tokens, and the diagnosis those of the contracts' functions.
  const names = { "app/styleguide/page.tsx": /^(?:(?:sm|md|lg) · \d+px|full)$/, "components/empresa/OnChainDiagnostics.tsx": /^(?:[a-zA-Z]+|NEXT_PUBLIC_\w+|Token — PSILVA \()$/ };
  const found = files.flatMap((path) => {
    const file = path.replaceAll("\\", "/");
    const name = names[file as keyof typeof names];
    return hardCoded(file, readFileSync(`src/${file}`, "utf8")).filter((line) => !name?.test(line.slice(line.indexOf(" ") + 1)));
  });
  assert.deepEqual(found, []);
});
