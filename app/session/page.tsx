'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Play, Loader2, Search, FileSearch, PenLine, CheckCircle2, RotateCcw, ArrowRight, Database } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { createClient } from '@/lib/supabase/client';

const GMAIL_SCOPES = 'email profile https://www.googleapis.com/auth/gmail.send';

interface Plan {
  queries: string[];
  sources: string[];
  hasCv: boolean;
  hasKey: boolean;
  minScore: number;
  autoApply?: boolean;
  canAutoSend?: boolean;
  gmailConnected?: boolean;
}
interface RunState {
  status: string;
  phase: string;
  fetched: number;
  scored: number;
  generated: number;
}

const LENGTHS = [
  { id: 'quick', label: 'Snabb', limit: 5, hint: '~5 jobb' },
  { id: 'normal', label: 'Normal', limit: 15, hint: '~15 jobb' },
  { id: 'deep', label: 'Djup', limit: 30, hint: '~30 jobb' },
] as const;

const DURATIONS = [
  { id: 'once', label: 'En körning', minutes: 0, hint: '~1 min' },
  { id: 'ten', label: '10 minuter', minutes: 10, hint: 'fler utkast' },
  { id: 'fifteen', label: '15 minuter', minutes: 15, hint: 'mest täckning' },
] as const;

const nowMs = () => Date.now();

/** Rough up-front estimate so the user knows what they'll get and what it costs. */
function estimate(limit: number, minutes: number) {
  const cycles = minutes === 0 ? 1 : Math.max(1, Math.round((minutes * 60) / 45));
  const fetched = Math.min(limit * (minutes === 0 ? 1 : 2), 60); // sourcing saturates
  const matches = Math.round(fetched * 0.5); // ~half clear the match threshold
  const draftsPerCycle = Math.max(1, Math.round(limit / 5));
  const drafts = Math.min(draftsPerCycle * cycles, matches);
  // DeepSeek pricing is tiny: ~score $0.0003/job, ~strategy+letter+critique $0.0015/draft.
  const usd = fetched * 0.0003 + drafts * 0.0015;
  return { fetched, matches, drafts, usd };
}

const PHASES = [
  { key: 'FETCH', label: 'Hämtar jobb', icon: Search },
  { key: 'SCORE', label: 'Poängsätter', icon: FileSearch },
  { key: 'GENERATE', label: 'Skriver utkast', icon: PenLine },
];
const PHASE_ORDER = ['FETCH', 'SCORE', 'RANK', 'GENERATE'];

