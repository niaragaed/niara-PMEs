import type { TestContext } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, erc20Abi, type Abi, type AbiEvent, multicall3Abi } from "viem";
import { ofertaCaptacaoAbi } from "@/lib/web3/abis/ofertaCaptacao";
import { localServer } from "./local-server";

export const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
export const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const hex = (n: number) => `0x${n.toString(16)}`;

export type MockLog = { offering: string; block: number; tx: `0x${string}`; index: number; event?: string; args?: Record<string, unknown> };
/** What a contract answers: one value per function, or a function of its arguments. */
export type Contract = Record<string, unknown>;
type Failure = { status?: number; headers?: Record<string, string>; code?: number; message?: string; data?: string };
type Call = { method: string; params: unknown[] };

// What Alchemy answered in production on the Free plan.
export const FREE_PLAN_ERROR: Failure = {
  status: 400,
  code: -32600,
  message: "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x1, 0xa].",
};

/** A Sepolia RPC on 127.0.0.1 whose state the test can change at any time. */
export async function mockChain(t: TestContext, initial: { head: number; finalized: number; deployed: Record<string, number>; logs?: MockLog[]; contracts?: Record<string, Contract> }) {
  const chain = {
    ...initial,
    logs: initial.logs ?? [],
    /** By lowercase address. An unknown contract or function reverts. */
    contracts: initial.contracts ?? {},
    /** Transaction hash -> its block. */
    mined: {} as Record<string, number>,
    /** The most blocks one eth_getLogs may ask for. */
    maxRange: Infinity,
    rangeError: FREE_PLAN_ERROR,
    /** Blocks whose hash changed, as after a reorg. */
    reorged: new Set<number>(),
    /** Return a failure to refuse a call. */
    refuse: (() => undefined) as (call: Call) => Failure | undefined,
    calls: [] as Call[],
    /** Every range that eth_getLogs answered. */
    read: [] as { offerings: string[]; from: number; to: number }[],
  };

  const blockHash = (block: number) => hash((chain.reorged.has(block) ? 2 : 1) * 1_000_000_000 + block);
  const encode = (log: MockLog) => {
    const name = log.event ?? "Aporte";
    const abi = ofertaCaptacaoAbi.find((item) => item.type === "event" && item.name === name) as AbiEvent;
    const amount = BigInt("100000000000000000000");
    // Every unsigned number of the event is 100 mBRL and every address the same wallet, unless the test says otherwise.
    const args: Record<string, unknown> = {
      ...Object.fromEntries(abi.inputs.map((input) => [input.name, input.type === "address" ? address(0xbeef) : input.type === "uint8" ? 1 : amount])),
      ...log.args,
    };
    const plain = abi.inputs.filter((input) => !input.indexed);
    return {
      address: log.offering, topics: encodeEventTopics({ abi: [abi], eventName: name, args }),
      data: encodeAbiParameters(plain, plain.map((input) => args[input.name!])),
      blockNumber: hex(log.block), blockHash: blockHash(log.block), transactionHash: log.tx, transactionIndex: "0x0", logIndex: hex(log.index), removed: false,
    };
  };

  const CONTRACT_ABI = [...ofertaCaptacaoAbi, ...erc20Abi] as unknown as Abi;
  function callContract(to: string, data: `0x${string}`): `0x${string}` {
    if (to.toLowerCase() === MULTICALL3) {
      // getBlockNumber(), which viem's ABI doesn't have.
      if (data === "0x42cbb15c") return hash(chain.head);
      const call = decodeFunctionData({ abi: multicall3Abi, data });
      if (call.functionName === "getEthBalance") return hash(5);
      const [calls] = call.args as unknown as [{ target: string; callData: `0x${string}` }[]];
      const results = calls.map(({ target, callData }) => {
        try {
          return { success: true, returnData: callContract(target, callData) };
        } catch {
          return { success: false, returnData: "0x" as const };
        }
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    }
    const { functionName, args = [] } = decodeFunctionData({ abi: CONTRACT_ABI, data });
    const value = chain.contracts[to.toLowerCase()]?.[functionName];
    if (value === undefined) throw new Error("execution reverted");
    return encodeFunctionResult({ abi: CONTRACT_ABI, functionName, result: typeof value === "function" ? value(...args) : value });
  }

  function answer({ method, params }: Call): unknown {
    if (method === "eth_blockNumber") return hex(chain.head);
    if (method === "eth_gasPrice") return hex(1_000_000_000);
    if (method === "eth_getTransactionReceipt") {
      const block = chain.mined[params[0] as string];
      return block === undefined ? null : { transactionHash: params[0], blockNumber: hex(block), blockHash: blockHash(block), status: "0x1", logs: [], transactionIndex: "0x0", gasUsed: "0x1", cumulativeGasUsed: "0x1", type: "0x2" };
    }
    if (method === "eth_getTransactionByHash") {
      const block = chain.mined[params[0] as string];
      const where = block === undefined ? { blockNumber: null, blockHash: null, transactionIndex: null } : { blockNumber: hex(block), blockHash: blockHash(block), transactionIndex: "0x0" };
      return { hash: params[0], from: address(0xbeef), to: address(0xbeef), nonce: "0x1", value: "0x0", input: "0x", gas: "0x1", type: "0x2", ...where };
    }
    if (method === "eth_getBlockByNumber") {
      const number = params[0] === "finalized" ? chain.finalized : Number(params[0]);
      return { number: hex(number), hash: blockHash(number), timestamp: hex(1_700_000_000 + number), transactions: [], gasLimit: "0x1", gasUsed: "0x0", difficulty: "0x0", size: "0x1" };
    }
    if (method === "eth_call") {
      const { to, data } = params[0] as { to: string; data: `0x${string}` };
      return callContract(to, data);
    }
    if (method === "eth_getCode") {
      const block = params[1] === "latest" ? chain.head : Number(params[1]);
      return block >= (chain.deployed[params[0] as string] ?? Infinity) ? "0x6001" : "0x";
    }
    if (method === "eth_getLogs") {
      const filter = params[0] as { address: string[]; fromBlock: string; toBlock: string };
      const [from, to] = [Number(filter.fromBlock), Number(filter.toBlock)];
      const offerings = filter.address.map((a) => a.toLowerCase());
      chain.read.push({ offerings, from, to });
      return chain.logs.filter((log) => offerings.includes(log.offering) && log.block >= from && log.block <= to).map(encode);
    }
    throw new Error(`no mock for ${method}`);
  }

  function reply({ id, ...call }: Call & { id: number }) {
    chain.calls.push(call);
    let failure = chain.refuse(call);
    if (!failure && call.method === "eth_getLogs") {
      const { fromBlock, toBlock } = call.params[0] as { fromBlock: string; toBlock: string };
      if (Number(toBlock) - Number(fromBlock) + 1 > chain.maxRange) failure = chain.rangeError;
    }
    if (!failure) return { body: { jsonrpc: "2.0", id, result: answer(call) } };
    const { status, headers, code = status, message = "refused", data } = failure;
    return { status, headers, body: { jsonrpc: "2.0", id, error: { code, message, data } } };
  }

  const server = await localServer(t, ({ body }) => {
    const request = JSON.parse(body);
    return Array.isArray(request) ? { body: request.map((call) => reply(call).body) } : reply(request);
  });

  return Object.assign(chain, {
    url: `${server.url}/v2/SECRET-RPC-KEY-0123456789`,
    /** The ranges read for one offering, joined; throws if a block was read twice or skipped. */
    coverage(offering: string) {
      const ranges = chain.read.filter((read) => read.offerings.includes(offering)).sort((a, b) => a.from - b.from);
      ranges.forEach((range, i) => {
        if (i > 0 && range.from !== ranges[i - 1].to + 1) throw new Error(`blocks ${ranges[i - 1].from}-${ranges[i - 1].to} are followed by ${range.from}-${range.to}`);
      });
      return ranges.length === 0 ? null : [ranges[0].from, ranges[ranges.length - 1].to];
    },
  });
}
