import { AlertTriangle } from "lucide-react";
import type { SyncStatus } from "@/lib/web3/events";
import { getDictionary } from "@/lib/i18n/server";

// Explicit time zone: the server (Vercel) runs in UTC.
const dateFormatter = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
const when = (iso: string) => dateFormatter.format(new Date(iso));

/** How far the Sepolia events of the page go, and a warning only when some blocks are not on it. `null` = unreadable. */
export async function OnChainSyncNotice({ status }: { status: SyncStatus | null }) {
  const dict = await getDictionary();
  const t = dict.partners.sync;
  const number = (value: number) => value.toLocaleString("pt-BR");

  const warnings: string[] = [];
  if (!status) warnings.push(t.unreadable);
  else {
    const { missing, lastSyncedAt, offeringsNotRead } = status;
    if (missing && missing.to !== null && missing.since !== null) warnings.push(t.missing(number(missing.from), number(missing.to), when(missing.since)));
    else if (missing) warnings.push(lastSyncedAt !== null ? t.missingAfterSaved(number(missing.from), when(lastSyncedAt)) : t.missingFrom(number(missing.from)));
    if (offeringsNotRead > 0) warnings.push(t.offeringsNotRead(number(offeringsNotRead)));
  }

  return (
    <section className="mt-8 rounded-lg border border-panel-border bg-panel p-5 text-sm">
      <h2 className="text-lg font-semibold text-on-military">{t.title}</h2>
      {status && (
        <p className="mt-2 text-on-military">
          {status.lastSyncedBlock !== null && status.lastSyncedAt !== null
            ? t.lastSynced(number(status.lastSyncedBlock), when(status.lastSyncedAt))
            : t.neverSynced}
          {status.shownUpTo !== null && ` ${t.shownUpTo(number(status.shownUpTo))}`}
        </p>
      )}
      {warnings.length > 0 && (
        <ul role="alert" className="mt-3 space-y-2">
          {warnings.map((warning) => (
            <li key={warning} className="flex items-start gap-2 text-value-negative">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {warning}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-on-military-muted">{t.notFinalNote}</p>
    </section>
  );
}
