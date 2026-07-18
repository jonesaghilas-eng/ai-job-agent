'use client';

import { useEffect } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error('Global error boundary caught:', error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-5 p-8 text-center">
      <div className="flex size-14 items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <AlertTriangle className="size-7" aria-hidden="true" />
      </div>
      <div className="max-w-md space-y-2">
        <h1 className="font-display text-2xl">Något gick snett</h1>
        <p className="text-sm text-muted-foreground">
          Ett oväntat fel inträffade. Om problemet kvarstår, starta om Nexus eller kontakta support.
        </p>
        {error.digest && (
          <p className="font-mono text-xs text-muted-foreground">Ref: {error.digest}</p>
        )}
      </div>
      <Button onClick={() => reset()}>
        <RotateCcw className="size-4" aria-hidden="true" />
        Försök igen
      </Button>
    </div>
  );
}
