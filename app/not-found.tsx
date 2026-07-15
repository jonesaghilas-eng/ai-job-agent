import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 p-8 text-center">
      <h1 className="text-3xl font-bold">Sidan finns inte</h1>
      <p className="text-muted-foreground">
        Länken du följde finns inte. Ansökningar hittar du på startsidan.
      </p>
      <Link
        href="/applications"
        className="text-sm font-medium text-primary hover:underline"
      >
        Gå till ansökningar
      </Link>
    </div>
  );
}
