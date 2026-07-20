import { ShieldX } from 'lucide-react';
import { NexusMark } from '@/components/app/nexus-mark';

export default function PairPage() {
  return (
    <main className="grid min-h-screen place-items-center bg-background px-5 py-10">
      <section className="w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-sm">
        <NexusMark />
        <div className="mt-8 flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <ShieldX aria-hidden="true" />
        </div>
        <h1 className="mt-4 text-xl font-semibold">Fjärrparkoppling är avstängd</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Nexus single-user v1 kan endast öppnas från den Keychain-autentiserade
          macOS-appen på samma Mac. Fjärråtkomst kräver en separat framtida
          säkerhetsgranskning och stöds inte i den här releasen.
        </p>
      </section>
    </main>
  );
}
