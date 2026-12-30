import type { Metadata } from "next";
import { Suspense } from "react";
import { AlertTriangle } from "lucide-react";
import { resolvePartner } from "@/lib/auth/resolvePartner";
import { PartnersLoginForm } from "@/components/socios/PartnersLoginForm";
import { PartnersDashboard } from "@/components/socios/PartnersDashboard";
import { TransactionsSection } from "@/components/socios/TransactionsSection";
import { TransactionsSkeleton } from "@/components/socios/TransactionsSkeleton";
import { SignOutButton } from "@/components/conta/SignOutButton";
import { getDictionary } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dict = await getDictionary();
  return {
  title: `${dict.partners.meta.title} · Niara PMEs`,
  robots: { index: false, follow: false },
};
}

// The page reads the saved Sepolia events, and from the RPC only the blocks after them (never a sync,
// see src/lib/web3/events.ts), with a time budget well below this.
export const maxDuration = 60;

// Internal area, not the same flow as /entrar (investor/issuer) — see
// src/lib/auth/resolvePartner.ts. Signed in but outside the allowlist = access denied, without a
// redirect (stays on the page itself, with a clear message).
export default async function Page() {
  const dict = await getDictionary();
  const { userId, email, authorized } = await resolvePartner();

  if (!userId) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center bg-military px-4 py-16">
        <div className="w-full max-w-sm rounded-lg border border-panel-border bg-panel p-6">
          <h1 className="text-xl font-semibold text-on-military">{dict.partners.login.title}</h1>
          <p className="mt-1 text-sm text-on-military-muted">{dict.partners.login.subtitle}</p>
          <PartnersLoginForm />
        </div>
      </main>
    );
  }

  if (!authorized) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center bg-military px-4 py-16">
        <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-lg border border-panel-border bg-panel p-6 text-center">
          <AlertTriangle className="h-8 w-8 text-salmon" aria-hidden="true" />
          <div>
            <h1 className="text-xl font-semibold text-on-military">{dict.partners.denied.title}</h1>
            <p className="mt-1 text-sm text-on-military-muted">{dict.partners.denied.subtitle}</p>
          </div>
          <SignOutButton />
        </div>
      </main>
    );
  }

  return (
    <PartnersDashboard
      email={email ?? ""}
      transactionsSlot={
        <Suspense fallback={<TransactionsSkeleton />}>
          <TransactionsSection />
        </Suspense>
      }
    />
  );
}
