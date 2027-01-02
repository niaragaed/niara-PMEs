// The browser's Sepolia RPC: the site itself (src/app/api/rpc/sepolia/route.ts), which adds the key on
// the server. In its own file because both sides need these values.
export const RPC_PROXY_PATH = "/api/rpc/sepolia";

/** The most calls in one request. wagmi joins the reads of one moment into batches of this size. */
export const MAX_RPC_BATCH = 20;

/**
 * The JSON-RPC error code for "no more reads of this kind today", sent with HTTP 200: viem doesn't try an
 * unknown code again, and would repeat any HTTP error that could pass. siteTransport.ts looks for it, and
 * then asks the visitor's own wallet.
 */
export const READS_USED_UP = -32097;
