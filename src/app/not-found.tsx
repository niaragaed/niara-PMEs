import Link from "next/link";
import { MessagePage } from "@/components/ui/MessagePage";
import { getDictionary } from "@/lib/i18n/server";

// Every address that matches no route. Without it, Next.js shows its own text, in English only.
export default async function NotFound() {
  const t = (await getDictionary()).notFoundPage;
  return (
    <MessagePage title={t.title} description={t.description}>
      <Link href="/" className="text-sm font-medium text-salmon hover:text-salmon-600">
        {t.home}
      </Link>
    </MessagePage>
  );
}
