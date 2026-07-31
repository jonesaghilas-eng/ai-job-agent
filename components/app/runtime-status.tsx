'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CircleCheck, CircleAlert, LoaderCircle } from 'lucide-react';

type SystemStatus = {
  status?: {
    controlPlane?: { state?: string; label?: string };
    executionPlane?: { state?: string; label?: string; paused?: boolean; draining?: boolean };
  };
  services?: {
    database?: ServiceState;
    worker?: ServiceState;
    stagehand?: ServiceState;
    gmail?: ServiceState & { connected?: boolean };
  };
};

type ServiceState = {
  status?: 'STARTING' | 'HEALTHY' | 'DEGRADED' | 'STOPPED' | 'SLEEPING' | 'DISABLED';
  fresh?: boolean;
  lastSuccessAt?: string | null;
  lastError?: string | null;
};

export function RuntimeStatus() {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch('/api/local/system', { cache: 'no-store' });
        if (!response.ok) {
          if (active) setConsecutiveFailures((n) => n + 1);
          return;
        }
        const data = await response.json() as SystemStatus;
        if (active) {
          setStatus(data);
          setConsecutiveFailures(0);
        }
      } catch {
        if (active) setConsecutiveFailures((n) => n + 1);
      }
    };
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  if (!status?.services) {
    if (consecutiveFailures >= 3) {
      return <span className="hidden min-w-48 items-center justify-end gap-1.5 text-xs text-destructive lg:inline-flex"><CircleAlert className="size-3.5" /> Systemfel</span>;
    }
    return <span className="hidden min-w-48 items-center justify-end gap-1.5 text-xs text-muted-foreground lg:inline-flex"><LoaderCircle className="size-3.5 animate-spin" /> Kontrollerar</span>;
  }

  const databaseReady = status.services.database?.status === 'HEALTHY';
  const controlReady = status.status?.controlPlane?.state === 'READY' && databaseReady;
  const intentionallyPaused = status.status?.executionPlane?.paused === true;
  const draining = status.status?.executionPlane?.draining === true;
  const workerReady = status.services.worker?.status === 'HEALTHY' && status.services.worker.fresh === true;
  const ready = controlReady && (workerReady || intentionallyPaused || draining);
  const gmailReady = status.services.gmail?.connected === true
    && status.services.gmail.status === 'HEALTHY'
    && status.services.gmail.fresh === true;
  const workerError = status.services.worker?.lastError;
  const statusLabel = intentionallyPaused
    ? 'App redo · automation pausad'
    : draining
      ? 'App redo · avslutar arbete'
      : ready
        ? 'System redo'
    : !databaseReady
      ? 'Databasen svarar inte'
      : !workerReady
        ? 'Worker svarar inte'
        : 'Kontroll krävs';
  return (
    <div className="hidden min-w-48 items-center justify-end gap-3 lg:flex">
      <span
        className={ready && !intentionallyPaused ? 'inline-flex items-center gap-1.5 text-xs text-emerald-700' : ready ? 'inline-flex items-center gap-1.5 text-xs text-amber-700' : 'inline-flex items-center gap-1.5 text-xs text-destructive'}
        title={workerError || undefined}
      >
        {ready && !intentionallyPaused ? <CircleCheck className="size-3.5" /> : <CircleAlert className="size-3.5" />}
        {statusLabel}
      </span>
      {!gmailReady && (
        <Link href="/profile" className="text-xs font-medium text-amber-700 hover:text-amber-900">Koppla Gmail</Link>
      )}
    </div>
  );
}
