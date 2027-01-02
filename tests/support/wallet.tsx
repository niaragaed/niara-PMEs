import type { TestContext } from "node:test";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { connect, disconnect } from "wagmi/actions";
import { POST } from "@/app/api/rpc/sepolia/route";
import { I18nProvider } from "@/lib/i18n/client";
import { config } from "@/lib/web3/config";
import { RPC_PROXY_PATH } from "@/lib/web3/rpcProxyPath";

type Request = { method: string; params?: unknown };
export const SEPOLIA = "0xaa36a7";

/**
 * A wallet like MetaMask, connected to the site. It reads from the RPC at `url`. `onSend` is called with each
 * transaction that it is asked to sign, and returns its hash.
 */
export async function connectedWallet(t: TestContext, account: `0x${string}`, url: string, onSend: (transaction: { to: string; data: `0x${string}` }) => string) {
  const wallet = {
    chainId: SEPOLIA,
    requests: [] as Request[],
    /** Throw here to answer a read with an error, or change `chainId` in the middle of one. */
    onRead: (() => {}) as (request: Request) => void,
    /** What the site read through the wallet. */
    reads: () => wallet.requests.map(({ method }) => method).filter((method) => /^eth_(call|get|blockNumber|gasPrice)/.test(method)),
  };
  const provider = {
    on: () => provider,
    removeListener: () => provider,
    async request({ method, params }: Request): Promise<unknown> {
      wallet.requests.push({ method, params });
      if (method === "eth_chainId") return wallet.chainId;
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account];
      if (method === "eth_sendTransaction") return onSend((params as [{ to: string; data: `0x${string}` }])[0]);
      if (/^wallet_/.test(method)) throw Object.assign(new Error("not supported"), { code: 4200 });
      wallet.onRead({ method, params });
      const answer = await (await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
      return answer.result;
    },
  };
  Object.assign(globalThis, { window: { ethereum: provider, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true }, document: { cookie: "" } });
  await connect(config, { connector: config.connectors[0] });
  t.after(async () => {
    await disconnect(config).catch(() => {});
    for (const name of ["window", "document"]) delete (globalThis as Record<string, unknown>)[name];
  });
  wallet.requests.length = 0;
  return wallet;
}

/** Sends the browser's relative requests to the route, as a browser at `ip` would, with its cookies. */
export function browserAt(t: TestContext, ip: string) {
  const sent: string[] = [];
  let cookie = "";
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    if (input !== RPC_PROXY_PATH) return real(input, init);
    sent.push(String(init?.body));
    const headers = { host: "site.test", origin: "https://site.test", "content-type": "application/json", "x-forwarded-for": ip, cookie };
    const response = await POST(new Request(`https://site.test${RPC_PROXY_PATH}`, { method: "POST", headers, body: String(init?.body) }));
    cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return response;
  });
  return sent;
}

/** What a hook of the site returns when it is rendered with the site's providers. Its callbacks work; its state never changes. */
export function renderHook<T>(hook: () => T): T {
  let result: T | undefined;
  function Probe() {
    result = hook();
    return null;
  }
  renderToString(
    <I18nProvider locale="en">
      <WagmiProvider config={config} reconnectOnMount={false}>
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>
      </WagmiProvider>
    </I18nProvider>,
  );
  return result as T;
}
