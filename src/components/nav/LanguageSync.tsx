"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "@/lib/i18n/client";
import { localeFromDocumentCookie } from "@/lib/i18n/locale";

/**
 * The language can change in another tab, or in another Niara product. When the person comes back
 * to this page, it renders again if the cookie no longer matches what is on the screen.
 */
export function LanguageSync() {
  const router = useRouter();
  const rendered = useLocale();

  useEffect(() => {
    function check() {
      if (document.visibilityState === "visible" && localeFromDocumentCookie(document.cookie) !== rendered) {
        router.refresh();
      }
    }
    document.addEventListener("visibilitychange", check);
    // Back/forward can show a page kept from before the change.
    window.addEventListener("pageshow", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
    };
  }, [router, rendered]);

  return null;
}
