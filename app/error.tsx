'use client';

import { useEffect } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error('Global error boundary caught:', error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-8">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <AlertTriangle className="size-6" aria-hidden="true" />
          </div>
          <CardTitle>Något gick snett</CardTitle>
          <CardDescription>
            Ett oväntat fel inträffade. Om problemet kvarstår, starta om Nexus eller kontakta support.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error.digest && (
            <p className="font-mono text-xs text-muted-foreground">Ref: {error.digest}</p>
          )}
        </CardContent>
        <CardFooter>
          <Button onClick={() => reset()}>
            <RotateCcw className="size-4" aria-hidden="true" />
            Försök igen
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
