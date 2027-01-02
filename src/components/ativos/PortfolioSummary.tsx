"use client";
import { computeTotals } from "@/lib/assets/derive";
import { MOCK_POSITIONS } from "@/lib/mock/assets";
import { useDictionary, useFormat } from "@/lib/i18n/client";

export function PortfolioSummary() {
  const dict = useDictionary();
  const { formatBRL, formatSignedBRL, formatSignedPercent } = useFormat();
  const { totalEquity, investedValue, profitLoss, returnPercent } = computeTotals(MOCK_POSITIONS);
  const valueClassName = profitLoss >= 0 ? "text-value-positive" : "text-value-negative";

  const cards: { label: string; value: string; valueClassName?: string; note?: string }[] = [
    { label: dict.assets.kpis.totalEquity, value: formatBRL(totalEquity) },
    { label: dict.assets.kpis.investedValue, value: formatBRL(investedValue) },
    { label: dict.assets.kpis.profitLoss, value: formatSignedBRL(profitLoss), valueClassName },
    {
      label: dict.assets.kpis.periodReturn,
      value: formatSignedPercent(returnPercent),
      valueClassName,
      note: dict.assets.kpis.returnNote,
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {cards.map((card) => (
        <div key={card.label} className="rounded-lg border border-panel-border bg-panel p-5">
          <p className="text-xs font-medium uppercase tracking-wide text-on-military-muted">{card.label}</p>
          <p className={`mt-2 text-2xl font-semibold ${card.valueClassName ?? "text-on-military"}`}>
            {card.value}
          </p>
          {card.note ? <p className="mt-1 text-xs text-on-military-muted">{card.note}</p> : null}
        </div>
      ))}
    </div>
  );
}
