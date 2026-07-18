import Link from 'next/link';
import { FileQuestion, Home } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-5 p-8 text-center">
      <div className="flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <FileQuestion className="size-7" aria-hidden="true" />
      </div>
      <div className="max-w-md space-y-2">
        <h1 className="font-display text-2xl">Sidan finns inte</h1>
        <p className="text-sm text-muted-foreground">
          Länken du följde finns inte. Gå tillbaka till startsidan eller öppna Autopilot.
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <Button render={<Link href="/autopilot" />}>
          <Home className="size-4" aria-hidden="true" />
          Autopilot
        </Button>
        <Button variant="outline" render={<Link href="/applications" />}>Resultat</Button>
      </div>
    </div>
  );
}
