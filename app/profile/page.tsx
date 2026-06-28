'use client';

import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Save, ArrowLeft, Globe, Loader2, CheckCircle2 } from 'lucide-react';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { ProfileGraph } from '@/components/app/profile-graph';

const schema = z.object({
  name: z.string().max(120),
  locations: z.string(),
  remote: z.enum(['any', 'remote', 'hybrid', 'onsite']),
  employment_types: z.string(),
  seniority: z.string(),
  min_salary: z.string(),
  currency: z.string(),
  industries: z.string(),
  must_have: z.string(),
  exclude_keywords: z.string(),
  exclude_companies: z.string(),
  languages: z.string(),
  min_score: z.number().min(0).max(1),
  tone: z.string(),
  notes: z.string(),
});
type Values = z.infer<typeof schema>;

const csv = (a: unknown): string => (Array.isArray(a) ? a.join(', ') : '');
const split = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);

export default function ProfilePage() {
  const [loading, setLoading] = useState(true);
  const [activeQueries, setActiveQueries] = useState<string[]>([]);
  const {
    register, handleSubmit, reset, watch,
    formState: { isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: '', locations: '', remote: 'any', employment_types: '',
      seniority: '', min_salary: '', currency: 'SEK', industries: '', must_have: '',
      exclude_keywords: '', exclude_companies: '', languages: '', min_score: 0.75, tone: '', notes: '',
    },
  });

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => r.json())
      .then((data) => {
        if (data.success) {
          const p = data.profile;
          const pref = p.preferences ?? {};
          setActiveQueries(pref.queries ?? []);
          reset({
            name: p.name ?? '',
            locations: csv(pref.locations),
            remote: pref.remote ?? 'any',
            employment_types: csv(pref.employment_types),
            seniority: csv(pref.seniority),
            min_salary: pref.min_salary != null ? String(pref.min_salary) : '',
            currency: pref.currency ?? 'SEK',
            industries: csv(pref.industries),
            must_have: csv(pref.must_have),
            exclude_keywords: csv(pref.exclude_keywords),
            exclude_companies: csv(pref.exclude_companies),
            languages: csv(pref.languages),
            min_score: pref.min_score ?? 0.75,
            tone: pref.tone ?? '',
            notes: pref.notes ?? '',
          });
        }
      })
      .catch(() => toast.error('Could not load profile.'))
      .finally(() => setLoading(false));
  }, [reset]);

  const minScore = watch('min_score');

  const onSubmit = async (v: Values) => {
    const salary = v.min_salary.trim() === '' ? null : Number(v.min_salary);
    const res = await fetch('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: v.name,
        preferences: {
          locations: split(v.locations),
          remote: v.remote,
          employment_types: split(v.employment_types),
          seniority: split(v.seniority),
          min_salary: salary != null && Number.isFinite(salary) ? salary : null,
          currency: v.currency,
          industries: split(v.industries),
          must_have: split(v.must_have),
          exclude_keywords: split(v.exclude_keywords),
          exclude_companies: split(v.exclude_companies),
          languages: split(v.languages),
          min_score: v.min_score,
          tone: v.tone,
          notes: v.notes,
        },
      }),
    });
    const data = await res.json();
    toast[data.success ? 'success' : 'error'](data.success ? 'Profile saved.' : data.error ?? 'Could not save.');
  };

  const field = (id: keyof Values, label: string, placeholder?: string) => (
    <div>
      <Label htmlFor={id} className="mb-1.5 block">{label}</Label>
      <Input id={id} {...register(id)} placeholder={placeholder} />
    </div>
  );

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Inställningar"
        title="Avancerade Inställningar"
        description="Finjustera hur AI:n filtrerar, poängsätter och skriver. Grundläggande strategi (CV, yrke, styrkor) sätts i Onboarding."
        actions={
          <Button variant="outline" render={<Link href="/onboarding" />}>
            <ArrowLeft className="h-4 w-4" /> Tillbaka till Onboarding
          </Button>
        }
      />

      {/* Show active search strategy from onboarding */}
      {activeQueries.length > 0 && (
        <div className="mb-6 rounded-lg border border-brand/20 bg-brand/5 px-4 py-3">
          <p className="text-sm font-medium text-brand">Aktiva söktermer (satta via Onboarding)</p>
          <p className="mt-1 text-sm text-muted-foreground">{activeQueries.join(', ')}</p>
          <p className="mt-1 text-xs text-muted-foreground">Vill du ändra dessa? Gör om din Onboarding.</p>
        </div>
      )}

      {loading ? (
        <div className="space-y-4"><Skeleton className="h-11 w-full" /><Skeleton className="h-48 w-full" /></div>
      ) : (
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Ditt namn</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="name" className="mb-1.5 block">Namn</Label>
                <Input id="name" {...register('name')} />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Filtrering & Poängsättning</CardTitle>
              <CardDescription>Komma-separera flera värden. Allt här påverkar vilka jobb som rankas högt och hur personliga brev skrivs.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                {field('locations', 'Platser', 'Göteborg, Stockholm, Remote')}
                <div>
                  <Label htmlFor="remote" className="mb-1.5 block">Arbetsläge</Label>
                  <select id="remote" {...register('remote')} className="h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
                    <option value="any">Alla</option>
                    <option value="remote">Remote</option>
                    <option value="hybrid">Hybrid</option>
                    <option value="onsite">På plats</option>
                  </select>
                </div>
                {field('employment_types', 'Anställningstyper', 'heltid, konsult')}
                {field('seniority', 'Erfarenhetsnivå', 'senior, lead')}
                {field('min_salary', 'Minimilön', 'T.ex. 600000')}
                {field('currency', 'Valuta', 'SEK')}
                {field('industries', 'Önskade branscher', 'fintech, hälsa, gaming')}
                {field('languages', 'Arbetsspråk', 'Svenska, Engelska')}
              </div>

              {field('must_have', 'Måste finnas (nyckelord)', 'React, TypeScript')}
              {field('exclude_keywords', 'Dealbreakers (undvik)', 'beredskap, omlokalisering, PHP')}
              {field('exclude_companies', 'Undvik dessa företag', 'Acme, Foo AB')}

              <div>
                <Label htmlFor="tone" className="mb-1.5 block">Ton i personliga brev</Label>
                <Input id="tone" {...register('tone')} placeholder="T.ex. självsäker och varm, koncis, teknisk" />
              </div>
              <div>
                <Label htmlFor="notes" className="mb-1.5 block">Extra vägledning till AI:n</Label>
                <Textarea id="notes" {...register('notes')} placeholder="Allt annat: karriärmål, vad du värdesätter, saker att betona eller undvika…" />
              </div>

              <div>
                <Label htmlFor="min_score" className="mb-1.5 block">
                  Minsta matchpoäng för att skriva brev: {Math.round((minScore ?? 0) * 100)}%
                </Label>
                <input id="min_score" type="range" min={0} max={1} step={0.05} {...register('min_score', { valueAsNumber: true })} className="w-full cursor-pointer accent-[var(--brand)]" />
              </div>
            </CardContent>
          </Card>

          <Button type="submit" disabled={isSubmitting}><Save aria-hidden="true" /> {isSubmitting ? 'Sparar…' : 'Spara inställningar'}</Button>
        </form>
      )}

      <div className="mt-6"><ApplyBrowserCard /></div>

      {!loading && <div className="mt-6"><ProfileGraph /></div>}
    </div>
  );
}

