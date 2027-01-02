// wagmi configuration for the real wallet connection on the /perfil screen. A single network
// (Sepolia, testnet) — the same approach as niara-site (sister repository). Reads go through the site
// itself, which holds the RPC key (siteTransport.ts); transactions go through the visitor's wallet. The
// site's relative address only works in a browser, and nothing reads through this config on the server
// (see serverRpc.ts).
import type { EIP1193Provider } from "viem";
import { cookieStorage, createConfig, createStorage } from "wagmi";
import { sepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";
import { siteTransport } from "./siteTransport";

/** The provider of the wallet that is connected to the site on Sepolia, or null. */
async function connectedWallet(): Promise<EIP1193Provider | null> {
  const { status, current, connections } = config.state;
  const connection = status === "connected" && current ? connections.get(current) : undefined;
  if (connection?.chainId !== sepolia.id) return null;
  return ((await connection.connector.getProvider()) as EIP1193Provider | undefined) ?? null;
}

export const config = createConfig({
  chains: [sepolia],
  connectors: [injected()],
  storage: createStorage({ storage: cookieStorage }),
  ssr: true,
  transports: {
    [sepolia.id]: siteTransport(connectedWallet),
  },
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
