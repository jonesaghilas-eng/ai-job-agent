import { Skeleton } from '@/components/ui/skeleton';

export default function GlobalLoading() {
  return (
    <div className="mx-auto max-w-6xl px-5 py-10 sm:px-7" aria-busy="true" aria-label="Laddar sida">
      <Skeleton className="mb-4 h-8 w-48" />
      <Skeleton className="mb-8 h-5 w-2/3" />
      <div className="space-y-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    </div>
  );
}
