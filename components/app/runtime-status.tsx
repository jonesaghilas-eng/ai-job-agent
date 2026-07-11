'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CircleCheck, CircleAlert, LoaderCircle } from 'lucide-react';

type SystemStatus = {
  services?: {
    database?: string;
    worker?: string;
    stagehand?: string;
    gmail?: string;
  };
};

export function RuntimeStatus() {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch('/api/local/system', { cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json() as SystemStatus;
        if (active) setStatus(data);
      } catch {
        if (active) setFailed(true);
      }
    };
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  if (failed) {
    return <span className="hidden items-center gap-1.5 text-xs text-destructive lg:inline-flex"><CircleAlert className="size-3.5" /> Systemfel</span>;
  }
  if (!status?.services) {
    return <span className="hidden items-center gap-1.5 text-xs text-muted-foreground lg:inline-flex"><LoaderCircle className="size-3.5 animate-spin" /> Kontrollerar</span>;
  }

  const ready = status.services.database === 'connected' && status.services.worker === 'running';
  const gmailReady = status.services.gmail === 'connected';
  return (
    <div className="hidden items-center gap-3 lg:flex">
      <span className={ready ? 'inline-flex items-center gap-1.5 text-xs text-emerald-700' : 'inline-flex items-center gap-1.5 text-xs text-amber-700'}>
        {ready ? <CircleCheck className="size-3.5" /> : <CircleAlert className="size-3.5" />}
        {ready ? 'System redo' : 'Kontroll krävs'}
      </span>
      {!gmailReady && (
        <Link href="/profile" className="text-xs font-medium text-amber-700 hover:text-amber-900">Koppla Gmail</Link>
      )}
    </div>
  );
}
