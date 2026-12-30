// The browser's Sepolia RPC: the site itself (src/app/api/rpc/sepolia/route.ts), which adds the key on
// the server. In its own file because both sides need these two values.
export const RPC_PROXY_PATH = "/api/rpc/sepolia";

/** The most calls in one request. wagmi joins the reads of one moment into batches of this size. */
export const MAX_RPC_BATCH = 20;