/**
 * One-click setup for the autonomous apply-browser. The operator wires one central
 * key; here the user just connects and logs in once — no CLI, no keys.
 */
function ApplyBrowserCard() {
  const [status, setStatus] = useState<{ configured: boolean; connected: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/api/browser')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setStatus({ configured: Boolean(d.configured), connected: Boolean(d.connected) }))
      .catch(() => {});
  }, []);

  async function connect() {
    setBusy(true);
    try {
      const res = await fetch('/api/browser', { method: 'POST' });
      const d = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !d.success) {
        toast.error(d.error ?? 'Kunde inte starta webbläsaren.');
        return;
      }
      window.open(d.liveViewUrl, '_blank', 'noopener,noreferrer');
      toast.success('Logga in i fliken som öppnades (LinkedIn m.m.), stäng den sen.');
      setStatus((s) => (s ? { ...s, connected: true } : s));
    } catch {
      toast.error('Kunde inte starta webbläsaren.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Globe className="size-5" /> Autonom ansökan (webbläsare)</CardTitle>
        <CardDescription>
          Agenten fyller i och skickar <strong>öppna ansökningsformulär automatiskt</strong> — ingen inloggning behövs,
          och den stannar alltid för ditt godkännande innan något skickas. Att koppla en inloggad webbläsare nedan är
          <strong> valfritt</strong> och behövs bara för sajter som kräver inloggning.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {status === null ? (
          <Skeleton className="h-10 w-full" />
        ) : !status.configured ? (
          <p className="text-sm text-muted-foreground">
            Öppna formulär fylls i automatiskt utan något extra. Inloggningssajter (valfritt) kan aktiveras av
            administratören.
          </p>
        ) : status.connected ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="inline-flex items-center gap-1.5 text-sm text-emerald-700">
              <CheckCircle2 className="size-4" /> Ansluten — agenten kan ansöka i ditt namn.
            </span>
            <Button variant="outline" size="sm" disabled={busy} onClick={connect}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : null} Logga in igen
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Öppna formulär sköts redan automatiskt. <strong>Valfritt:</strong> vill du även låta agenten ansöka på
              sajter som kräver inloggning, koppla en webbläsare här och logga in en gång.
            </p>
            <Button variant="outline" disabled={busy} onClick={connect}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Globe className="size-4" />}
              Koppla inloggad webbläsare (valfritt)
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