export default function SessionPage() {
  const queryClient = useQueryClient();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [length, setLength] = useState<(typeof LENGTHS)[number]['id']>('normal');
  const [duration, setDuration] = useState<(typeof DURATIONS)[number]['id']>('once');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunState | null>(null);
  const [result, setResult] = useState<{ fetched: number; scored: number; generated: number; status: string } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [autoApply, setAutoApply] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadPlan = useCallback(() => {
    fetch('/api/session')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        setPlan(d);
        setAutoApply(Boolean(d.autoApply));
      })
      .catch(() => {});
  }, []);

  async function connectGmail() {
    const supabase = createClient();
    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        scopes: GMAIL_SCOPES,
        queryParams: { access_type: 'offline', prompt: 'consent' },
        redirectTo: `${location.origin}/auth/callback?next=${encodeURIComponent('/session')}`,
      },
    });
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

  useEffect(() => {
    loadPlan();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [loadPlan]);

  const limit = LENGTHS.find((l) => l.id === length)!.limit;
  const minutes = DURATIONS.find((d) => d.id === duration)!.minutes;
  const est = estimate(limit, minutes);
  const ready = plan && plan.hasCv && plan.hasKey && plan.queries.length > 0;

  async function start() {
    if (!ready) return;
    setRunning(true);
    setResult(null);
    setProgress({ status: 'RUNNING', phase: 'FETCH', fetched: 0, scored: 0, generated: 0 });

    pollRef.current = setInterval(async () => {
      try {
        const r = await fetch('/api/runs/active').then((x) => x.json());
        if (r.run) setProgress(r.run);
      } catch {
        // ignore transient poll errors
      }
    }, 1500);

    const deadline = nowMs() + minutes * 60_000;
    let last: { fetched: number; scored: number; generated: number; status: string } | null = null;
    try {
      // Timed run: repeat cycles (each resumes the agent) until the duration
      // elapses or a cycle does no useful work. "En körning" runs exactly once.
      do {
        const res = await fetch('/api/run-agent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ limit }),
        });
        const data = await res.json().catch(() => ({ success: false }));
        if (data.success === false) {
          if (!last) toast.error(data.error?.includes('running') ? 'En körning pågår redan.' : 'Körningen misslyckades.');
          break;
        }
        const s = data.stats ?? { fetched: 0, scored: 0, generated: 0 };
        last = { ...s, status: data.status };
        setResult(last);
        // Stop early if a completed cycle produced nothing new to do.
        if (data.status === 'COMPLETED' && s.generated === 0 && s.scored === 0) break;
      } while (nowMs() < deadline);

      if (last) {
        if (last.fetched === 0) toast.warning('Hittade inga jobb — källan kan vara trög, försök igen.');
        else toast.success(`Klart · ${last.generated} utkast skrivna`);
      }
      await queryClient.invalidateQueries();
    } catch {
      toast.error('Körningen misslyckades.');
    } finally {
      if (pollRef.current) clearInterval(pollRef.current);
      setRunning(false);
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
      toast.success('Rensat — du börjar om från ren tavla.');
      loadPlan();
    } catch {
      toast.error('Kunde inte rensa.');
    } finally {
      setResetting(false);
    }
  }

  const currentPhaseIdx = progress ? PHASE_ORDER.indexOf(progress.phase) : -1;

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 md:p-8">
      <PageHeader title="Kör agenten" description="Se exakt vad AI:n gör innan du startar, välj hur länge den jobbar, och följ den live." />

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
              <p className="text-sm font-medium">AI:n kommer söka efter</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {plan!.queries.map((q) => (
                  <span key={q} className="rounded-full bg-accent px-3 py-1 text-sm font-medium">{q}</span>
                ))}
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Database className="size-3.5" />
                Källor: {plan!.sources.length ? plan!.sources.join(', ') : 'Platsbanken'} · matchtröskel {Math.round(plan!.minScore * 100)}%
              </p>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium">Hur djupt?</p>
              <div className="grid grid-cols-3 gap-2">
                {LENGTHS.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setLength(l.id)}
                    disabled={running}
                    className={cn(
                      'rounded-lg border px-3 py-2.5 text-center transition-colors',
                      length === l.id ? 'border-foreground bg-accent' : 'border-border hover:bg-accent/50',
                    )}
                  >
                    <div className="text-sm font-medium">{l.label}</div>
                    <div className="text-xs text-muted-foreground">{l.hint}</div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium">Hur länge ska den jobba?</p>
              <div className="grid grid-cols-3 gap-2">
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

            {/* Auto-apply mode */}
            <div className="rounded-lg border border-border p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">Skicka ansökningar automatiskt</p>
                  <p className="text-xs text-muted-foreground">
                    {autoApply
                      ? 'Mejl-ansökningar skickas direkt (svar går till din e-post). Formulär kräver fortfarande ditt godkännande.'
                      : 'AI:n skriver utkast som du granskar och skickar med ett klick.'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoApply}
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
              {/* Gmail connection — required for the agent to send from your inbox. */}
              <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3">
                {plan?.gmailConnected ? (
                  <p className="flex items-center gap-1.5 text-xs text-emerald-700">
                    <CheckCircle2 className="size-3.5" /> Gmail anslutet — ansökningar skickas från din e-post.
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Anslut din Gmail så skickas mejl-ansökningar från din egen adress (svar går till dig).
                    </p>
                    <Button size="sm" variant="outline" onClick={() => void connectGmail()} className="shrink-0">
                      Anslut Gmail
                    </Button>
                  </>
                )}
              </div>
            </div>

            {/* Up-front estimate */}
            <div className="rounded-lg border border-border bg-accent/30 p-4">
              <p className="text-sm font-medium">Uppskattat resultat</p>
              <div className="mt-2 grid grid-cols-3 gap-2 text-center">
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
                Uppskattad kostnad: <span className="font-medium text-foreground">~${est.usd.toFixed(3)}</span> med din API-nyckel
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
            <p className="text-sm font-medium">{running ? 'Pågår…' : result?.status === 'PARTIAL' ? 'Pausad (fortsätter nästa körning)' : 'Klart'}</p>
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

            {result && (
              <div className="flex flex-wrap gap-2 border-t border-border pt-4">
                <Button render={<Link href="/applications" />}>Se utkasten <ArrowRight className="size-4" /></Button>
                <Button variant="outline" render={<Link href="/jobs" />}>Jobbtavlan</Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Start over */}
      {plan && (
        <div className="flex justify-center">
          <Button variant="ghost" size="sm" onClick={reset} disabled={resetting || running} className="text-muted-foreground">
            {resetting ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}
            Rensa jobb & börja om
          </Button>
        </div>
      )}
    </div>
  );
}
