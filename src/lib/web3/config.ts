// wagmi configuration for the real wallet connection on the /perfil screen. A single network
// (Sepolia, testnet) — the same approach as niara-site (sister repository). Reads go through the site
// itself, which holds the RPC key; transactions go through the visitor's wallet. The relative address
// only works in a browser, and nothing reads through this config on the server (see serverRpc.ts).
import { cookieStorage, createConfig, createStorage, http } from "wagmi";
import { sepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";
import { MAX_RPC_BATCH, RPC_PROXY_PATH } from "./rpcProxyPath";

export const config = createConfig({
  chains: [sepolia],
  connectors: [injected()],
  storage: createStorage({ storage: cookieStorage }),
  ssr: true,
  transports: {
    [sepolia.id]: http(RPC_PROXY_PATH, { batch: { batchSize: MAX_RPC_BATCH } }),
  },
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
