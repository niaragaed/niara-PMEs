"use client";

import { useEffect } from "react";
import Link from "next/link";
import { MessagePage } from "@/components/ui/MessagePage";
import { useDictionary } from "@/lib/i18n/client";

// A page that failed to render, inside the normal header and footer. Without it, Next.js shows its
// own text, in English only.
export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useDictionary().errorPage;
  useEffect(() => console.error(error), [error]);
  return (
    <MessagePage title={t.title} description={t.description}>
      <button
        type="button"
        onClick={() => retry()}
        className="rounded-md bg-salmon px-4 py-2 text-sm font-semibold text-on-salmon hover:bg-salmon-600"
      >
        {t.retry}
      </button>
      <Link href="/" className="text-sm font-medium text-salmon hover:text-salmon-600">
        {t.home}
      </Link>
    </MessagePage>
  );
}
