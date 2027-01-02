import { custom, type EIP1193Provider, http, type HttpTransport } from "viem";
import { sepolia } from "wagmi/chains";
import { MAX_RPC_BATCH, READS_USED_UP, RPC_PROXY_PATH } from "./rpcProxyPath";

// How the browser reads Sepolia: through the site, which holds the RPC key. When the site has no more
// reads of a visitor's own data today, the same read goes to the visitor's wallet instead, so somebody
// with a connected wallet still sees their position and can invest.
//
// That weakens no check. The wallet already decides what its owner sees and signs, its answer only
// reaches that person's own page, and every check that protects somebody else is in the contracts or on
// the server, which reads through its own RPC. What could go wrong is the network: the same address can
// exist on another one. So the wallet must say that it is on Sepolia both before and after it answers.
// None of the methods that get here can ask for a signature: the site answers only reads with this code.

/** As long as what the site shares can be older than the visitor's own transaction. */
const OWN_TRANSACTION_MS = 15_000;

const isUsedUp = (error: unknown): boolean =>
  typeof error === "object" && error !== null && ((error as { code?: unknown }).code === READS_USED_UP || isUsedUp((error as { cause?: unknown }).cause));

/** `connectedWallet` gives the provider of the wallet that is connected on Sepolia, or null. */
export function siteTransport(connectedWallet: () => Promise<EIP1193Provider | null>): HttpTransport {
  return (parameters) => {
    const site = http(RPC_PROXY_PATH, { batch: { batchSize: MAX_RPC_BATCH } })(parameters);

    /** Until when this visitor's reads ask the wallet first: the site doesn't know of their transaction. */
    let walletFirstUntil = 0;
    const throughWallet = (provider: EIP1193Provider, unavailable: unknown) =>
      custom(
        {
          async request({ method, params }: { method: string; params?: unknown }) {
            const ask = (body: { method: string; params?: unknown }) => provider.request(body as Parameters<EIP1193Provider["request"]>[0]) as Promise<unknown>;
            const onSepolia = async () => Number(await ask({ method: "eth_chainId" })) === sepolia.id;
            if (!(await onSepolia())) throw unavailable;
            const answer = await ask({ method, params });
            if (!(await onSepolia())) throw unavailable;
            if (method === "eth_getTransactionReceipt" && answer) walletFirstUntil = Date.now() + OWN_TRANSACTION_MS;
            return answer;
          },
        },
        { retryCount: 0 },
      )(parameters);

    const request = (async (args, options) => {
      if (args.method === "eth_call" && Date.now() < walletFirstUntil) {
        const wallet = await connectedWallet();
        try {
          if (wallet) return await throughWallet(wallet, new Error("the wallet left Sepolia")).request(args, options);
        } catch {
          // The site answers, or says that it can't and then the wallet's own error is the one that counts.
        }
      }
      try {
        return await site.request(args, options);
      } catch (error) {
        const wallet = isUsedUp(error) ? await connectedWallet() : null;
        if (!wallet) throw error;
        return throughWallet(wallet, error).request(args, options);
      }
    }) as typeof site.request;
    return { ...site, request };
  };
}
