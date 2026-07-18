import Link from 'next/link';
import { FileQuestion, Home, Search } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center p-8">
      <EmptyState
        icon={FileQuestion}
        title="Sidan finns inte"
        description="Länken du följde finns inte. Gå tillbaka till startsidan eller öppna Autopilot."
        action={
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Button render={<Link href="/autopilot" />}>
              <Home className="size-4" aria-hidden="true" />
              Autopilot
            </Button>
            <Button variant="outline" render={<Link href="/applications" />}>
              <Search className="size-4" aria-hidden="true" />
              Resultat
            </Button>
          </div>
        }
      />
    </div>
  );
}
