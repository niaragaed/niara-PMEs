import type { ReactNode } from "react";

/** A whole page that only has something to say: not found, unexpected error. */
export function MessagePage({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 bg-military px-6 py-32 text-center">
      <h1 className="text-3xl font-semibold tracking-tight text-on-military">{title}</h1>
      <p className="max-w-md text-on-military-muted">{description}</p>
      {children}
    </main>
  );
}
