'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CheckCircle2, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NexusMark } from '@/components/app/nexus-mark';

function PairingForm() {
  const params = useSearchParams();
  const router = useRouter();
  const [deviceName, setDeviceName] = useState('Min mobil');
  const [state, setState] = useState<'READY' | 'PAIRING' | 'DONE' | 'ERROR'>('READY');
  const [error, setError] = useState<string | null>(null);
  const token = params.get('token');

  async function pair() {
    if (!token || state === 'PAIRING') return;
    setState('PAIRING');
    setError(null);
    try {
      const response = await fetch('/api/v1/devices/pairing/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, deviceName }),
      });
      const data = await response.json().catch(() => null) as { success?: boolean; error?: string; redirectTo?: string } | null;
      if (!response.ok || !data?.success) throw new Error(data?.error ?? 'Parkopplingen misslyckades');
      setState('DONE');
      window.setTimeout(() => router.replace(data.redirectTo ?? '/autopilot'), 500);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Parkopplingen misslyckades');
      setState('ERROR');
    }
  }

  return (
    <main className="grid min-h-screen place-items-center bg-background px-5 py-10">
      <section className="w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-sm">
        <NexusMark />
        <div className="mt-8 flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          {state === 'DONE' ? <CheckCircle2 /> : <ShieldCheck />}
        </div>
        <h1 className="mt-4 text-xl font-semibold">Parkoppla den här enheten</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">Enheten får privat, profilspecifik åtkomst till Nexus via din Mac. Länken kan bara användas en gång.</p>
        <label className="mt-6 block text-sm font-medium">
          Enhetsnamn
          <Input className="mt-1.5" value={deviceName} onChange={(event) => setDeviceName(event.target.value)} maxLength={80} />
        </label>
        {!token && <p className="mt-4 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">Parkopplingstoken saknas. Skapa en ny QR-kod i Inställningar på Macen.</p>}
        {error && <p className="mt-4 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
        <Button className="mt-6 w-full" disabled={!token || state === 'PAIRING' || state === 'DONE'} onClick={pair}>
          {state === 'PAIRING' && <Loader2 className="animate-spin" />}
          {state === 'DONE' ? 'Parkopplad' : 'Parkoppla säkert'}
        </Button>
      </section>
    </main>
  );
}

export default function PairPage() {
  return (
    <Suspense fallback={<main className="min-h-screen bg-background" aria-busy="true" />}>
      <PairingForm />
    </Suspense>
  );
}
