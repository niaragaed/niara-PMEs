import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, test } from "node:test";
import { utils } from "@anchor-lang/core";
import { prepareSolanaLink, saveSolanaWallet } from "@/app/perfil/solana-actions";
import { formatters } from "@/lib/format";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { LOCALES } from "@/lib/i18n/locale";
import { readMessage, storeMessage } from "@/lib/i18n/stored";
import { convertBirthDate, isValidBirthDate, maskBirthDate } from "@/lib/masks";
import { centsToReais, convertMoneyText, reaisToCents } from "@/lib/money";
import { reset, signInAs, state, writes } from "./support/state";

beforeEach(reset);

const [en, pt] = [formatters("en"), formatters("pt")];
const plain = (text: string) => text.replace(/\u00a0/g, " ");

test("numbers, money and dates are written in the language of the site", () => {
  const moment = "2026-07-20T01:30:00Z"; // still the 19th in Brasília
  const wei = BigInt("1234567890000000000000");
  const all = (format: typeof en) => [
    format.formatBRL(5_000_000), format.formatSignedBRL(-12.5), format.formatNumber(1234.5), format.formatDecimal(1234.5), format.formatPercent(12.345),
    format.formatSignedPercent(-3.2), format.formatDate(moment), format.formatDateTime(moment), format.formatToken(wei, 18, "mBRL"),
    format.formatEth(BigInt("4200000000000000")), format.formatDeadline(BigInt(Date.parse(moment) / 1000)),
  ].map(plain);
  assert.deepEqual(all(en), ["R$5,000,000.00", "-R$12.50", "1,234.5", "1,234.50", "12.35%", "-3.20%", "Jul 19, 2026", "Jul 19, 2026, 10:30 PM", "1,234.57 mBRL", "0.0042 ETH", "Jul 19, 2026, 10:30 PM (GMT-3)"]);
  assert.deepEqual(all(pt), ["R$ 5.000.000,00", "-R$ 12,50", "1.234,5", "1.234,50", "12,35%", "-3,20%", "19/07/2026", "19/07/2026, 22:30", "1.234,57 mBRL", "0,0042 ETH", "19/07/2026, 22:30 (GMT-3)"]);
});

test("an amount typed in one format is never read as another amount in the other language", () => {
  // Every text of up to 7 characters of these: all the ways to group and cut a number.
  const alphabet = ["1", "0", ".", ","];
  let texts = [""];
  let inBoth = 0;
  for (let length = 1; length <= 7; length++) {
    texts = texts.flatMap((text) => alphabet.map((character) => text + character));
    for (const text of texts) {
      const [a, b] = [reaisToCents(text, "en"), reaisToCents(text, "pt")];
      if (a === null || b === null) continue;
      inBoth++;
      assert.equal(a, b, text);
    }
  }
  assert.ok(inBoth > 100);
  assert.deepEqual([reaisToCents("1.500", "en"), reaisToCents("1.500", "pt"), reaisToCents("1,500", "en"), reaisToCents("1,500", "pt")], [null, BigInt(150_000), BigInt(150_000), null]);
});

test("switching the language keeps the amount and the date that were typed", () => {
  for (const cents of [0, 1, 99, 100, 123_456, 500_000_000, 999_999_999_999].map(BigInt)) {
    for (const [from, to] of [["en", "pt"], ["pt", "en"]] as const) {
      const typed = centsToReais(cents, from);
      assert.equal(reaisToCents(typed, from), cents);
      assert.equal(reaisToCents(convertMoneyText(typed, from, to), to), cents);
      assert.equal(convertMoneyText(convertMoneyText(typed, from, to), to, from), typed);
    }
  }
  assert.deepEqual(["100", "", "abc", "1.5.0"].map((text) => convertMoneyText(text, "pt", "en")), ["100", "", "abc", "1.5.0"]);

  assert.deepEqual([maskBirthDate("19901231", "en"), maskBirthDate("31121990", "pt")], ["1990-12-31", "31/12/1990"]);
  assert.deepEqual([convertBirthDate("1990-12-31", "en", "pt"), convertBirthDate("31/12/1990", "pt", "en"), convertBirthDate("31/12", "pt", "en")], ["31/12/1990", "1990-12-31", ""]);
  assert.deepEqual([isValidBirthDate("31/12/1990", "en"), isValidBirthDate("1990-12-31", "pt"), isValidBirthDate("1990-02-30", "en")], [false, false, false]);
});

test("a reason stored by one person is read by another in their language", () => {
  const stored = storeMessage((dict, format) => dict.serverErrors.publication.diffHardCap(format.formatBRL(1500), format.formatBRL(1000)));
  for (const locale of LOCALES) {
    const money = formatters(locale).formatBRL;
    assert.equal(readMessage(stored, locale), dictionaries[locale].serverErrors.publication.diffHardCap(money(1500), money(1000)));
  }
  assert.notEqual(readMessage(stored, "en"), readMessage(stored, "pt"));
  for (const before of [null, "Motivo antigo", "{broken", '{"en":1}']) assert.equal(readMessage(before, "en"), before);
});

test("the message that Phantom signs is in the person's language, and a switch before saving doesn't break it", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const address = utils.bytes.bs58.encode(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  const signed = (message: string) => utils.bytes.bs58.encode(sign(null, Buffer.from(message), createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }))));
  const speak = (value: string) => void (state.cookies = [{ name: "niara_ui_lang", value }]);
  for (const [first, then, words] of [["en", "pt", "wants to link"], ["pt", "en", "quer vincular"], ["en", "en", "wants to link"]]) {
    signInAs("issuer");
    speak(first);
    const prepared = await prepareSolanaLink(address);
    assert.ok(prepared.status === "success" && prepared.message.includes(words));
    speak(then);
    const changed = prepared.message.replace(words, "asks to link");
    assert.equal((await saveSolanaWallet({ address, message: changed, signature: signed(changed) })).status, "error");
    assert.deepEqual(writes(), []);
    assert.equal((await saveSolanaWallet({ address, message: prepared.message, signature: signed(prepared.message) })).status, "success");
    assert.deepEqual(writes().map(({ values }) => values), [{ solana_wallet_address: address }]);
  }
});
