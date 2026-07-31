'use client';

import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function AutopilotError({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="grid min-h-80 place-items-center text-center">
      <div className="max-w-md space-y-3">
        <AlertTriangle className="mx-auto size-7 text-amber-600" />
        <h2 className="text-lg font-semibold">Autopilot kunde inte laddas</h2>
        <p className="text-sm text-muted-foreground">Dina jobb och ansökningar är kvar. Försök ansluta till den lokala tjänsten igen.</p>
        <Button variant="outline" onClick={reset}>Försök igen</Button>
      </div>
    </div>
  );
}
