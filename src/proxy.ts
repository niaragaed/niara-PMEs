// Proxy (Next.js 16 — renamed from "middleware") with @supabase/ssr's official
// pattern: refreshes the auth token on every navigation so Server
// Components/protected routes see the current session via cookie. No
// business logic here — only the session refresh.
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

export async function proxy(request: NextRequest) {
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

  return supabaseResponse;
}

export const config = {
  // The Sepolia reads of the browser (/api/rpc) are frequent and don't use the session.
  matcher: ["/((?!api/rpc/|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
