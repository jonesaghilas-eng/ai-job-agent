'use client';

import { useCallback, useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Loader2, MonitorSmartphone, RefreshCw, ShieldCheck, Trash2, WifiOff } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

type Device = {
  id: string;
  device_name: string | null;
  status: string;
  expires_at: string;
  last_seen_at: string | null;
  created_at: string;
};

type Pairing = {
  pairingUrl: string;
  expiresAt: string;
  tailscale: { connected: boolean; detail: string | null };
  qr: string;
};

function date(value: string | null): string {
  return value ? new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : 'Aldrig';
}

export function MobilePairing() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/v1/devices/pairing', { cache: 'no-store' });
      const data = await response.json() as { success?: boolean; devices?: Device[] };
      if (response.ok && data.success) setDevices(data.devices ?? []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function createPairing() {
    setCreating(true);
    try {
      const response = await fetch('/api/v1/devices/pairing', { method: 'POST' });
      const data = await response.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        pairingUrl?: string;
        expiresAt?: string;
        tailscale?: { connected: boolean; detail: string | null };
      } | null;
      if (!response.ok || !data?.success || !data.pairingUrl || !data.expiresAt || !data.tailscale) throw new Error(data?.error ?? 'QR-koden kunde inte skapas');
      const qr = await QRCode.toDataURL(data.pairingUrl, { width: 256, margin: 1, errorCorrectionLevel: 'M' });
      setPairing({ pairingUrl: data.pairingUrl, expiresAt: data.expiresAt, tailscale: data.tailscale, qr });
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'QR-koden kunde inte skapas');
    } finally {
      setCreating(false);
    }
  }

  async function revoke(id: string) {
    const response = await fetch(`/api/v1/devices/pairing?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!response.ok) return toast.error('Enheten kunde inte återkallas');
    toast.success('Enhetens åtkomst är återkallad');
    await load();
  }

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><MonitorSmartphone className="size-4 text-brand" /> Mobil och PWA</CardTitle>
        <CardDescription>Installera samma responsiva Nexus-gränssnitt på mobilen via en privat Tailscale-anslutning.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border py-3">
          <div className="flex items-center gap-2 text-sm">
            {pairing?.tailscale.connected ? <ShieldCheck className="size-4 text-emerald-600" /> : <WifiOff className="size-4 text-amber-600" />}
            <span>{pairing?.tailscale.connected ? 'Privat Tailscale-adress hittad' : 'Skapa en QR för att kontrollera Tailscale'}</span>
          </div>
          <Button variant="outline" onClick={createPairing} disabled={creating}>
            {creating ? <Loader2 className="animate-spin" /> : <RefreshCw />} Ny parkopplingskod
          </Button>
        </div>

        {pairing && (
          <div className="grid gap-5 rounded-lg border border-border p-4 sm:grid-cols-[192px_1fr]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={pairing.qr} alt="QR-kod för säker parkoppling" className="size-48 border border-border bg-white p-2" />
            <div className="min-w-0">
              <p className="text-sm font-medium">Skanna med mobilen inom 10 minuter</p>
              <p className="mt-1 text-sm leading-6 text-muted-foreground">Öppna länken, namnge enheten och välj Parkoppla. Lägg sedan Nexus på hemskärmen från webbläsarens delningsmeny.</p>
              <p className="mt-3 break-all font-mono text-xs text-muted-foreground">{pairing.pairingUrl}</p>
              {!pairing.tailscale.connected && <p className="mt-3 text-xs text-amber-700">{pairing.tailscale.detail ?? 'Tailscale behöver startas innan mobilen kan nå Macen.'}</p>}
              <p className="mt-3 text-xs text-muted-foreground">Går ut {date(pairing.expiresAt)}</p>
            </div>
          </div>
        )}

        <div>
          <p className="mb-2 text-sm font-medium">Parkopplade enheter</p>
          {loading ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : (
            <ul className="divide-y divide-border border-y border-border">
              {devices.filter((device) => device.status === 'ACTIVE').map((device) => (
                <li key={device.id} className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{device.device_name ?? 'Mobil enhet'}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">Senast aktiv {date(device.last_seen_at)} · giltig till {date(device.expires_at)}</p>
                  </div>
                  <div className="flex items-center gap-2"><Badge variant="secondary">Aktiv</Badge><Button size="icon" variant="ghost" aria-label="Återkalla enhet" onClick={() => revoke(device.id)}><Trash2 /></Button></div>
                </li>
              ))}
              {!devices.some((device) => device.status === 'ACTIVE') && <li className="py-3 text-sm text-muted-foreground">Ingen mobil är parkopplad ännu.</li>}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

