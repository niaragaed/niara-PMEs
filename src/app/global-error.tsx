"use client";

import { useEffect, useSyncExternalStore } from "react";
import { MessagePage } from "@/components/ui/MessagePage";
import { dictionaries } from "@/lib/i18n/dictionaries";
import { DEFAULT_LOCALE, htmlLang, localeFromDocumentCookie } from "@/lib/i18n/locale";
import "./globals.css";

const neverChanges = () => () => {};

// The root layout itself failed, so there is no I18nProvider: the language comes from the cookie.
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const locale = useSyncExternalStore(neverChanges, () => localeFromDocumentCookie(document.cookie), () => DEFAULT_LOCALE);
  const t = dictionaries[locale].errorPage;
  useEffect(() => console.error(error), [error]);
  return (
    <html lang={htmlLang(locale)} className="h-full antialiased">
      <body className="flex min-h-full flex-col bg-military">
        <title>{t.title}</title>
        <MessagePage title={t.title} description={t.description}>
          <button
            type="button"
            onClick={() => retry()}
            className="rounded-md bg-salmon px-4 py-2 text-sm font-semibold text-on-salmon hover:bg-salmon-600"
          >
            {t.retry}
          </button>
        </MessagePage>
      </body>
    </html>
  );
}
