'use client';

import { useCallback, useEffect, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Save, ArrowLeft, Globe, Loader2, AlertTriangle, RefreshCw, ShieldCheck, UserPlus, KeyRound, ExternalLink, Cpu, Database, Brain, HardDrive, Contact, Bot, PlugZap, Wrench, Star, Check, User } from 'lucide-react';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ProfileGraph } from '@/components/app/profile-graph';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CvViewer } from '@/components/app/cv-viewer';
import { ProfileSections } from '@/components/app/profile-sections';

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
  const [cvText, setCvText] = useState('');
  const [compiledProfile, setCompiledProfile] = useState('');
  const {
    register, handleSubmit, reset, watch, control,
    formState: { isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: '', locations: '', remote: 'any', employment_types: '',
      seniority: '', min_salary: '', currency: 'SEK', industries: '', must_have: '',
      exclude_keywords: '', exclude_companies: '', languages: '', min_score: 0.85, tone: '', notes: '',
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
          setCvText(p.cv_text ?? '');
          setCompiledProfile(pref.compiled_profile ?? '');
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
            min_score: pref.min_score ?? 0.85,
            tone: pref.tone ?? '',
            notes: pref.notes ?? '',
          });
        }
      })
      .catch(() => toast.error('Kunde inte ladda profilen.'))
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
    toast[data.success ? 'success' : 'error'](data.success ? 'Profil sparad.' : data.error ?? 'Kunde inte spara.');
  };

  const field = (id: keyof Values, label: string, placeholder?: string) => (
    <div>
      <Label htmlFor={id} className="mb-1.5 block">{label}</Label>
      <Input id={id} {...register(id)} placeholder={placeholder} />
    </div>
  );

  return (
    <div className="mx-auto max-w-5xl px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Konto"
        title="Profil & automation"
        description="All information och alla kopplingar som agenten behöver för att söka, fylla i och verifiera ansökningar."
        actions={
          <Button variant="outline" render={<Link href="/onboarding" />}>
            <ArrowLeft className="h-4 w-4" /> Uppdatera strategi
          </Button>
        }
      />

      <Tabs defaultValue="strategy" className="gap-6">
        <TabsList className="h-auto w-full justify-start gap-1 overflow-x-auto bg-transparent p-0" variant="line">
          <TabsTrigger value="strategy" className="h-10 px-3"><Contact /> Profil & urval</TabsTrigger>
          <TabsTrigger value="profile" className="h-10 px-3"><User /> Profil & ansökningsdata</TabsTrigger>
          <TabsTrigger value="application" className="h-10 px-3"><Bot /> Ansökningsdata</TabsTrigger>
          <TabsTrigger value="integrations" className="h-10 px-3"><PlugZap /> Kopplingar</TabsTrigger>
          <TabsTrigger value="system" className="h-10 px-3"><Wrench /> System</TabsTrigger>
        </TabsList>

        <TabsContent value="strategy" className="space-y-6">
          {activeQueries.length > 0 && (
            <div className="rounded-lg border border-brand/20 bg-brand/5 px-4 py-3">
              <p className="text-sm font-medium text-brand">Aktiva söktermer</p>
              <p className="mt-1 text-sm text-muted-foreground">{activeQueries.join(', ')}</p>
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
                  <Controller
                    name="remote"
                    control={control}
                    render={({ field }) => (
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger id="remote" className="w-full">
                          <SelectValue>{(value) => ({ any: 'Alla', remote: 'Remote', hybrid: 'Hybrid', onsite: 'På plats' }[value as Values['remote']] ?? value)}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="any">Alla</SelectItem>
                          <SelectItem value="remote">Remote</SelectItem>
                          <SelectItem value="hybrid">Hybrid</SelectItem>
                          <SelectItem value="onsite">På plats</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  />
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

              <Button type="submit" disabled={isSubmitting}><Save aria-hidden="true" /> {isSubmitting ? 'Sparar…' : 'Spara profil'}</Button>
            </form>
          )}
          {!loading && <ProfileGraph />}
        </TabsContent>

        <TabsContent value="profile" className="space-y-6">
          <ProfileSections />
        </TabsContent>

        <TabsContent value="application" className="space-y-6">
          {!loading && <CvViewer initialText={cvText} initialCompiled={compiledProfile} />}
          <ApplicationInfoCard />
          <ApplyAccountCard />
          <CookieImportCard />
        </TabsContent>

        <TabsContent value="integrations" className="space-y-6">
          <ApplyBrowserCard />
          <GmailVerificationCard />
          <TelegramCard />
        </TabsContent>

        <TabsContent value="system">
          <LocalSystemCard />
        </TabsContent>
      </Tabs>
    </div>
  );
}

type LocalSystemStatus = {
  machine: { totalMemory: number; freeMemory: number; loadAverage: number; cpuCount: number };
  services: {
    database: { status: string; fresh: boolean };
    worker: { status: string; fresh: boolean; lastSuccessAt?: string | null; lastError?: string | null };
    stagehand: { status: string; model: string; owned: boolean };
    skyvern: { status: string; memoryBytes?: number | null; memory?: string | null };
    gmailOAuth: string;
    gmail: { status: string; fresh: boolean; connected: boolean; email?: string | null; lastSweepAt?: string | null };
  };
  storage: { jobs: number; applications: number; events: number; candidateFacts: number; browserProfileBytes: number };
};

function formatBytes(value: number) {
  if (!value) return '0 MB';
  return `${(value / 1024 / 1024).toFixed(value > 1024 ** 3 ? 1 : 0)} MB`;
}

function LocalSystemCard() {
  const [status, setStatus] = useState<LocalSystemStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = () => {
    setLoading(true);
    fetch('/api/local/system')
      .then((r) => r.ok ? r.json() : null)
      .then((data) => setStatus(data?.success ? data : null))
      .catch(() => setStatus(null))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    let active = true;
    fetch('/api/local/system')
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (active) setStatus(data?.success ? data : null); })
      .catch(() => { if (active) setStatus(null); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  if (!loading && !status) return null;
  const ready = status?.services.stagehand.status === 'HEALTHY' && status?.services.worker.fresh === true;
  const gmail = status?.services.gmail.connected === true && status?.services.gmail.fresh === true;
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2"><Cpu className="size-5" /> Lokal motor</CardTitle>
            <CardDescription>Realtidsstatus för databasen, minnet och browser-agenterna på den här Macen.</CardDescription>
          </div>
          <Button size="icon" variant="ghost" title="Uppdatera status" onClick={refresh} disabled={loading}>
            <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading && !status ? <Skeleton className="h-32 w-full" /> : status && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-md border p-3"><Database className="mb-2 size-4 text-emerald-600" /><p className="text-sm font-medium">SQLite ansluten</p><p className="text-xs text-muted-foreground">{status.storage.jobs} jobb · {status.storage.applications} ansökningar</p></div>
              <div className="rounded-md border p-3"><Brain className={`mb-2 size-4 ${ready ? 'text-emerald-600' : 'text-amber-600'}`} /><p className="text-sm font-medium">Stagehand {ready ? 'redo' : 'väntar på worker'}</p><p className="truncate text-xs text-muted-foreground">{status.services.stagehand.model} · lokal browserägare</p></div>
              <div className="rounded-md border p-3"><Cpu className="mb-2 size-4 text-blue-600" /><p className="text-sm font-medium">Skyvern {status.services.skyvern.status === 'HEALTHY' ? 'aktiv' : status.services.skyvern.status === 'SLEEPING' ? 'sover' : 'avstängd'}</p><p className="text-xs text-muted-foreground">Startas vid behov{status.services.skyvern.memoryBytes ? ` · ${formatBytes(status.services.skyvern.memoryBytes)}` : status.services.skyvern.memory ? ` · ${status.services.skyvern.memory}` : ''}</p></div>
              <div className="rounded-md border p-3"><HardDrive className="mb-2 size-4 text-violet-600" /><p className="text-sm font-medium">Browserprofil {formatBytes(status.storage.browserProfileBytes)}</p><p className="text-xs text-muted-foreground">Cookies och portalinloggningar lokalt</p></div>
            </div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
              <span>RAM: {formatBytes(status.machine.totalMemory - status.machine.freeMemory)} / {formatBytes(status.machine.totalMemory)}</span>
              <span>CPU-belastning: {status.machine.loadAverage.toFixed(1)}</span>
              <span>{status.storage.events} händelser · {status.storage.candidateFacts} verifierade profilfakta</span>
              <span className={gmail ? 'text-emerald-700' : 'text-amber-700'}>Gmail: {gmail ? 'ansluten' : 'behöver engångsgodkännande'}</span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type ApplyAccountStatus = {
  email: string;
  autoCreate: boolean;
  passwordConfigured: boolean;
  passwordMasked: string | null;
  cvUpload: boolean;
  termsAccept: boolean;
  emailSend: boolean;
};

// Standard fields most application forms ask for. The list can grow — the agent
// appends any field it hits and can't answer (apply_requests below).
const APPLICATION_FIELDS: { key: string; label: string; placeholder?: string }[] = [
  { key: 'phone', label: 'Telefon', placeholder: '+46 70 123 45 67' },
  { key: 'email', label: 'E-post för formulär', placeholder: 'namn@example.com' },
  { key: 'address', label: 'Gatuadress' },
  { key: 'postal_code', label: 'Postnummer' },
  { key: 'city', label: 'Ort' },
  { key: 'municipality', label: 'Kommun' },
  { key: 'county', label: 'Län/region' },
  { key: 'country', label: 'Land', placeholder: 'Sverige' },
  { key: 'date_of_birth', label: 'Födelsedatum', placeholder: 'ÅÅÅÅ-MM-DD' },
  { key: 'personal_number', label: 'Personnummer', placeholder: 'Lämna tomt om du inte vill att agenten fyller det' },
  { key: 'citizenship', label: 'Medborgarskap' },
  { key: 'work_authorization', label: 'Rätt att arbeta / arbetstillstånd', placeholder: 'Ja' },
  { key: 'salary_expectation', label: 'Löneanspråk', placeholder: 'Enligt överenskommelse' },
  { key: 'availability', label: 'Tillgänglighet / startdatum', placeholder: 'Omgående' },
  { key: 'notice_period', label: 'Uppsägningstid' },
  { key: 'linkedin', label: 'LinkedIn-URL' },
  { key: 'previously_employed', label: 'Tidigare anställd hos arbetsgivaren?', placeholder: 'Nej' },
  { key: 'criminal_record', label: 'Belastningsregister (om formulär frågar)', placeholder: 'Rent register' },
  { key: 'sponsorship', label: 'Behöver visum-/arbetstillståndssponsring?', placeholder: 'Nej' },
  { key: 'experience_years', label: 'Års arbetslivserfarenhet totalt' },
  { key: 'education_level', label: 'Högsta utbildningsnivå' },
  { key: 'portfolio', label: 'Portfolio/hemsida' },
  { key: 'github', label: 'GitHub-URL' },
  { key: 'driving_license', label: 'Körkort', placeholder: 'B' },
  { key: 'degree', label: 'Examen/program' },
  { key: 'school', label: 'Skola/universitet' },
  { key: 'graduation_year', label: 'Examensår' },
  { key: 'reference', label: 'Referens', placeholder: 'Fyll bara om du vill att agenten använder referens' },
];

const LOGIN_PORTALS = [
  { provider: 'Teamtailor', hint: 'Synsam, Volt Fashion, m.fl.' },
  { provider: 'Workday', hint: 'Stora bolag/globala ATS' },
  { provider: 'LinkedIn', hint: 'LinkedIn Easy Apply' },
  { provider: 'Platsbanken', hint: 'Arbetsförmedlingen (BankID)' },
  { provider: 'Greenhouse', hint: 'Tech-bolag' },
];

/**
 * Advanced fallback for importing a session from another browser. Normal login
 * happens in the Stagehand-owned persistent browser below.
 */
function CookieImportCard() {
  const [sessions, setSessions] = useState<{ provider: string; count: number }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [importFor, setImportFor] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const [customProvider, setCustomProvider] = useState('');

  const [token, setToken] = useState<string | null>(null);

  const refresh = () => fetch('/api/apply/login').then((r) => r.json()).then((d) => setSessions(d.sessions ?? [])).catch(() => {});
  useEffect(() => { refresh(); }, []);

  async function showToken() {
    const res = await fetch('/api/apply/connector').then((r) => r.json()).catch(() => null);
    if (res?.token) { setToken(res.token); navigator.clipboard?.writeText(res.token).catch(() => {}); toast.success('Token kopierad — klistra in i tillägget.'); }
    else toast.error('Kunde inte hämta token.');
  }

  const has = (p: string) => sessions.find((s) => s.provider.toLowerCase() === p.toLowerCase());

  async function importCookies(provider: string) {
    setBusy(provider);
    try {
      const res = await fetch('/api/apply/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'import', provider, cookies: pasted }) }).then((r) => r.json());
      if (res.success) {
        toast.success(`Session sparad (${res.saved} cookies)${res.requeued ? ` — ${res.requeued} väntande jobb återköade` : ''}. Agenten ansöker nu som du på ${provider}.`);
        setImportFor(null); setPasted(''); refresh();
      } else toast.error(res.error || 'Kunde inte spara cookies.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><KeyRound className="size-4" /> Avancerad cookieimport</CardTitle>
        <CardDescription>
          Reservväg när en redan inloggad session behöver importeras från en annan Chrome-profil. Den normala vägen är den lokala loginbrowsern under Kopplingar.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <details>
          <summary className="cursor-pointer text-sm font-medium">Visa cookieimport och anslutningstillägg</summary>
          <div className="mt-3 space-y-2">
        <div className="mb-1 rounded-lg border border-brand/30 bg-brand/5 p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium"><Star className="size-4 text-amber-500" aria-hidden="true" /> Enklast: ett-klicks-tillägg (rekommenderas)</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Installera <b>Nexus Session Connector</b> (mappen <code>nexus-connector</code> i projektet — se dess README),
            klistra in din token en gång, och koppla sedan valfri portal med ett klick efter att du loggat in. Ingen copy-paste av cookies.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void showToken()}>
              <KeyRound className="size-4" /> Visa & kopiera anslutningstoken
            </Button>
            {token && <code className="truncate rounded bg-background px-2 py-1 text-[11px]">{token.slice(0, 14)}…</code>}
          </div>
        </div>
        <p className="pt-1 text-xs font-medium text-muted-foreground">Eller manuellt per portal (Cookie-Editor → Export JSON):</p>
        {LOGIN_PORTALS.map((p) => {
          const connected = has(p.provider);
          const open = importFor === p.provider;
          return (
            <div key={p.provider} className="rounded-lg border border-border px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-1 text-sm font-medium">{p.provider} {connected && <span className="inline-flex items-center gap-1 text-xs font-normal text-emerald-600"><Check className="size-3" aria-hidden="true" /> inloggad</span>}</p>
                  <p className="truncate text-xs text-muted-foreground">{p.hint}</p>
                </div>
                <Button size="sm" variant={connected ? 'outline' : 'default'} disabled={busy !== null} onClick={() => { setImportFor(open ? null : p.provider); setPasted(''); }}>
                  <KeyRound className="size-4" />
                  {connected ? 'Uppdatera' : 'Klistra in cookies'}
                </Button>
              </div>
              {open && (
                <div className="mt-2 space-y-2">
                  <Textarea
                    value={pasted}
                    onChange={(e) => setPasted(e.target.value)}
                    placeholder='Klistra in Cookie-Editor JSON här (medan du är inloggad på portalen)…'
                    className="h-28 font-mono text-xs"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] text-muted-foreground">Installera Cookie-Editor → öppna portalen inloggad → Export → JSON → klistra in.</p>
                    <Button size="sm" disabled={busy !== null || pasted.trim().length < 10} onClick={() => void importCookies(p.provider)}>
                      {busy === p.provider ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />} Spara session
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {/* Not every portal is in the preset list above (e.g. EasyApply, or a
            company's own Workday-based domain like careers.ppg.com) — without
            this, those jobs stay BLOCKED_HUMAN forever since there's no way to
            save a session under their name. */}
        <div className="rounded-lg border border-dashed border-border px-3 py-2">
          <p className="text-sm font-medium">Annan portal</p>
          <p className="text-xs text-muted-foreground">
            Om portalen inte finns ovan — t.ex. EasyApply eller ett bolags egen Workday-domän — skriv dess namn här.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Input
              value={customProvider}
              onChange={(e) => setCustomProvider(e.target.value)}
              placeholder="Portalens namn, t.ex. EasyApply"
              className="h-8 flex-1 text-xs"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null || customProvider.trim().length < 2}
              onClick={() => { setImportFor(importFor === customProvider.trim() ? null : customProvider.trim()); setPasted(''); }}
            >
              <KeyRound className="size-4" />
              {importFor === customProvider.trim() && customProvider.trim() ? 'Stäng' : 'Klistra in cookies'}
            </Button>
          </div>
          {importFor && customProvider.trim() && importFor === customProvider.trim() && (
            <div className="mt-2 space-y-2">
              <Textarea
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder='Klistra in Cookie-Editor JSON här (medan du är inloggad på portalen)…'
                className="h-28 font-mono text-xs"
              />
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] text-muted-foreground">Installera Cookie-Editor → öppna portalen inloggad → Export → JSON → klistra in.</p>
                <Button size="sm" disabled={busy !== null || pasted.trim().length < 10} onClick={() => void importCookies(customProvider.trim())}>
                  {busy === customProvider.trim() ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />} Spara session
                </Button>
              </div>
            </div>
          )}
        </div>
          </div>
        </details>
      </CardContent>
    </Card>
  );
}

/**
 * Link Telegram so the agent pings you on blockers and sends a daily digest —
 * the piece that lets you turn it on and walk away. No hosted webhook: tap the
 * deep link (sends /start <code> to the bot), then Verify reads it back.
 */
function TelegramCard() {
  const [state, setState] = useState<{ configured: boolean; connected: boolean } | null>(null);
  const [link, setLink] = useState<{ deepLink: string | null; code: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => fetch('/api/telegram').then((r) => r.json()).then(setState).catch(() => setState({ configured: false, connected: false }));
  useEffect(() => { refresh(); }, []);

  async function call(action: string) {
    setBusy(action);
    try {
      const res = await fetch('/api/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) }).then((r) => r.json());
      if (action === 'start') {
        if (res.deepLink) {
          setLink({ deepLink: res.deepLink, code: res.code });
          window.open(res.deepLink, '_blank', 'noopener,noreferrer');
          toast.info('Tryck Start i Telegram — kopplas automatiskt.');
          // Webhook links it when she taps Start; poll status for ~40s.
          let n = 0;
          const poll = setInterval(async () => {
            n++;
            const s = await fetch('/api/telegram').then((r) => r.json()).catch(() => null);
            if (s?.connected || n > 20) {
              clearInterval(poll);
              if (s?.connected) { toast.success('Telegram kopplat!'); setLink(null); refresh(); }
            }
          }, 2000);
        } else toast.error(res.error || 'Kunde inte starta.');
      } else if (action === 'verify') {
        if (res.success) { toast.success('Telegram kopplat! Du får nu notiser och daglig sammanfattning.'); setLink(null); refresh(); }
        else toast.error(res.error || 'Hittade inte /start-meddelandet än.');
      } else if (action === 'test') { toast[res.success ? 'success' : 'error'](res.success ? 'Testnotis skickad.' : (res.error || 'Kunde inte skicka.')); }
      else if (action === 'disconnect') { toast.success('Frånkopplat.'); refresh(); }
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldCheck className="size-4" /> Telegram-notiser</CardTitle>
        <CardDescription>
          Koppla Telegram så pingar agenten dig bara när något faktiskt behöver dig (t.ex. BankID eller ett svar den saknar),
          och skickar en daglig sammanfattning på vad den gjort. Det är det som gör att du kan sätta på den och gå därifrån.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {state && !state.configured ? (
          <p className="text-sm text-muted-foreground">Telegram-boten är inte konfigurerad än (operatören sätter TELEGRAM_BOT_TOKEN).</p>
        ) : state?.connected ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
            <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-600"><Check className="size-4" aria-hidden="true" /> Kopplat</span>
            <span className="flex gap-2">
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void call('test')}>Skicka testnotis</Button>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void call('disconnect')}>Koppla från</Button>
            </span>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
              <p className="text-sm text-muted-foreground">1. Öppna boten och tryck Start.</p>
              <Button size="sm" disabled={busy !== null} onClick={() => void call('start')}>
                {busy === 'start' ? <Loader2 className="size-4 animate-spin" /> : <ExternalLink className="size-4" />} Öppna Telegram-bot
              </Button>
            </div>
            {link && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
                <p className="text-xs text-amber-900">2. Tryckte du Start i Telegram? Verifiera anslutningen.</p>
                <Button size="sm" disabled={busy !== null} onClick={() => void call('verify')}>
                  {busy === 'verify' ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />} Verifiera
                </Button>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Connect Gmail READ access so the agent auto-reads verification/2FA codes and
 * confirmation receipts. Opt-in and revocable; enables the full account-creation
 * + email-verification loop without the user pasting codes.
 */
function GmailVerificationCard() {
  type GmailStatus = {
    configured: boolean;
    connected: boolean;
    healthy: boolean;
    email?: string | null;
    canRead?: boolean;
    canSend?: boolean;
    needsReconnect?: boolean;
    error?: string;
    checkedAt?: string;
  };
  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const response = await fetch('/api/gmail/status', { cache: 'no-store' });
    const data = await response.json();
    if (response.ok && data.success) setStatus(data as GmailStatus);
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const onFocus = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const reason = new URLSearchParams(window.location.search).get('gmail');
    if (reason === 'connected') toast.success('Gmail är kopplat och redo att verifieras.');
    else if (reason) toast.error(`Gmail kunde inte kopplas: ${reason.replaceAll('_', ' ')}`);
    return () => {
      window.clearTimeout(initial);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [refresh]);

  function connect() {
    setBusy(true);
    location.href = '/api/gmail/connect?next=/profile';
  }

  async function testConnection() {
    setBusy(true);
    try {
      await refresh();
      toast.success('Gmail-kontrollen är klar.');
    } catch {
      toast.error('Kunde inte kontrollera Gmail.');
    } finally {
      setBusy(false);
    }
  }

  const statusLabel = !status
    ? 'Kontrollerar Gmail…'
    : !status.configured
      ? 'Google OAuth saknas'
      : status.healthy
        ? `Redo${status.email ? ` · ${status.email}` : ''}`
        : status.connected
          ? 'Kopplad men behörigheten behöver förnyas'
          : 'Inte kopplad';

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldCheck className="size-4" /> Gmail-verifiering</CardTitle>
        <CardDescription>
          Läser verifieringskoder och arbetsgivares kvitton, och skickar e-postansökningar från ditt eget konto när jobbet kräver det.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3 py-3">
          <div>
            <p className={status?.healthy ? 'text-sm font-medium text-emerald-700' : status?.connected ? 'text-sm font-medium text-amber-700' : 'text-sm font-medium'}>{statusLabel}</p>
            {status?.error && <p className="mt-1 max-w-2xl text-xs text-destructive">{status.error}</p>}
            {status?.connected && (
              <div className="mt-2 flex flex-wrap gap-2 text-xs">
                <span className={status.canRead ? 'text-emerald-700' : 'text-destructive'}>{status.canRead ? 'Läsning godkänd' : 'Läsning saknas'}</span>
                <span className={status.canSend ? 'text-emerald-700' : 'text-destructive'}>{status.canSend ? 'Skicka godkänd' : 'Skicka saknas'}</span>
              </div>
            )}
            {status?.checkedAt && (
              <p className="mt-1 text-xs text-muted-foreground">
                Senast verifierad {new Date(status.checkedAt).toLocaleString('sv-SE')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {status?.connected && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void testConnection()}>
                {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} Testa
              </Button>
            )}
            <Button size="sm" variant={status?.connected ? 'outline' : 'default'} disabled={busy || status?.configured === false} onClick={connect}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
              {status?.connected ? 'Koppla om' : 'Koppla Gmail'}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function ApplicationInfoCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [requests, setRequests] = useState<{ key: string; label: string; context?: string; asked_at?: string }[]>([]);
  const [newLabel, setNewLabel] = useState('');
  const [newVal, setNewVal] = useState('');

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const pref = d?.profile?.preferences ?? {};
        const prof: Record<string, string> = { ...(pref.apply_profile ?? {}) };
        if (pref.apply_phone && !prof.phone) prof.phone = pref.apply_phone; // adopt legacy phone
        setValues(prof);
        setRequests(Array.isArray(pref.apply_requests) ? pref.apply_requests : []);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const set = (k: string, v: string) => setValues((p) => ({ ...p, [k]: v }));

  async function save() {
    setSaving(true);
    try {
      const remaining = requests.filter((r) => !(values[r.key] && values[r.key].trim()));
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferences: { apply_profile: values, apply_requests: remaining, apply_phone: (values.phone ?? '').trim() },
        }),
      });
      const d = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !d.success) { toast.error(d.error ?? 'Kunde inte spara.'); return; }
      setRequests(remaining);
      toast.success('Ansökningsinfo sparad.');
    } catch {
      toast.error('Kunde inte spara.');
    } finally {
      setSaving(false);
    }
  }

  // Extra keys the user (or agent) added beyond the standard set.
  const extraKeys = Object.keys(values).filter(
    (k) => !APPLICATION_FIELDS.some((f) => f.key === k) && !requests.some((r) => r.key === k),
  );

  function addField() {
    const label = newLabel.trim();
    if (!label) return;
    const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `f_${Date.now()}`;
    setValues((p) => ({ ...p, [key]: newVal.trim() }));
    setNewLabel('');
    setNewVal('');
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Ansökningsinfo</CardTitle>
        <CardDescription>
          Fyll i personlig information som ansökningsformulär brukar fråga om. Agenten använder den för att
          fylla i formulär åt dig — och lägger till nya fält här när den stöter på något den saknar svar för.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {loading ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <>
            {requests.length > 0 && (
              <div className="rounded-lg border border-amber-300 bg-amber-50/60 p-4">
                <p className="mb-2 text-sm font-medium text-amber-900">
                  Agenten behöver dessa svar ({requests.length}) — den stötte på fälten i riktiga formulär
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  {requests.map((r) => (
                    <div key={r.key}>
                      <Label className="text-xs">
                        {r.label}
                        {r.context && (
                          <span className="ml-1.5 text-[10px] font-normal text-amber-700/80">({r.context})</span>
                        )}
                      </Label>
                      <Input value={values[r.key] ?? ''} onChange={(e) => set(r.key, e.target.value)} />
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              {APPLICATION_FIELDS.map((f) => (
                <div key={f.key}>
                  <Label className="text-xs">{f.label}</Label>
                  <Input value={values[f.key] ?? ''} placeholder={f.placeholder} onChange={(e) => set(f.key, e.target.value)} />
                </div>
              ))}
              {extraKeys.map((k) => (
                <div key={k}>
                  <Label className="text-xs">{k}</Label>
                  <Input value={values[k] ?? ''} onChange={(e) => set(k, e.target.value)} />
                </div>
              ))}
            </div>

            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">Lägg till eget fält</p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-40 flex-1">
                  <Label className="text-xs">Fältnamn</Label>
                  <Input value={newLabel} placeholder="t.ex. Personnummer" onChange={(e) => setNewLabel(e.target.value)} />
                </div>
                <div className="min-w-40 flex-1">
                  <Label className="text-xs">Värde</Label>
                  <Input value={newVal} onChange={(e) => setNewVal(e.target.value)} />
                </div>
                <Button type="button" variant="outline" onClick={addField}>Lägg till</Button>
              </div>
            </div>

            <Button type="button" disabled={saving} onClick={save}>
              <Save aria-hidden="true" /> {saving ? 'Sparar…' : 'Spara ansökningsinfo'}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ApplyAccountCard() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [account, setAccount] = useState<ApplyAccountStatus>({
    email: '',
    autoCreate: false,
    passwordConfigured: false,
    passwordMasked: null,
    cvUpload: false,
    termsAccept: false,
    emailSend: false,
  });
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);

  useEffect(() => {
    fetch('/api/profile/apply-account')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.success && d.account) {
          setAccount({
            email: d.account.email ?? '',
            autoCreate: Boolean(d.account.autoCreate),
            passwordConfigured: Boolean(d.account.passwordConfigured),
            passwordMasked: d.account.passwordMasked ?? null,
            cvUpload: Boolean(d.account.cvUpload),
            termsAccept: Boolean(d.account.termsAccept),
            emailSend: Boolean(d.account.emailSend),
          });
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  async function saveAccount() {
    setSaving(true);
    try {
      const res = await fetch('/api/profile/apply-account', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: account.email,
          autoCreate: account.autoCreate,
          portalAccountConsentVersion: account.autoCreate ? 'nexus-autonomy-v1' : '',
          password: clearPassword ? '' : password,
          clearPassword,
          cvUpload: account.cvUpload,
          termsAccept: account.termsAccept,
          emailSend: account.emailSend,
          autonomyConsentVersion: 'nexus-autonomy-v1',
        }),
      });
      const d = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !d.success) {
        toast.error(d.error ?? 'Kunde inte spara apply-konto.');
        return;
      }
      setAccount({
        email: d.account.email ?? '',
        autoCreate: Boolean(d.account.autoCreate),
        passwordConfigured: Boolean(d.account.passwordConfigured),
        passwordMasked: d.account.passwordMasked ?? null,
        cvUpload: Boolean(d.account.cvUpload),
        termsAccept: Boolean(d.account.termsAccept),
        emailSend: Boolean(d.account.emailSend),
      });
      setPassword('');
      setClearPassword(false);
      toast.success('Apply-konto sparat.');
    } catch {
      toast.error('Kunde inte spara apply-konto.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><UserPlus className="size-5" /> Apply account automation</CardTitle>
        <CardDescription>
          Uppgifter workern får använda när en ansökningssida kräver kandidatkonto. CAPTCHA, BankID, 2FA och e-postkod pausas fortfarande.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="apply_account_email" className="mb-1.5 block">Kandidatmejl för formulär och konton</Label>
                <Input
                  id="apply_account_email"
                  type="email"
                  value={account.email}
                  onChange={(e) => setAccount((a) => ({ ...a, email: e.target.value }))}
                  placeholder="din.email@example.com"
                />
              </div>
              <div>
                <Label htmlFor="apply_account_password" className="mb-1.5 block">
                  Standardlösenord {account.passwordConfigured && account.passwordMasked ? `(${account.passwordMasked})` : ''}
                </Label>
                <Input
                  id="apply_account_password"
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (e.target.value) setClearPassword(false);
                  }}
                  placeholder={account.passwordConfigured ? 'Lämna tomt för att behålla' : 'Minst 10 tecken'}
                  autoComplete="new-password"
                />
              </div>
            </div>

            <label className="flex items-start gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
              <input
                type="checkbox"
                checked={account.autoCreate}
                onChange={(e) => setAccount((a) => ({ ...a, autoCreate: e.target.checked }))}
                className="mt-0.5 size-4 accent-[var(--brand)]"
              />
              <span>
                <span className="block font-medium">Tillåt agenten att skapa kandidatkonton när portalen kräver det</span>
                <span className="text-muted-foreground">Gäller policyversion nexus-autonomy-v1 och endast verifierade ATS-domäner. Portalvillkor kräver ett separat samtycke.</span>
              </span>
            </label>

            <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-sm font-medium">Separata autonoma behörigheter</p>
              <p className="text-xs text-muted-foreground">Varje val är versionsbundet, kan återkallas separat och används endast genom ett 45-sekunders engångsgrant.</p>
              {([
                ['cvUpload', 'Tillåt uppladdning av mitt verifierade CV'],
                ['termsAccept', 'Tillåt obligatoriska portalvillkor (aldrig marknadsföring)'],
                ['emailSend', 'Tillåt e-postansökan endast till verifierad mottagare'],
              ] as const).map(([key, label]) => (
                <label key={key} className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={account[key]}
                    onChange={(e) => setAccount((current) => ({ ...current, [key]: e.target.checked }))}
                    className="mt-0.5 size-4 accent-[var(--brand)]"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>

            {account.passwordConfigured && (
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="checkbox"
                  checked={clearPassword}
                  onChange={(e) => setClearPassword(e.target.checked)}
                  className="size-4 accent-[var(--brand)]"
                />
                Ta bort sparat standardlösenord
              </label>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" disabled={saving} onClick={saveAccount}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
                Spara apply-konto
              </Button>
              <p className="text-xs text-muted-foreground">
                Lösenordet lagras endast i macOS Keychain och visas aldrig igen efter sparning.
              </p>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Operational cockpit for the Stagehand-owned persistent local browser. */
function ApplyBrowserCard() {
  const [status, setStatus] = useState<{
    worker?: { status?: string; fresh?: boolean; lastSuccessAt?: string | null; lastError?: string | null };
    stagehand?: { status?: string; owned?: boolean; model?: string };
    storage?: { browserProfileBytes?: number };
  } | null>(null);
  const [sessions, setSessions] = useState<Array<{ provider: string; count: number }>>([]);
  const [loginBrowser, setLoginBrowser] = useState<{
    active: boolean;
    sessionId?: string;
    provider?: string;
    startedAt?: string;
  }>({ active: false });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [systemResponse, sessionsResponse] = await Promise.all([
        fetch('/api/local/system', { cache: 'no-store' }),
        fetch('/api/apply/login', { cache: 'no-store' }),
      ]);
      const system = await systemResponse.json().catch(() => null);
      const stored = await sessionsResponse.json().catch(() => null);
      if (systemResponse.ok && system?.success) {
        setStatus({ worker: system.services?.worker, stagehand: system.services?.stagehand, storage: system.storage });
      }
      if (sessionsResponse.ok && stored?.success) {
        setSessions(Array.isArray(stored.sessions) ? stored.sessions : []);
        setLoginBrowser(stored.loginBrowser?.active ? stored.loginBrowser : { active: false });
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initial);
  }, [load]);

  const healthy = status?.worker?.status === 'HEALTHY'
    && status.worker.fresh === true
    && status.stagehand?.status === 'HEALTHY'
    && status.stagehand.owned === true;
  const profileMb = ((status?.storage?.browserProfileBytes ?? 0) / 1024 / 1024).toFixed(1);

  async function openLoginBrowser(provider: string) {
    setBusy(true);
    try {
      const response = await fetch('/api/apply/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start', provider }),
      });
      const data = await response.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!response.ok || !data?.success) throw new Error(data?.error ?? 'Loginbrowsern kunde inte öppnas');
      toast.success(`Loginbrowser öppnad för ${provider}. Logga in och välj sedan Klar.`);
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Loginbrowsern kunde inte öppnas');
    } finally {
      setBusy(false);
    }
  }

  async function finishLoginBrowser() {
    setBusy(true);
    try {
      const response = await fetch('/api/apply/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'finish',
          provider: loginBrowser.provider ?? 'Generic',
          sessionId: loginBrowser.sessionId,
        }),
      });
      const data = await response.json().catch(() => null) as { success?: boolean; error?: string; requeued?: number } | null;
      if (!response.ok || !data?.success) throw new Error(data?.error ?? 'Loginbrowsern kunde inte avslutas');
      toast.success(`Session sparad i browserprofilen${data.requeued ? ` · ${data.requeued} jobb återköade` : ''}.`);
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Loginbrowsern kunde inte avslutas');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Globe className="size-5" /> Lokal ansökningsbrowser</CardTitle>
        <CardDescription>
          Stagehand äger en persistent Chromium-profil på din Mac. Playwright och eventuell Skyvern-eskalering använder samma leasade session, aldrig parallellt.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {status === null ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border py-3">
              <span className={`inline-flex items-center gap-2 text-sm font-medium ${healthy ? 'text-emerald-700' : 'text-amber-700'}`}>
                {healthy ? <ShieldCheck className="size-4" /> : <AlertTriangle className="size-4" />}
                {healthy ? 'Stagehand och worker är redo' : 'Browsermotorn behöver kontroll'}
              </span>
              <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
                {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />} Kontrollera igen
              </Button>
            </div>
            <dl className="divide-y divide-border text-sm">
              <div className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]"><dt className="text-muted-foreground">Browserägare</dt><dd className="font-medium">{status.stagehand?.owned ? 'Stagehand lokal' : 'Inte aktiv'}</dd></div>
              <div className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]"><dt className="text-muted-foreground">DOM-modell</dt><dd className="font-mono font-medium">{status.stagehand?.model ?? 'Okänd'}</dd></div>
              <div className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]"><dt className="text-muted-foreground">Persistent profil</dt><dd className="font-medium">{profileMb} MB lokalt</dd></div>
              <div className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]"><dt className="text-muted-foreground">Senaste worker-tick</dt><dd className="font-medium">{status.worker?.lastSuccessAt ? new Date(status.worker.lastSuccessAt).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' }) : 'Ingen lyckad tick'}</dd></div>
            </dl>
            {loginBrowser.active ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border border-brand/30 bg-brand/5 p-3">
                <div>
                  <p className="text-sm font-medium">Loginbrowser öppen · {loginBrowser.provider}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">Logga in i Chromium-fönstret. Cookies sparas direkt i samma profil som workern använder.</p>
                </div>
                <Button size="sm" onClick={() => void finishLoginBrowser()} disabled={busy}>
                  {busy ? <Loader2 className="animate-spin" /> : <Check />} Klar, fortsätt kön
                </Button>
              </div>
            ) : (
              <div>
                <p className="text-sm font-medium">Öppna loginbrowser</p>
                <p className="mt-1 text-xs text-muted-foreground">Valfritt engångssteg. Browserprofilen är separerad per Nexus-profil och workern pausas av en exklusiv lease medan fönstret är öppet.</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {LOGIN_PORTALS.map((portal) => (
                    <div key={portal.provider} className="flex items-center justify-between gap-3 border-y border-border py-2">
                      <div className="min-w-0"><p className="text-sm font-medium">{portal.provider}</p><p className="truncate text-xs text-muted-foreground">{portal.hint}</p></div>
                      <Button size="sm" variant="outline" onClick={() => void openLoginBrowser(portal.provider)} disabled={busy}>
                        <ExternalLink /> Öppna
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div>
              <p className="text-sm font-medium">Sparade portalsessioner</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {sessions.map((session) => <span key={session.provider} className="rounded-md border border-border px-2 py-1 text-xs">{session.provider} · {session.count} cookies</span>)}
                {!sessions.length && <span className="text-sm text-muted-foreground">Inga separata cookieimporter. Den persistenta browserprofilen används automatiskt.</span>}
              </div>
            </div>
            {status.worker?.lastError && <p className="rounded-md border border-destructive/25 bg-destructive/5 p-3 text-sm text-destructive">{status.worker.lastError}</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}
