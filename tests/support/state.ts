export type RecordedCall = {
  table: string;
  op: "select" | "insert" | "update" | "upsert" | "rpc" | "storage" | "auth";
  filters: [string, unknown][];
  values?: Record<string, unknown>;
};
type Cookie = { name: string; value: string };
export type CookieToSet = Cookie & { options: Record<string, unknown> };
export type SsrOptions = {
  cookies: { getAll: () => Cookie[]; setAll: (cookies: CookieToSet[]) => void };
};

type State = {
  user: { id: string; email?: string } | null;
  rows: Record<string, Record<string, unknown>[]>;
  calls: RecordedCall[];
  cookies: Cookie[];
  setCookies: CookieToSet[];
  /** Added to the request headers that next/headers returns. */
  headers: Record<string, string>;
  ssrOptions: SsrOptions | null;
  onGetUser: ((options: SsrOptions) => void) | null;
  realSsr: boolean;
  /** Replaces the in-memory admin client, e.g. with one over a real Postgres (support/database.ts). */
  admin: unknown;
  /** What unstable_cache holds, shared by every server instance. */
  cache: Map<string, unknown>;
};

const empty = (): State => ({
  user: null,
  rows: {},
  calls: [],
  cookies: [],
  setCookies: [],
  headers: {},
  ssrOptions: null,
  onGetUser: null,
  realSsr: false,
  admin: null,
  cache: new Map(),
});

const holder = globalThis as unknown as { __testState?: State };

/** The state behind the Supabase and Next.js stubs (tests/support/stubs.mjs). */
export const state: State = (holder.__testState ??= empty());

export function reset(): void {
  Object.assign(state, empty());
}

export const USER_ID = "11111111-1111-4111-8111-111111111111";
export const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
export const OFFERING_ID = "3c3d3e3f-3333-4333-8333-333333333333";

export function signInAs(role: "investor" | "issuer" | null): void {
  reset();
  state.user = { id: USER_ID, email: "person@example.com" };
  if (role) state.rows[role === "investor" ? "investors" : "issuers"] = [{ id: ACCOUNT_ID, user_id: USER_ID }];
}

/** Runs an action and returns its result, or the URL it redirected to. */
export async function outcome(run: () => Promise<unknown>): Promise<{ result?: unknown; redirect?: string }> {
  try {
    return { result: await run() };
  } catch (error) {
    const url = (error as { redirectUrl?: string }).redirectUrl;
    if (url === undefined) throw error;
    return { redirect: url };
  }
}

export const writes = () => state.calls.filter((call) => call.op !== "select");
