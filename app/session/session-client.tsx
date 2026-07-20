'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Play, Loader2, Search, FileSearch, ListOrdered, PenLine, CheckCircle2, RotateCcw, ArrowRight, Database,
  Clock3, BrainCircuit, ShieldCheck,
} from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

interface ModelOption {
  id: string;
  label: string;
  expensive: boolean;
}
interface Plan {
  queries: string[];
  sources: string[];
  hasCv: boolean;
  hasKey: boolean;
  minScore: number;
  models?: ModelOption[];
  defaultModel?: string | null;
  autoApply?: boolean;
  autoSubmit?: boolean;
  autonomyMode?: 'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS';
  canAutoSend?: boolean;
  gmailConnected?: boolean;
  strategy?: string;
  searchPlan?: {
    roleFamilies: { role: string; queryCount: number; rationale: string }[];
    expandedQueries: string[];
    excludedTerms: string[];
    positiveSignals: string[];
    qualityCriteria: string[];
  };
  taskModels?: { search: string; score: string; rerank: string; cover: string; browser?: string } | null;
}
interface RunState {
  id?: string;
  status: string;
  phase: string;
  note?: string | null;
  fetched: number;
  scored: number;
  generated: number;
}

interface RunAgentResponse {
  success?: boolean;
  error?: string;
  run_id?: string;
  status?: string;
  stats?: {
    fetched?: number;
    scored?: number;
    generated?: number;
    found?: number;
    filtered?: number;
    filteredReasons?: Record<string, number>;
  };
  next_query_cursor?: number;
  next_offset?: number;
}

const DURATIONS = [
  { id: 'once', label: 'En körning', minutes: 0, hint: '~45 sek' },
  { id: 'one', label: '1 minut', minutes: 1, hint: 'snabbt' },
  { id: 'five', label: '5 minuter', minutes: 5, hint: 'grundligt' },
  { id: 'ten', label: '10 minuter', minutes: 10, hint: 'mest täckning' },
] as const;

const nowMs = () => Date.now();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rough up-front estimate so the user knows what they'll get and what it costs. */
function estimate(limit: number, minutes: number) {
  const cycles = minutes === 0 ? 1 : Math.max(1, Math.round((minutes * 60) / 45));
  const fetched = limit * cycles;
  const matches = Math.round(fetched * 0.3);
  const draftsPerCycle = Math.max(1, Math.round(limit / 5));
  const drafts = Math.min(draftsPerCycle * cycles, matches);
  // Conservative local estimate; real provider usage is recorded per model call.
  const usd = fetched * 0.0003 + drafts * 0.0015;
  return { fetched, matches, drafts, usd };
}

const PHASES = [
  { key: 'FETCH', label: 'Hämtar jobb', icon: Search },
  { key: 'SCORE', label: 'Poängsätter', icon: FileSearch },
  { key: 'RANK', label: 'Rankar de bästa', icon: ListOrdered },
  { key: 'GENERATE', label: 'Skriver utkast', icon: PenLine },
];
const PHASE_ORDER = ['FETCH', 'SCORE', 'RANK', 'GENERATE'];

const STATUS_LABELS: Record<string, string> = {
  FETCHED: 'Hämtad', SCORING: 'Poängsätts', SCORED: 'Poängsatt', SCORED_OLD: 'Poängsatt',
  RANKED: 'Vald', DRAFTING: 'Skriver…', DRAFTED: 'Utkast', APPROVED: 'Köad',
  APPLIED: 'Skickad', SUBMIT_UNVERIFIED: 'Osäker submit', REJECTED: 'Avböjd', FAILED: 'Fel',
};
const statusLabel = (s: string) => STATUS_LABELS[s] ?? s;

