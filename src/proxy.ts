// Proxy (Next.js 16 — renamed from "middleware") with @supabase/ssr's official
// pattern: refreshes the auth token on every navigation so Server
// Components/protected routes see the current session via cookie. No
// business logic here — only the session refresh, and the move of the language choice
// to the cookie every Niara product shares (docs/language.md).
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { LANG_COOKIE, OLD_LOCALE_COOKIE, langCookieOptions, parseLocale, visitorHost, type Locale } from "@/lib/i18n/locale";

/**
 * Who chose a language when the cookie was niara_locale keeps the choice. The request changes too,
 * so this page already renders in that language. Returns what the response still has to store.
 */
function moveOldLanguageChoice(request: NextRequest): { hadOld: boolean; choice: Locale | null } {
  const old = request.cookies.get(OLD_LOCALE_COOKIE)?.value;
  if (old === undefined) return { hadOld: false, choice: null };
  const choice = request.cookies.has(LANG_COOKIE) ? null : parseLocale(old);
  request.cookies.delete(OLD_LOCALE_COOKIE);
  if (choice) request.cookies.set(LANG_COOKIE, choice);
  return { hadOld: true, choice };
}

export async function proxy(request: NextRequest) {
  const moved = moveOldLanguageChoice(request);
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Don't add logic between createServerClient and getUser(): getUser()
  // revalidates the token directly against the Supabase server (unlike
  // getSession(), which only reads the cookie) — it's what actually refreshes the session.
  await supabase.auth.getUser();

  // After getUser(), because setAll() above replaces the response. Only when a page is read: on a
  // POST, switchLocale() may be writing the same cookie, and that choice is the newer one.
  if (moved.hadOld && request.method === "GET") {
    if (moved.choice) {
      supabaseResponse.cookies.set(LANG_COOKIE, moved.choice, langCookieOptions(visitorHost(request.headers)));
    }
    supabaseResponse.cookies.set(OLD_LOCALE_COOKIE, "", { path: "/", maxAge: 0 });
  }

  return supabaseResponse;
}

export const config = {
  // The Sepolia reads of the browser (/api/rpc) are frequent and don't use the session.
  matcher: ["/((?!api/rpc/|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
