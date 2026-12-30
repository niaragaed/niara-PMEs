import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { redactRpc, safeErrorText } from "@/lib/web3/serverRpc";

// redactRpc() has two layers. Most errors hold the whole RPC URL, which either one removes, so a test with
// such an error passes with one of them broken. Each text below is one that only its own layer can clean.

const KEY = "SERVER-RPC-KEY-0123456789";
beforeEach(() => {
  process.env.SEPOLIA_RPC_URL = `https://rpc.provider.test/v2/${KEY}?token=QUERY-KEY-0123456789`;
});

test("layer 1, by shape: an address that isn't the configured one is removed", () => {
  for (const [text, expected] of [
    ["moved to https://other.test/v2/OTHER-KEY-0123456789 now", "moved to [url] now"],
    ["socket wss://other.test/v2/OTHER-KEY-0123456789", "socket [url]"],
    ['{"url":"HTTP://user:OTHER-KEY@10.0.0.1:8545/"}', '{"url":"[url]"}'],
  ]) {
    assert.equal(redactRpc(text), expected);
    assert.equal(safeErrorText(new Error(text)), expected);
  }
});

test("layer 2, by value: the host and the keys are removed without an address around them", () => {
  for (const [text, expected] of [
    [`key ${KEY} is disabled`, "key [rpc] is disabled"],
    ["token QUERY-KEY-0123456789 expired", "token [rpc] expired"],
    ["getaddrinfo ENOTFOUND rpc.provider.test", "getaddrinfo ENOTFOUND [rpc]"],
    [`POST rpc.provider.test/v2/${KEY}`, "POST [rpc]/v2/[rpc]"],
  ]) {
    assert.equal(redactRpc(text), expected);
    assert.equal(safeErrorText(new Error(text)), expected);
  }
});
