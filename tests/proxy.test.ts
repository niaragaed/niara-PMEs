import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { config, proxy } from "@/proxy";
import { localServer } from "./support/local-server";
import { reset, state } from "./support/state";

const SESSION = "base64-eyJhIjoiYisvPSJ9";
const request = (cookie: string) => new NextRequest("https://site.test/perfil?x=1", { headers: { cookie } });
/** The cookies the page sees: Next forwards the changed request headers under this prefix. */
const forwardedCookie = (response: Response) => response.headers.get("x-middleware-request-cookie");

beforeEach(reset);

test("a session that needs no refresh passes unchanged", async () => {
  const header = `sb-ref-auth-token.0=${SESSION}; sb-ref-auth-token.1=part2; niara_ui_lang=pt`;
  const response = await proxy(request(header));
  assert.deepEqual(
    state.ssrOptions?.cookies.getAll().map(({ name, value }) => [name, value]),
    [["sb-ref-auth-token.0", SESSION], ["sb-ref-auth-token.1", "part2"], ["niara_ui_lang", "pt"]],
  );
  assert.deepEqual(response.headers.getSetCookie(), []);
  assert.equal(response.headers.get("x-middleware-next"), "1");
  assert.equal(forwardedCookie(response), header);
});

test("a refreshed session reaches both the page and the browser, with its options", async () => {
  state.onGetUser = ({ cookies }) =>
    cookies.setAll([
      { name: "sb-ref-auth-token.0", value: "new+/=value", options: { path: "/", maxAge: 100, sameSite: "lax", httpOnly: true, secure: true } },
      { name: "sb-ref-auth-token.1", value: "", options: { path: "/", maxAge: 0 } },
    ]);
  const response = await proxy(request("sb-ref-auth-token.0=old; sb-ref-auth-token.1=old2; niara_ui_lang=pt"));

  assert.equal(response.cookies.get("sb-ref-auth-token.0")?.value, "new+/=value");
  const [first, second, ...rest] = response.headers.getSetCookie();
  assert.deepEqual(rest, []);
  assert.match(first, /^sb-ref-auth-token\.0=new%2B%2F%3Dvalue; Path=\/; .*Max-Age=100; .*Secure; HttpOnly; SameSite=lax$/);
  assert.match(second, /^sb-ref-auth-token\.1=; Path=\/; .*Max-Age=0/);
  assert.equal(forwardedCookie(response), "sb-ref-auth-token.0=new%2B%2F%3Dvalue; sb-ref-auth-token.1=; niara_ui_lang=pt");
});

test("with the real @supabase/ssr: an expired session is refreshed and rewritten, a missing one writes nothing", async (t) => {
  const user = { id: "u1", aud: "authenticated", email: "person@example.com" };
  const session = (access_token: string, expires_in: number) => ({
    access_token, refresh_token: `refresh-${access_token}`, token_type: "bearer", expires_in, expires_at: Math.floor(Date.now() / 1000) + expires_in, user,
  });
  const jwt = (name: string, exp: number) =>
    [{ alg: "HS256", typ: "JWT" }, { sub: "u1", name, exp }, name].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  const now = Math.floor(Date.now() / 1000);
  const [oldToken, newToken] = [jwt("old", now - 10), jwt("new", now + 3600)];
  const auth = await localServer(t, ({ url }) => ({ body: url.startsWith("/auth/v1/token") ? session(newToken, 3600) : user }));
  const previous = process.env.NEXT_PUBLIC_SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = auth.url;
  t.after(() => void (process.env.NEXT_PUBLIC_SUPABASE_URL = previous));
  state.realSsr = true;

  const signedOut = await proxy(request("niara_ui_lang=pt"));
  assert.deepEqual(signedOut.headers.getSetCookie(), []);
  assert.equal(auth.requests.length, 0);

  const cookie = `base64-${Buffer.from(JSON.stringify(session(oldToken, -10))).toString("base64url")}`;
  const response = await proxy(request(`sb-127-auth-token=${cookie}; niara_ui_lang=pt`));
  assert.deepEqual(auth.requests.map(({ url }) => url), ["/auth/v1/token?grant_type=refresh_token", "/auth/v1/user"]);
  assert.equal(JSON.parse(auth.requests[0].body).refresh_token, `refresh-${oldToken}`);
  assert.equal(auth.requests[1].headers.authorization, `Bearer ${newToken}`);

  const written = response.cookies.get("sb-127-auth-token");
  assert.equal(JSON.parse(Buffer.from(written!.value.replace("base64-", ""), "base64url").toString()).access_token, newToken);
  assert.equal(written!.path, "/");
  assert.equal(forwardedCookie(response), `sb-127-auth-token=${written!.value}; niara_ui_lang=pt`);
});

test("the matcher covers every page and API route except the Sepolia reads, and skips static files", () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url, nextConfig: {} });
  const covered = [
    "/", "/entrar", "/entrar?intent=captacao", "/cadastro", "/conta?onboarding=1", "/perfil", "/ativos", "/investir", "/investir/abc",
    "/investir/onchain?rede=solana", "/empresa/ofertas", "/empresa/ofertas/abc/publicar", "/negociar/token-pmes", "/negociar/oferta/abc",
    "/socios", "/api/cron/sync-onchain", "/robots.txt", "/sitemap.xml", "/perfil.pngx", "/_next/data/build/perfil.json",
  ];
  const skipped = ["/api/rpc/sepolia", "/_next/static/chunks/a.js", "/_next/image?url=x", "/favicon.ico", "/niara-pme-logo.png", "/negociar/pmes/x/banner.jpg", "/a.svg", "/a.webp", "/a.gif", "/a.jpeg"];
  assert.deepEqual(covered.filter((url) => !matches(url)), []);
  assert.deepEqual(skipped.filter(matches), []);
});
