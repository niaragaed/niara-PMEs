// One module standing in for next/headers, next/cache, next/navigation, next/font/google, every .css file,
// server-only and both Supabase packages (see hooks.mjs). The state lives on globalThis.__testState, set by tests/support/state.ts.
import { createServerClient as realCreateServerClient } from "@supabase/ssr";

const state = (globalThis.__testState ??= {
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

class RedirectError extends Error {
  constructor(url) {
    super(`NEXT_REDIRECT ${url}`);
    this.redirectUrl = url;
  }
}

/** A chainable, awaitable query: records the call and answers from state.rows[table]. */
function query(table) {
  const call = { table, op: "select", filters: [], values: undefined };
  const rows = () => (state.rows[table] ?? []).filter((row) => call.filters.every(([k, v]) => row[k] === v));
  const result = (data) => {
    state.calls.push(call);
    return Promise.resolve({ data, error: null });
  };
  const builder = {
    select: () => builder,
    order: () => builder,
    in: () => builder,
    not: () => builder,
    range: (from, to) => ((call.range = [from, to + 1]), builder),
    abortSignal: () => builder,
    returns: () => builder,
    eq: (column, value) => (call.filters.push([column, value]), builder),
    insert: (values) => ((call.op = "insert"), (call.values = values), builder),
    update: (values) => ((call.op = "update"), (call.values = values), builder),
    upsert: (values) => ((call.op = "upsert"), (call.values = values), builder),
    maybeSingle: () => result(rows()[0] ?? null),
    single: () => result(rows()[0] ?? null),
    then: (resolve, reject) => result(rows().slice(...(call.range ?? []))).then(resolve, reject),
  };
  return builder;
}

const credentials = async (name, values) => {
  state.calls.push({ table: `auth:${name}`, op: "auth", filters: [], values });
  return { data: {}, error: null };
};

function supabase(kind) {
  return {
    auth: {
      getUser: async () => {
        await state.onGetUser?.(state.ssrOptions);
        return { data: { user: state.user }, error: null };
      },
      signUp: (values) => credentials("signUp", values),
      signInWithPassword: (values) => credentials("signInWithPassword", values),
    },
    from: (table) => {
      if (kind !== "admin") throw new Error("tests: only the admin client may read tables");
      return query(table);
    },
    rpc: async (name, values) => {
      state.calls.push({ table: `rpc:${name}`, op: "rpc", filters: [], values });
      return { data: null, error: null };
    },
    storage: {
      from: (bucket) => {
        state.calls.push({ table: `storage:${bucket}`, op: "storage", filters: [] });
        return {
          upload: async () => ({ error: null }),
          remove: async () => ({ error: null }),
          info: async () => ({ data: null, error: null }),
          list: async () => ({ data: [], error: null }),
        };
      },
    },
  };
}

// @supabase/ssr
export function createServerClient(url, key, options) {
  // tests/proxy.test.ts runs the real library against a local auth server.
  if (state.realSsr) return realCreateServerClient(url, key, options);
  state.ssrOptions = options;
  return supabase("session");
}
export const createBrowserClient = () => supabase("session");

// @supabase/supabase-js
export const createClient = () => state.admin ?? supabase("admin");

// next/headers
export const cookies = async () => ({
  get: (name) => state.cookies.find((cookie) => cookie.name === name),
  getAll: () => state.cookies,
  set: (name, value, options) => state.setCookies.push({ name, value, options }),
  delete: (name) => state.setCookies.push({ name, value: "", options: { path: "/", maxAge: 0 } }),
});
/** The browser of every test is Portuguese: the site is in English anyway until the person chooses. */
export const headers = async () => new Headers({ host: "test.local", "accept-language": "pt-BR,pt;q=0.9", ...state.headers });

// next/cache
export const revalidatePath = () => {};
/** Like the real one: results go through JSON, and an expired one is still returned while it is read again. */
export const unstable_cache = (read, keyParts, { revalidate }) => async (...args) => {
  const key = JSON.stringify([keyParts, args]);
  const refresh = async () => {
    const result = await read(...args);
    state.cache.set(key, { body: JSON.stringify(result), at: Date.now() });
    return result;
  };
  const entry = state.cache.get(key);
  if (!entry) return refresh();
  if (Date.now() - entry.at > revalidate * 1000) refresh().catch(() => {});
  return JSON.parse(entry.body);
};

// next/navigation
export const useRouter = () => ({ push: () => {}, refresh: () => {} });
export const usePathname = () => "/";
export function notFound() {
  throw new Error("NEXT_NOT_FOUND");
}
export function unstable_rethrow(error) {
  if (error instanceof RedirectError) throw error;
}
export function redirect(url) {
  throw new RedirectError(url);
}

// next/font/google
export const Inter = () => ({ variable: "" });
export const Space_Grotesk = Inter;