export function SessionPage({ initialPlan }: { initialPlan?: Plan | null }) {
  const queryClient = useQueryClient();
  const [plan, setPlan] = useState<Plan | null>(initialPlan ?? null);
  const [duration, setDuration] = useState<(typeof DURATIONS)[number]['id']>('once');
  const [instructions, setInstructions] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunState | null>(null);
  const [recent, setRecent] = useState<{ id: string; title: string; company: string; score: number | null; status: string }[]>([]);
  const [result, setResult] = useState<{ fetched: number; scored: number; generated: number; status: string } | null>(null);
  const [scanStats, setScanStats] = useState({ found: 0, filtered: 0, reasons: {} as Record<string, number> });
  const [deadlineMs, setDeadlineMs] = useState<number | null>(null);
  const [remainingMs, setRemainingMs] = useState(0);
  const [cycleNote, setCycleNote] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [autoApply, setAutoApply] = useState(false);
  const [autoSubmit, setAutoSubmit] = useState(false);
  const [autonomyMode, setAutonomyMode] = useState<'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS'>('REVIEW_EACH');
  const [quietHours, setQuietHours] = useState('');
  const [dailyCap, setDailyCap] = useState(3);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadPlan = useCallback(() => {
    fetch('/api/session')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        setPlan(d);
        setAutoApply(Boolean(d.autoApply));
        setAutoSubmit(Boolean(d.autoSubmit));
        setAutonomyMode(
          d.autonomyMode === 'OFF' || d.autonomyMode === 'AUTONOMOUS'
            ? d.autonomyMode
            : 'REVIEW_EACH',
        );
        setQuietHours(typeof d.quietHours === 'string' ? d.quietHours : '');
        setDailyCap(typeof d.dailyApplyCap === 'number' ? d.dailyApplyCap : 3);
      })
      .catch(() => {});
  }, []);

  async function connectGmail() {
    location.href = '/api/gmail/connect?next=/session';
  }

  async function saveSchedule(nextQuiet: string, nextCap: number) {
    setSavingSchedule(true);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ quietHours: nextQuiet, dailyApplyCap: nextCap }),
      });
      const d = await res.json().catch(() => null);
      if (res.ok && d?.success) {
        setQuietHours(d.quietHours ?? nextQuiet);
        setDailyCap(d.dailyApplyCap ?? nextCap);
        toast.success('Schema sparat — agenten plockar upp det inom 5 min (ingen omstart behövs).');
      } else {
        toast.error('Kunde inte spara schemat.');
      }
    } catch {
      toast.error('Kunde inte spara schemat.');
    } finally {
      setSavingSchedule(false);
    }
  }

  async function toggleAutoApply(next: boolean) {
    setAutoApply(next); // optimistic
    try {
      await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoApply: next }),
      });
    } catch {
      setAutoApply(!next);
      toast.error('Kunde inte spara läget.');
    }
  }

  async function changeAutonomyMode(next: 'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS') {
    const previousMode = autonomyMode;
    const previousSubmit = autoSubmit;
    setAutonomyMode(next);
    setAutoSubmit(next === 'AUTONOMOUS');
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autonomyMode: next }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) throw new Error('SAVE_FAILED');
      setAutonomyMode(data.autonomyMode ?? next);
      setAutoSubmit(Boolean(data.autoSubmit));
    } catch {
      setAutonomyMode(previousMode);
      setAutoSubmit(previousSubmit);
      toast.error('Kunde inte spara läget.');
    }
  }

  useEffect(() => {
    loadPlan();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [loadPlan]);

  useEffect(() => {
    if (!running || !deadlineMs) return;
    const t = setInterval(() => setRemainingMs(Math.max(0, deadlineMs - nowMs())), 1000);
    return () => clearInterval(t);
  }, [deadlineMs, running]);

  const minutes = DURATIONS.find((d) => d.id === duration)!.minutes;
  // Internal batch size scales with time. It is a memory/throughput guard, not a
  // user-facing quality setting; every run uses the same quality pipeline.
  const limit = minutes >= 5 ? 45 : minutes >= 1 ? 30 : 24;
  const est = estimate(limit, minutes);
  const ready = plan && plan.hasCv && plan.hasKey && plan.queries.length > 0;

  async function start() {
    if (!ready) return;
    setRunning(true);
    setResult(null);
    setScanStats({ found: 0, filtered: 0, reasons: {} });
    setCycleNote(null);
    setProgress({ status: 'RUNNING', phase: 'FETCH', fetched: 0, scored: 0, generated: 0 });

    pollRef.current = setInterval(async () => {
      try {
        const r = await fetch('/api/runs/active').then((x) => x.json());
        if (r.run) setProgress(r.run);
        if (Array.isArray(r.recent)) setRecent(r.recent);
      } catch {
        // ignore transient poll errors
      }
    }, 3000);

    const deadline = nowMs() + (minutes === 0 ? 55_000 : minutes * 60_000);
    setDeadlineMs(deadline);
    setRemainingMs(Math.max(0, deadline - nowMs()));
    let last: { fetched: number; scored: number; generated: number; status: string } | null = null;
    const totals = { fetched: 0, scored: 0, generated: 0 };
    let offset = 0; // page forward each cycle so we keep finding NEW postings
    let queryCursor = 0;
    let runId: string | null = null;
    let idleCycles = 0;
    try {
      // Timed run: keep taking bounded server slices until the requested time is
      // actually over. Empty pages are treated as a signal to page/search further,
      // not as a reason to give up.
      do {
        const sliceMs = Math.min(50_000, Math.max(10_000, deadline - nowMs()));
        setCycleNote(
          idleCycles > 0
            ? 'Ingen ny träff i förra slicen — agenten byter sida/fallback och fortsätter.'
            : 'Arbetsloop: hitta jobb → poängsätt → ranka → skriv utkast → lämna formulärjobb till worker.',
        );
        const res: Response = await fetch('/api/v1/commands', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            command: 'SEARCH',
            payload: {
              limit,
              offset,
              queryCursor,
              timeBudgetMs: sliceMs,
              ...(runId ? { runId } : {}),
              ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
              quality: true,
            },
          }),
        });
        const data: RunAgentResponse = await res.json().catch(() => ({ success: false }));
        if (data.success === false) {
          if (!last) toast.error(data.error?.includes('running') ? 'En körning pågår redan.' : 'Körningen misslyckades.');
          break;
        }
        if (data.run_id) runId = data.run_id;
        const s = data.stats ?? {};
        const fetched = s.fetched ?? 0;
        const scored = s.scored ?? 0;
        const generated = s.generated ?? 0;
        const found = s.found ?? 0;
        const filtered = s.filtered ?? 0;
        totals.fetched += fetched;
        totals.scored += scored;
        totals.generated += generated;
        last = { ...totals, status: data.status ?? 'PARTIAL' };
        setResult(last);
        setScanStats((current) => {
          const reasons = { ...current.reasons };
          for (const [reason, count] of Object.entries(s.filteredReasons ?? {})) {
            reasons[reason] = (reasons[reason] ?? 0) + count;
          }
          return { found: current.found + found, filtered: current.filtered + filtered, reasons };
        });
        const didWork = fetched + scored + generated > 0;
        idleCycles = didWork || found > 0 ? 0 : idleCycles + 1;
        if (minutes === 0) break; // "En körning" = one bounded batch
        queryCursor = data.next_query_cursor ?? queryCursor;
        offset = data.next_offset ?? Math.min(1900, offset + limit);
        if (offset >= 1900) offset = 0;
        if (idleCycles > 0) await sleep(Math.min(5000, 1500 * idleCycles));
      } while (nowMs() < deadline);

      if (last) {
        if (totals.fetched === 0) toast.warning('Hittade inga nya jobb just nu — du kanske redan har dem alla, eller prova andra söktermer/plats.');
        else toast.success(`Klart · ${totals.fetched} jobb hittade · ${totals.generated} utkast skrivna`);
      }
      await queryClient.invalidateQueries();
    } catch {
      toast.error('Körningen misslyckades.');
    } finally {
      if (pollRef.current) clearInterval(pollRef.current);
      setRunning(false);
      setDeadlineMs(null);
      setRemainingMs(0);
      loadPlan();
    }
  }

  async function reset() {
    setResetting(true);
    try {
      const res = await fetch('/api/session/reset', { method: 'POST' });
      if (!res.ok) throw new Error();
      setResult(null);
      setProgress(null);
      await queryClient.invalidateQueries();
      toast.success('Sessionen avslutades. Jobb, ansökningar och historik är sparade.');
      loadPlan();
    } catch {
      toast.error('Kunde inte rensa.');
    } finally {
      setResetting(false);
    }
  }

  const currentPhaseIdx = progress ? PHASE_ORDER.indexOf(progress.phase) : -1;

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <PageHeader title="Kör agenten" description="AI:n bygger en sökplan från din sökprofil och ditt CV och arbetar under hela den valda tiden." />

      {/* Not ready → guide to onboarding/settings */}
      {plan && !ready && (
        <Card>
          <CardContent className="space-y-3 py-6">
            <p className="font-medium">Innan agenten kan köra behövs:</p>
            <ul className="space-y-2 text-sm">
              <li className="flex items-center gap-2">
                {plan.hasCv ? <CheckCircle2 className="size-4 text-emerald-600" /> : <span className="size-4 rounded-full border" />}
                CV uppladdat
              </li>
              <li className="flex items-center gap-2">
                {plan.queries.length ? <CheckCircle2 className="size-4 text-emerald-600" /> : <span className="size-4 rounded-full border" />}
                Mål satt (vilka yrken)
              </li>
              <li className="flex items-center gap-2">
                {plan.hasKey ? <CheckCircle2 className="size-4 text-emerald-600" /> : <span className="size-4 rounded-full border" />}
                API-nyckel i Inställningar
              </li>
            </ul>
            <div className="flex gap-2 pt-1">
              {(!plan.hasCv || !plan.queries.length) && (
                <Button render={<Link href="/onboarding" />}>Till onboarding <ArrowRight className="size-4" /></Button>
              )}
              {!plan.hasKey && (
                <Button variant="outline" render={<Link href="/settings" />}>Lägg till nyckel</Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Plan + controls */}
      {ready && (
        <Card>
          <CardContent className="space-y-6 py-6">
            <div>
              <p className="text-sm font-medium">Sökprofil</p>
              {plan!.searchPlan?.roleFamilies.length ? (
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {plan!.searchPlan.roleFamilies.map((family) => (
                    <div key={family.role} className="border-l-2 border-foreground/20 pl-3">
                      <p className="text-sm font-medium">{family.role}</p>
                      <p className="text-xs text-muted-foreground">{family.queryCount} sökvarianter · {family.rationale}</p>
                    </div>
                  ))}
                </div>
              ) : null}
              <p className="mt-4 flex items-center gap-1.5 border-t border-border pt-3 text-xs text-muted-foreground">
                <Database className="size-3.5" />
                {plan!.sources.length ? plan!.sources.join(', ') : 'Platsbanken'} · {(plan!.searchPlan?.expandedQueries.length ?? plan!.queries.length)} söktermer · matchtröskel {Math.round(plan!.minScore * 100)}%
              </p>
              <details className="mt-2 text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none font-medium text-foreground">Visa söktermer och kvalitetskriterier</summary>
                <div className="mt-3 grid gap-3 border-l border-border pl-3 sm:grid-cols-2">
                  <p className="leading-relaxed">{(plan!.searchPlan?.expandedQueries ?? plan!.queries).join(' · ')}</p>
                  {plan!.searchPlan?.qualityCriteria.length ? (
                    <p className="leading-relaxed">{plan!.searchPlan.qualityCriteria.join(' · ')}</p>
                  ) : null}
                </div>
              </details>
            </div>

            {/* Anchor: everything below is driven by the onboarding strategy. */}
            {plan!.strategy && (
              <details className="border-y border-border py-3">
                <summary className="cursor-pointer select-none text-sm font-medium">Din sökstrategi</summary>
                <p className="mt-3 max-w-3xl whitespace-pre-line text-sm leading-relaxed text-muted-foreground">{plan!.strategy}</p>
                <Link href="/onboarding" className="mt-3 inline-block text-xs font-medium text-foreground underline-offset-4 hover:underline">
                  Uppdatera strategi
                </Link>
              </details>
            )}

            <div className="grid divide-y divide-border border-y border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="py-3 sm:pr-4">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Search className="size-3.5" /> Täckning
                </p>
                <p className="mt-1 text-sm">Arbetar igenom alla rollfamiljer och resultatsidor tills tiden är slut.</p>
              </div>
              <div className="py-3 sm:px-4">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <BrainCircuit className="size-3.5" /> AI-motor
                </p>
                <p className="mt-1 break-words text-sm">
                  Automatiskt optimerad per steg för hastighet, kvalitet och kostnad.
                </p>
              </div>
              <div className="py-3 sm:pl-4">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <ShieldCheck className="size-3.5" /> Sanningskontroll
                </p>
                <p className="mt-1 text-sm">Profilens sanningsregler och dealbreakers följer med genom sökning, scoring och ansökan.</p>
              </div>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium">Hur länge ska den jobba?</p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {DURATIONS.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => setDuration(d.id)}
                    disabled={running}
                    className={cn(
                      'rounded-lg border px-3 py-2.5 text-center transition-colors',
                      duration === d.id ? 'border-foreground bg-accent' : 'border-border hover:bg-accent/50',
                    )}
                  >
                    <div className="text-sm font-medium">{d.label}</div>
                    <div className="text-xs text-muted-foreground">{d.hint}</div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium">
                Egen instruktion för den här körningen <span className="font-normal text-muted-foreground">(frivilligt)</span>
              </p>
              <Textarea
                rows={3}
                disabled={running}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="T.ex. ”Fokusera på startups inom hälsa”, ”Betona min ledarerfarenhet”, ”Skriv kortare, mer rakt på sak”."
                maxLength={2000}
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Styr den här sessionen utan att ändra din profil. Sparas med körningen så du ser vad du bad om.
              </p>
            </div>

            <div className="flex items-start gap-3 text-sm">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand" />
              <div>
                <p className="text-sm font-medium">Kvalitet är alltid aktiv</p>
                <p className="text-xs text-muted-foreground">
                  AI:n bedömer både kandidatmatchning och om annonsen verkar vara en konkret, trovärdig rekrytering. Tid styr hur länge den fortsätter, inte hur noggrant den arbetar.
                </p>
              </div>
            </div>

            {/* How applications get sent. Default: you review every draft and apply
                from the platform. Auto-send is opt-in and tucked away so the normal
                flow stays calm — no scary OAuth prompt unless you ask for it. */}
            <details className="rounded-lg border border-border">
              <summary className="cursor-pointer select-none px-4 py-3 text-sm font-medium">
                Avancerat — skicka automatiskt (valfritt)
              </summary>
              <div className="space-y-3 border-t border-border px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium">Skicka mejl-ansökningar automatiskt</p>
                    <p className="text-xs text-muted-foreground">
                      {autoApply
                        ? 'Mejl-ansökningar skickas direkt (svar går till din e-post). Formulär kräver fortfarande ditt godkännande.'
                        : 'Av — du granskar och skickar varje ansökan själv.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoApply}
                    aria-label="Skicka mejl-ansökningar automatiskt"
                    disabled={running}
                    onClick={() => void toggleAutoApply(!autoApply)}
                    className={cn(
                      'relative h-6 w-11 shrink-0 rounded-full transition-colors',
                      autoApply ? 'bg-foreground' : 'bg-muted',
                    )}
                  >
                    <span className={cn('absolute top-0.5 size-5 rounded-full bg-background transition-all', autoApply ? 'left-[22px]' : 'left-0.5')} />
                  </button>
                </div>
                {/* Gmail is only relevant once auto-send is on. */}
                {autoApply && (
                  <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
                    {plan?.gmailConnected ? (
                      <>
                        <p className="flex items-center gap-1.5 text-xs text-emerald-700">
                          <CheckCircle2 className="size-3.5" /> Gmail anslutet — skickar mejl och verifierar arbetsgivarkvitton.
                        </p>
                        <Button size="sm" variant="outline" onClick={() => void connectGmail()} className="shrink-0">
                          Koppla om Gmail
                        </Button>
                      </>
                    ) : (
                      <>
                        <p className="text-xs text-muted-foreground">
                          Anslut din Gmail så skickas mejl från din egen adress och kvitton från arbetsgivare kan verifiera osäkra submits.
                          Annars skickas de från plattformens adress.
                        </p>
                        <Button size="sm" variant="outline" onClick={() => void connectGmail()} className="shrink-0">
                          Anslut Gmail
                        </Button>
                      </>
                    )}
                  </div>
                )}

                {/* Explicit operating mode. Irreversible grants remain separate. */}
                <div className="space-y-3 border-t border-border pt-3">
                  <div>
                    <p className="text-sm font-medium">Autonomiläge</p>
                    <p className="text-xs text-muted-foreground">
                      Ett tydligt val ersätter återkommande småfrågor. CAPTCHA, BankID, 2FA och saknad sann information pausar alltid bara det berörda jobbet.
                    </p>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Autonomiläge">
                    {([
                      ['OFF', 'Av', 'Ingen bakgrundskörning.'],
                      ['REVIEW_EACH', 'Granska', 'Sök och förbered; ett godkännande per jobb.'],
                      ['AUTONOMOUS', 'Autonom', 'Kör inom separata samtycken och säkerhetstak.'],
                    ] as const).map(([mode, label, description]) => (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={autonomyMode === mode}
                        disabled={running}
                        onClick={() => void changeAutonomyMode(mode)}
                        className={cn(
                          'rounded-lg border px-3 py-2 text-left transition-colors',
                          autonomyMode === mode ? 'border-foreground bg-foreground text-background' : 'bg-background hover:bg-muted',
                        )}
                      >
                        <span className="block text-sm font-medium">{label}</span>
                        <span className={cn('mt-0.5 block text-xs', autonomyMode === mode ? 'text-background/75' : 'text-muted-foreground')}>
                          {description}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
                {autonomyMode === 'AUTONOMOUS' && (
                  <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    Autonomt läge tillåter bara rättigheter som du separat har godkänt. Slutlig submit kräver fortfarande ett kortlivat engångsgrant och kvalificerad verifiering.
                  </p>
                )}

                {/* Automation & schedule: when the Mac worker applies + daily volume.
                    Saved to preferences; the worker polls these live (no restart). */}
                <div className="space-y-3 border-t border-border pt-3">
                  <p className="text-sm font-medium">Automation &amp; schema</p>
                  <div>
                    <p className="mb-1.5 text-xs text-muted-foreground">När får agenten ansöka? (din dators arbetstider)</p>
                    <div className="grid grid-cols-3 gap-2">
                      {[
                        { id: '', label: 'Dygnet runt', hint: '24/7' },
                        { id: '23-7', label: 'Natt-paus', hint: 'vilar 23–07' },
                        { id: '22-8', label: 'Lugn natt', hint: 'vilar 22–08' },
                      ].map((o) => (
                        <button
                          key={o.id || 'always'}
                          type="button"
                          disabled={savingSchedule}
                          onClick={() => void saveSchedule(o.id, dailyCap)}
                          className={cn(
                            'rounded-lg border px-3 py-2 text-center transition-colors',
                            quietHours === o.id ? 'border-foreground bg-accent' : 'border-border hover:bg-accent/50',
                          )}
                        >
                          <div className="text-sm font-medium">{o.label}</div>
                          <div className="text-xs text-muted-foreground">{o.hint}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">Max ansökningar per dag</p>
                      <p className="text-xs text-muted-foreground">0 stänger av inskick. Högsta tillåtna tak är 3 per Stockholmsdygn.</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={0}
                        max={3}
                        value={dailyCap}
                        disabled={savingSchedule}
                        onChange={(e) => setDailyCap(Math.min(3, Math.max(0, Number(e.target.value) || 0)))}
                        className="h-9 w-20 rounded-md border border-border bg-background px-2 text-center text-sm"
                        aria-label="Max ansökningar per dag"
                      />
                      <Button size="sm" variant="outline" disabled={savingSchedule} onClick={() => void saveSchedule(quietHours, dailyCap)}>
                        {savingSchedule ? 'Sparar…' : 'Spara'}
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Ändringar når agenten inom ~5 minuter — ingen omstart behövs. Jobb som pausas av schemat ligger kvar i kön.
                  </p>
                </div>
              </div>
            </details>

            {/* Up-front estimate */}
            <div className="border-t border-border pt-4">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div>
                  <div className="font-display text-xl">~{est.fetched}</div>
                  <div className="text-xs text-muted-foreground">jobb hittade</div>
                </div>
                <div>
                  <div className="font-display text-xl">~{est.matches}</div>
                  <div className="text-xs text-muted-foreground">troliga matchningar</div>
                </div>
                <div>
                  <div className="font-display text-xl">~{est.drafts}</div>
                  <div className="text-xs text-muted-foreground">brev skrivna</div>
                </div>
              </div>
              <p className="mt-3 text-center text-xs text-muted-foreground">
                Prognos baserad på vald tid · cirka <span className="font-medium text-foreground">${est.usd.toFixed(3)}</span> via din API-nyckel
              </p>
            </div>

            <Button onClick={start} disabled={running} size="lg" className="w-full">
              {running ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
              {running ? 'Kör…' : minutes === 0 ? 'Starta körning' : `Starta · ${minutes} min`}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Live progress */}
      {(running || result) && (
        <Card>
          <CardContent className="space-y-4 py-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm font-medium">{running ? 'Pågår…' : result?.status === 'PARTIAL' ? 'Pausad (fortsätter nästa körning)' : 'Klart'}</p>
              {running && deadlineMs && (
                <p className="inline-flex items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-xs font-medium tabular-nums">
                  <Clock3 className="size-3.5" />
                  {Math.ceil(remainingMs / 1000)} s kvar
                </p>
              )}
            </div>
            {(cycleNote || progress?.note) && (
              <p className="rounded-lg border border-border bg-accent/30 px-3 py-2 text-xs text-muted-foreground">
                {progress?.note || cycleNote}
              </p>
            )}
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-md border border-border px-2 py-2">
                <p className="text-lg font-semibold tabular-nums">{scanStats.found}</p>
                <p className="text-[11px] text-muted-foreground">råa träffar</p>
              </div>
              <div className="rounded-md border border-border px-2 py-2">
                <p className="text-lg font-semibold tabular-nums">{scanStats.filtered}</p>
                <p className="text-[11px] text-muted-foreground">hårda grundfilter</p>
              </div>
              <div className="rounded-md border border-border px-2 py-2">
                <p className="text-lg font-semibold tabular-nums">{result?.fetched ?? progress?.fetched ?? 0}</p>
                <p className="text-[11px] text-muted-foreground">nya kandidater</p>
              </div>
            </div>
            {Object.keys(scanStats.reasons).length > 0 && (
              <p className="text-xs text-muted-foreground">
                Bortsorterat: {Object.entries(scanStats.reasons).map(([reason, count]) => `${reason.replaceAll('_', ' ')} ${count}`).join(' · ')}
              </p>
            )}
            <div className="space-y-3">
              {PHASES.map((ph, i) => {
                const phaseIdx = PHASE_ORDER.indexOf(ph.key);
                const active = running && currentPhaseIdx === phaseIdx;
                const done = !running ? !!result : currentPhaseIdx > phaseIdx;
                const count =
                  ph.key === 'FETCH'
                    ? (progress?.fetched ?? result?.fetched ?? 0)
                    : ph.key === 'SCORE'
                      ? (progress?.scored ?? result?.scored ?? 0)
                      : (progress?.generated ?? result?.generated ?? 0);
                const Icon = ph.icon;
                return (
                  <div key={ph.key} className="flex items-center gap-3">
                    <div
                      className={cn(
                        'grid size-8 place-items-center rounded-full',
                        active ? 'bg-foreground text-background' : done ? 'bg-emerald-100 text-emerald-700' : 'bg-accent text-muted-foreground',
                      )}
                    >
                      {active ? <Loader2 className="size-4 animate-spin" /> : done ? <CheckCircle2 className="size-4" /> : <Icon className="size-4" />}
                    </div>
                    <span className="flex-1 text-sm">{ph.label}</span>
                    <span className="text-sm font-medium tabular-nums">{count}{i === 0 ? ' jobb' : ''}</span>
                  </div>
                );
              })}
            </div>

            {/* Live activity — what the agent is actually doing, job by job. */}
            {recent.length > 0 && (
              <div className="border-t border-border pt-4">
                <p className="mb-2 text-xs font-medium text-muted-foreground">Aktivitet</p>
                <div className="max-h-64 space-y-1.5 overflow-auto">
                  {recent.map((j) => (
                    <div key={j.id} className="flex items-center gap-2 text-sm">
                      <span className="min-w-0 flex-1 truncate">
                        {j.title} <span className="text-muted-foreground">· {j.company}</span>
                      </span>
                      {typeof j.score === 'number' && (
                        <span className="shrink-0 tabular-nums text-xs text-muted-foreground">{Math.round(j.score * 100)}%</span>
                      )}
                      <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-[11px]">{statusLabel(j.status)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {result && (
              <div className="flex flex-wrap gap-2 border-t border-border pt-4">
                <Button render={<Link href="/applications" />}>Se ansökningar <ArrowRight className="size-4" /></Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* End only the active search session; pipeline data is durable. */}
      {plan && (
        <div className="flex justify-center">
          <Button variant="ghost" size="sm" onClick={reset} disabled={resetting || running} className="text-muted-foreground">
            {resetting ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}
            Avsluta session & börja ny
          </Button>
        </div>
      )}
    </div>
  );
}
