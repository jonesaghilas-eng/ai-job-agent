'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type ColumnDef, flexRender, getCoreRowModel, getFilteredRowModel, getSortedRowModel,
  type SortingState, useReactTable,
} from '@tanstack/react-table';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowUpDown, Briefcase, MapPin, FileText, Target, Send, Check, X, ArrowUpRight, ListChecks,
  Copy, ExternalLink, PenLine, Loader2, RotateCcw, AlertTriangle, ShieldCheck,
  MailCheck,
} from 'lucide-react';
import {
  useApplyRuns, useApplyWorklist, useJobs, useProfile, useWaitpoints, parseStrategy,
  type ApplyTask, type Job, type Waitpoint, type WorkItem,
} from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { ScoreRing } from '@/components/ui/score-ring';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { LiveActivity } from '@/components/app/live-activity';

const statusVariant = (status: string): 'default' | 'secondary' | 'destructive' | 'outline' => {
  if (status === 'APPLIED') return 'default';
  if (status === 'APPROVED') return 'secondary';
  if (['REJECTED', 'DISCARDED', 'FAILED', 'SUBMIT_UNVERIFIED'].includes(status)) return 'destructive';
  if (status === 'DRAFTED') return 'secondary';
  return 'outline';
};

const NON_APPLIABLE_STATUSES = ['APPLIED', 'APPROVED', 'REJECTED', 'DISCARDED'];

function statusLabel(status: string, verification?: Job['submission_verification']): string {
  const labels: Record<string, string> = {
    APPROVED: 'köad för worker',
    APPLIED: verification === 'VERIFIED' ? 'verifierat skickad' : 'historiskt markerad',
    SUBMIT_UNVERIFIED: 'osäker submit',
    DRAFTED: 'utkast',
    REJECTED: 'avböjd',
    DISCARDED: 'borttagen',
    FAILED: 'fel',
  };
  return labels[status] ?? status.toLowerCase().replaceAll('_', ' ');
}

function waitpointPrompt(prompt: unknown): {
  liveViewUrl?: string | null;
  provider?: string | null;
  summary?: string | null;
  applyUrl?: string | null;
  missing?: { label?: string; reason?: string; required?: boolean }[];
} {
  return prompt && typeof prompt === 'object'
    ? (prompt as {
        liveViewUrl?: string | null;
        provider?: string | null;
        summary?: string | null;
        applyUrl?: string | null;
        missing?: { label?: string; reason?: string; required?: boolean }[];
      })
    : {};
}

function waitpointNeedsEmailVerification(prompt: ReturnType<typeof waitpointPrompt>): boolean {
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''} ${(prompt.missing ?? []).map((m) => `${m.label ?? ''} ${m.reason ?? ''}`).join(' ')}`.toLowerCase();
  return /email_or_2fa|2fa|mfa|verification|verifier|bekräft|e-?post|sms|kod|code|magic link/.test(text);
}

function displayWaitpointSummary(prompt: ReturnType<typeof waitpointPrompt>): string | null {
  if (waitpointNeedsEmailVerification(prompt)) {
    return 'E-postverifiering krävs. Workern försökte automatiskt; klistra in kod/magic-link eller kör automatiskt igen när inbox/Gmail är ansluten.';
  }
  return prompt.summary ?? null;
}

function waitpointCopy(kind: string, prompt?: ReturnType<typeof waitpointPrompt>) {
  if (kind === 'SOLVE_CAPTCHA') {
    return { text: 'CAPTCHA kräver dig — öppna live browser, lös och fortsätt', action: 'Done, fortsätt' };
  }
  if (prompt && waitpointNeedsEmailVerification(prompt)) {
    return { text: 'E-postverifiering krävs — kod/magic-link eller automatiskt återförsök', action: 'Försök igen' };
  }
  if (kind === 'ANSWER_QUESTION') {
    return { text: 'Hård blocker: sann info eller verifiering krävs', action: 'Klart, fortsätt' };
  }
  if (kind === 'CONFIRM_SUBMIT') {
    return { text: 'Autopilot-submit förberedd', action: 'Fortsätt' };
  }
  return { text: 'Hård blocker', action: 'Fortsätt' };
}

function derivedWaitpointQuestions(prompt: ReturnType<typeof waitpointPrompt>): { label: string; transient: boolean }[] {
  const missing = prompt.missing ?? [];
  const isEmailVerification = waitpointNeedsEmailVerification(prompt);
  const explicit = missing
    .map((m) => {
      const rawLabel = (m.label ?? '').trim();
      const label = isEmailVerification && /^(login\/konto|login|konto)$/i.test(rawLabel)
        ? 'Verifieringskod eller magic link från e-post/SMS'
        : rawLabel;
      return { label, transient: /kod|code|2fa|mfa|verifier|bekräft|login|konto|magic link|bankid/i.test(`${label} ${m.reason ?? ''}`) };
    })
    .filter((q, index, arr) => q.label && q.label.length <= 120 && arr.findIndex((x) => x.label === q.label) === index)
    .filter((q) => !/^captcha$/i.test(q.label));
  if (explicit.length > 0) return explicit.slice(0, 6);
  if (isEmailVerification) {
    return [{ label: 'Verifieringskod eller magic link från e-post/SMS', transient: true }];
  }
  const text = `${prompt.summary ?? ''} ${prompt.provider ?? ''}`.toLowerCase();
  if (/login|konto|account|sign in|logga in/.test(text)) {
    return [{ label: 'Vad saknas för login/konto på sidan?', transient: true }];
  }
  return [];
}

function errorDetail(error: Job['latest_error']): string {
  if (!error) return '';
  const payload = error.payload;
  if (payload && typeof payload === 'object') {
    const p = payload as { detail?: unknown; reason?: unknown; stage?: unknown; step?: unknown };
    const parts = [p.step ?? p.stage, p.detail ?? p.reason].filter(Boolean).map(String);
    if (parts.length > 0) return parts.join(': ');
  }
  return 'Worker-fel utan detaljer.';
}

function eventTitle(event: NonNullable<Job['recent_events']>[number]): string {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  if (event.type === 'WORKER_STEP' && typeof payload.step === 'string') return payload.step;
  if (event.type === 'SUBMITTED') return 'Bekräftat skickad';
  if (event.type === 'QUEUED') return 'Köad för worker';
  if (event.type === 'WAITPOINT_CREATED') return 'Parkerad för åtgärd';
  if (event.type === 'WAITPOINT_RESOLVED') return 'Åtgärd godkänd';
  if (event.type === 'ERROR') return 'Fel';
  return event.type;
}

function eventDetail(event: NonNullable<Job['recent_events']>[number]): string {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
  return [payload.detail, payload.reason, payload.externalRef].filter((v): v is string => typeof v === 'string' && v.length > 0).join(' · ');
}

// The worker builds the report summary as one "· "-joined line (status,
// verification, engine, filled fields, CV, blockers, reason, next step,
// duration) — readable as a log line, but it renders as an unbroken wall of
// text. Split it back into its parts so "Orsak"/"Nästa steg" stand out and the
// rest reads as a short list instead of one paragraph.
function parseReportSummary(summary: string): { status: string; minutes: string | null; details: string[]; reason: string | null; nextStep: string | null } {
  const segments = summary.split(' · ').map((s) => s.trim()).filter(Boolean);
  const status = segments.shift() ?? summary;
  let minutes: string | null = null;
  let reason: string | null = null;
  let nextStep: string | null = null;
  const details: string[] = [];
  for (const segment of segments) {
    if (/^\d+\s*min$/.test(segment)) { minutes = segment; continue; }
    if (segment.startsWith('Orsak:')) { reason = segment.slice('Orsak:'.length).trim(); continue; }
    if (segment.startsWith('Nästa steg:')) { nextStep = segment.slice('Nästa steg:'.length).trim(); continue; }
    details.push(segment);
  }
  return { status, minutes, details, reason, nextStep };
}

function eventPayload(event: NonNullable<Job['recent_events']>[number]): Record<string, unknown> {
  return event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
}

function latestWorkerReport(job: Job | null): { summary: string; answers: { q: string; a: string }[]; at: string } | null {
  const event = job?.recent_events?.find((e) => {
    const payload = eventPayload(e);
    return e.type === 'WORKER_STEP' && payload.step === 'Slutrapport';
  });
  if (!event) return null;
  const payload = eventPayload(event);
  const data = payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : {};
  const answers = Array.isArray(data.answers)
    ? data.answers
        .filter((x): x is { q: string; a: string } => Boolean(x && typeof x === 'object' && typeof (x as { q?: unknown }).q === 'string' && typeof (x as { a?: unknown }).a === 'string'))
        .slice(0, 30)
    : [];
  return {
    summary: typeof payload.detail === 'string' ? payload.detail : 'Slutrapport skapad.',
    answers,
    at: event.occurred_at,
  };
}

function missingInfoEvents(job: Job | null): { label: string; fields: { key: string; label: string }[]; at: string }[] {
  return (job?.recent_events ?? [])
    .filter((e) => eventPayload(e).step === 'Behöver mer profilinfo')
    .map((e) => {
      const payload = eventPayload(e);
      const data = payload.data && typeof payload.data === 'object' ? payload.data as Record<string, unknown> : {};
      const fields = Array.isArray(data.fields)
        ? data.fields.filter((x): x is { key: string; label: string } => Boolean(x && typeof x === 'object' && typeof (x as { key?: unknown }).key === 'string' && typeof (x as { label?: unknown }).label === 'string'))
        : [];
      return {
        label: typeof payload.detail === 'string' ? payload.detail : fields.map((f) => f.label).join(' · '),
        fields,
        at: e.occurred_at,
      };
    });
}

function taskStatusLabel(status: string, phase?: string | null): string {
  const labels: Record<string, string> = {
    QUEUED: 'Väntar i kö',
    PREPARING: 'Förbereder',
    BROWSER_RUNNING: 'Arbetar i browser',
    RETRY_SCHEDULED: 'Retry planerad',
    BLOCKED_HUMAN: 'Behöver info/verifiering',
    SUBMIT_UNVERIFIED: 'Submit osäker',
    SUBMITTED_VERIFIED: 'Verifierat skickad',
    FAILED: 'Misslyckades',
    SKIPPED: 'Hoppad',
  };
  return `${labels[status] ?? status}${phase ? ` · ${phase.replaceAll('_', ' ').toLowerCase()}` : ''}`;
}

export default function ApplicationsPage() {
  const { data, isLoading, isError } = useJobs();
  const { data: wpData } = useWaitpoints();
  const { data: applyRunsData } = useApplyRuns();
  const { data: worklist } = useApplyWorklist();
  const { data: profileData } = useProfile();
  const queryClient = useQueryClient();
  const jobs = useMemo(() => data?.jobs ?? [], [data]);
  const waitpoints = useMemo(() => wpData?.waitpoints ?? [], [wpData?.waitpoints]);
  const latestRun = applyRunsData?.runs?.[0] ?? null;
  const profile = profileData?.profile as {
    email?: string | null;
    gmail_email?: string | null;
    counts?: { jobs?: number; applications?: number; openWaitpoints?: number; applyRuns?: number };
    preferences?: { apply_requests?: { key: string; label: string }[] };
  } | undefined;
  const profileRequests = profile?.preferences?.apply_requests ?? [];
  const [confirming, setConfirming] = useState<string | null>(null);
  const [answeringWaitpoint, setAnsweringWaitpoint] = useState<string | null>(null);
  const [checkingInboxWaitpoint, setCheckingInboxWaitpoint] = useState<string | null>(null);
  const [autoCheckedInboxWaitpoints, setAutoCheckedInboxWaitpoints] = useState<Set<string>>(() => new Set());
  const [waitpointAnswers, setWaitpointAnswers] = useState<Record<string, Record<string, string>>>({});

  async function confirmWaitpoint(wp: Waitpoint) {
    setConfirming(wp.id);
    const id = toast.loading(wp.kind === 'CONFIRM_SUBMIT' ? 'Godkänner…' : 'Fortsätter workern…');
    try {
      const res = await fetch('/api/waitpoints/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: wp.id, resolution: { confirmed: true } }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.ok && json.success) {
        toast.success(wp.kind === 'CONFIRM_SUBMIT' ? 'Godkänd — agenten skickar.' : 'Klart — agenten fortsätter.', { id });
      }
      else toast.error(json.error ?? 'Kunde inte godkänna.', { id });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['waitpoints'] }),
        queryClient.invalidateQueries({ queryKey: ['activity'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['apply-runs'] }),
      ]);
    } catch {
      toast.error('Kunde inte godkänna.', { id });
    } finally {
      setConfirming(null);
    }
  }

  async function answerWaitpoint(wp: Waitpoint, questions: string[]) {
    const answers = questions
      .map((q) => ({ label: q, value: (waitpointAnswers[wp.id]?.[q] ?? '').trim(), transient: /kod|code|2fa|mfa|verifier|bekräft|login|konto|magic link|bankid/i.test(q) }))
      .filter((a) => a.value.length > 0);
    if (answers.length === 0) return;
    setAnsweringWaitpoint(wp.id);
    const id = toast.loading('Sparar svar och återköar jobbet…');
    try {
      const res = await fetch('/api/waitpoints/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: wp.id, answers }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.ok && json.success) {
        toast.success('Svar sparade — workern försöker igen med ny information.', { id });
      } else {
        toast.error(json.error ?? 'Kunde inte spara svar.', { id });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['waitpoints'] }),
        queryClient.invalidateQueries({ queryKey: ['activity'] }),
        queryClient.invalidateQueries({ queryKey: ['worklist'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['apply-runs'] }),
      ]);
    } catch {
      toast.error('Kunde inte spara svar.', { id });
    } finally {
      setAnsweringWaitpoint(null);
    }
  }

  const checkInboxVerification = useCallback(async (wp: Waitpoint) => {
    if (checkingInboxWaitpoint) return;
    setCheckingInboxWaitpoint(wp.id);
    const id = toast.loading('Letar efter verifieringskod eller magic link i Gmail…');
    try {
      const res = await fetch('/api/waitpoints/inbox-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: wp.id }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !json.success) throw new Error(json.error ?? 'Kunde inte kontrollera Gmail.');

      if (json.found) {
        toast.success('Hittade verifieringen i Gmail — workern försöker igen automatiskt.', { id });
      } else if (json.needsReconnect || json.verification?.reason === 'gmail_not_connected' || json.verification?.reason === 'permission_denied') {
        toast.warning('Gmail behöver kopplas om med läsbehörighet. Tryck Koppla om Gmail på blockern.', { id });
      } else if (json.alreadyResolved) {
        toast.info('Den här blockern är redan löst. Workern fortsätter från kön.', { id });
      } else {
        toast.info('Ingen kod eller magic link hittades ännu. Vänta några sekunder och försök igen, eller klistra in den här.', { id });
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['waitpoints'] }),
        queryClient.invalidateQueries({ queryKey: ['activity'] }),
        queryClient.invalidateQueries({ queryKey: ['worklist'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['apply-runs'] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Kunde inte kontrollera Gmail.', { id });
    } finally {
      setCheckingInboxWaitpoint(null);
    }
  }, [checkingInboxWaitpoint, queryClient]);

  async function reconnectGmail() {
    location.href = '/api/gmail/connect?next=/applications';
  }

  useEffect(() => {
    if (checkingInboxWaitpoint) return;
    const wp = waitpoints.find((item) => {
      if (autoCheckedInboxWaitpoints.has(item.id)) return false;
      return waitpointNeedsEmailVerification(waitpointPrompt(item.prompt));
    });
    if (!wp) return;
    setAutoCheckedInboxWaitpoints((current) => new Set(current).add(wp.id));
    void checkInboxVerification(wp);
  }, [autoCheckedInboxWaitpoints, checkInboxVerification, checkingInboxWaitpoint, waitpoints]);

  const [sorting, setSorting] = useState<SortingState>([{ id: 'score', desc: true }]);
  const [globalFilter, setGlobalFilter] = useState('');
  const [selected, setSelected] = useState<Job | null>(null);
  const [applying, setApplying] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // Live apply visualizer: per-job progress so you SEE what the agent is doing.
  const [runLog, setRunLog] = useState<{ id: string; title: string; status: string; detail?: string }[]>([]);
  // Scoring the FETCHED backlog (jobs the run never got to — they show "—").
  const [scoring, setScoring] = useState(false);
  const [scoreMsg, setScoreMsg] = useState<string | null>(null);
  const [verifyingGmail, setVerifyingGmail] = useState(false);

  const jobById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const taskByJobId = useMemo(() => new Map((latestRun?.tasks ?? []).map((t) => [t.job_id, t])), [latestRun]);
  const unscoredCount = useMemo(() => jobs.filter((j) => j.score === null || j.score === undefined).length, [jobs]);
  const unverifiedCount = useMemo(() => jobs.filter((j) => j.status === 'SUBMIT_UNVERIFIED').length, [jobs]);

  // Drain the unscored backlog: call /api/score/backlog repeatedly (25/batch) until
  // nothing is left, showing a live count. This is why jobs stop showing "—".
  async function scoreAll() {
    if (scoring) return;
    setScoring(true);
    let total = 0;
    try {
      for (let i = 0; i < 60; i++) {
        const res = await fetch('/api/score/backlog', { method: 'POST' });
        const d = await res.json().catch(() => ({ success: false }));
        if (!res.ok || !d.success) {
          setScoreMsg(d.error ?? 'Kunde inte poängsätta.');
          break;
        }
        total += d.scored ?? 0;
        setScoreMsg(`Poängsatte ${total} jobb… ${d.remaining} kvar`);
        await queryClient.invalidateQueries();
        if (!d.remaining || d.scored === 0) {
          setScoreMsg(`Klart — ${total} jobb poängsatta.`);
          break;
        }
      }
    } catch {
      setScoreMsg('Kunde inte poängsätta (nätverksfel).');
    } finally {
      setScoring(false);
    }
  }

  async function verifyGmailConfirmations() {
    if (verifyingGmail) return;
    setVerifyingGmail(true);
    const id = toast.loading('Söker arbetsgivar-/portalkvitton i Gmail…');
    try {
      const res = await fetch('/api/apply/verify-gmail', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 50 }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !json.success) throw new Error(json.error ?? 'Gmail-verifiering misslyckades.');
      const sweep = json.sweep ?? {};
      const reconnect = Array.isArray(sweep.needsReconnect) ? sweep.needsReconnect.length : 0;
      if ((sweep.verified ?? 0) > 0) {
        toast.success(`Verifierade ${sweep.verified} ansökan/ansökningar via Gmail-kvitto.`, { id });
      } else if (reconnect > 0) {
        toast.warning('Gmail behöver kopplas om med läsbehörighet för kvittoverifiering.', { id });
      } else {
        toast.info(`Inga nya kvitton hittades (${sweep.checked ?? 0} osäkra kontrollerade).`, { id });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['activity'] }),
        queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        queryClient.invalidateQueries({ queryKey: ['apply-runs'] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Gmail-verifiering misslyckades.', { id });
    } finally {
      setVerifyingGmail(false);
    }
  }

  // Any job that isn't already applied/rejected can be applied to (a draft is
  // written on the fly if it doesn't have one yet).
  const draftableIds = useMemo(() => jobs.filter((j) => !NON_APPLIABLE_STATUSES.includes(j.status)).map((j) => j.id), [jobs]);
  const pickedDraftable = useMemo(() => [...picked].filter((id) => draftableIds.includes(id)), [picked, draftableIds]);

  const togglePick = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  // Start one durable autopilot run. The worker leases tasks from this queue, so
  // one CAPTCHA/login/blocker parks that job while the rest of the run continues.
  async function applyJobs(ids: string[]) {
    if (applying) return;
    const targets = ids.length ? ids : draftableIds;
    if (targets.length === 0) return;
    setApplying(true);
    setRunLog(targets.map((id) => ({ id, title: jobById.get(id)?.title ?? 'Jobb', status: 'pending' })));
    try {
      const res = await fetch('/api/apply/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobIds: targets, mode: 'FULL_AUTOPILOT', speedProfile: 'AGGRESSIVE_HUMAN', maxJobs: 100 }),
      });
      const d = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !d.success) {
        setRunLog((prev) => prev.map((r) => ({ ...r, status: 'failed', detail: d.error ?? 'kunde inte starta run' })));
        toast.error(d.error ?? 'Kunde inte starta autopilot.');
      } else {
        const tasks = Array.isArray(d.run?.tasks) ? d.run.tasks : [];
        setRunLog((prev) => prev.map((r) => {
          const task = tasks.find((t: { job_id: string }) => t.job_id === r.id);
          return { ...r, status: task?.status ?? 'queued_browser', detail: task?.phase ?? undefined };
        }));
        toast.success(`Autopilot startad: ${d.summary?.browserQueued ?? tasks.length} jobb köade.`);
      }
    } catch {
      setRunLog((prev) => prev.map((r) => ({ ...r, status: 'failed', detail: 'nätverksfel' })));
    }
    setApplying(false);
    setPicked(new Set());
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['jobs'] }),
      queryClient.invalidateQueries({ queryKey: ['apply-runs'] }),
      queryClient.invalidateQueries({ queryKey: ['activity'] }),
    ]);
  }

  const columns = useMemo<ColumnDef<Job>[]>(
    () => [
      {
        id: 'select',
        header: '',
        cell: ({ row }) => {
          const j = row.original;
          const appliable = !NON_APPLIABLE_STATUSES.includes(j.status);
          return (
            <input
              type="checkbox"
              aria-label="Välj jobb"
              disabled={!appliable}
              checked={picked.has(j.id)}
              onClick={(e) => e.stopPropagation()}
              onChange={() => togglePick(j.id)}
              className="size-4 cursor-pointer accent-[var(--brand)] disabled:opacity-30"
            />
          );
        },
      },
      {
        accessorKey: 'title',
        header: 'Role',
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="truncate font-medium">{row.original.title}</p>
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
              <Briefcase className="size-3.5 shrink-0" aria-hidden="true" />
              {row.original.company}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'location',
        header: 'Location',
        cell: ({ getValue }) => (
          <span className="text-sm text-muted-foreground">{(getValue() as string) || '—'}</span>
        ),
      },
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ getValue, row }) => {
          const s = getValue() as string;
          return <Badge variant={statusVariant(s)}>{statusLabel(s, row.original.submission_verification)}</Badge>;
        },
      },
      {
        accessorKey: 'score',
        header: 'Match',
        cell: ({ getValue }) => {
          const v = getValue() as number | null;
          return v === null ? <span className="text-muted-foreground">—</span> : <ScoreRing value={v} size={34} />;
        },
        sortUndefined: 'last',
      },
      {
        id: 'report',
        header: 'Logg',
        cell: ({ row }) => {
          const j = row.original;
          const hasReport = Boolean(latestWorkerReport(j));
          const hasProblem = Boolean(j.latest_error) || ['FAILED', 'SUBMIT_UNVERIFIED', 'APPLIED'].includes(j.status);
          if (!hasReport && !hasProblem) return <span className="text-xs text-muted-foreground">—</span>;
          return (
            <Button
              size="sm"
              variant="outline"
              onClick={(e) => {
                e.stopPropagation();
                setSelected(j);
              }}
            >
              <FileText className="size-4" aria-hidden="true" />
              Rapport
            </Button>
          );
        },
      },
    ],
    [picked],
  );

  const table = useReactTable({
    data: jobs,
    columns,
    state: { sorting, globalFilter },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    globalFilterFn: 'includesString',
  });

  return (
    <div className="mx-auto max-w-[1400px] px-5 py-7 sm:px-7">
      <PageHeader
        eyebrow="Pipeline"
        title="Ansökningar"
        description="Styr urvalet, följ workern och se verifierade resultat i en sammanhängande pipeline."
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto lg:justify-end">
            <Input
              placeholder="Sök roll eller företag…"
              value={globalFilter}
              onChange={(e) => setGlobalFilter(e.target.value)}
              className="h-9 min-w-52 flex-1 lg:w-60 lg:flex-none"
            />
            {unscoredCount > 0 && (
              <Button size="sm" variant="outline" disabled={scoring} onClick={scoreAll}>
                {scoring ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Target className="size-4" aria-hidden="true" />}
                Poängsätt alla ({unscoredCount})
              </Button>
            )}
            {unverifiedCount > 0 && (
              <Button size="sm" variant="outline" disabled={verifyingGmail} onClick={verifyGmailConfirmations}>
                {verifyingGmail ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <MailCheck className="size-4" aria-hidden="true" />}
                Verifiera via Gmail ({unverifiedCount})
              </Button>
            )}
            <Button
              size="sm"
              disabled={applying || draftableIds.length === 0}
              onClick={() => applyJobs(pickedDraftable)}
            >
              {applying ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Send className="size-4" aria-hidden="true" />}
              {pickedDraftable.length > 0
                ? `Ansök till valda (${pickedDraftable.length})`
                : `Ansök till alla (${draftableIds.length})`}
            </Button>
          </div>
        }
      />

      {/* THE operations view: the manus-style live visualizer with the numbered
          work queue, blockers with inline answers, and quality reports — one card. */}
      <LiveActivity className="mb-6" />

      {profileRequests.length > 0 && (
        <div className="mb-6 rounded-xl border border-amber-300 bg-amber-50/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-amber-950">Agenten behöver mer profilinfo ({profileRequests.length})</p>
              <p className="mt-1 text-xs text-amber-800">
                Dessa fält kom från riktiga formulär. Fyll dem i Profilen så kommande ansökningar går smidigare automatiskt.
              </p>
            </div>
            <Button size="sm" variant="outline" render={<a href="/profile" />}>
              Öppna profil <ArrowUpRight className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {profileRequests.slice(0, 10).map((field) => <Badge key={field.key} variant="outline">{field.label}</Badge>)}
          </div>
        </div>
      )}

      {/* Stat cards removed: everything they said is already in Uppdrag & turordning
          (one panel, one truth). Minimal UI per user request. */}

      {/* Scoring backlog progress. */}
      {scoreMsg && (
        <div className="mb-6 flex items-center gap-2 rounded-xl border border-border bg-card p-4 text-sm">
          {scoring && <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />}
          <span>{scoreMsg}</span>
        </div>
      )}

      {/* Folded-in confirm queue (was the separate "Waitpoints" screen). */}
      {waitpoints.length > 0 && (
        <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50/60 p-4">
          <p className="mb-2 text-sm font-medium text-amber-900">Väntar på din bekräftelse ({waitpoints.length})</p>
          <ul className="space-y-2">
            {waitpoints.map((wp) => {
              const j = jobs.find((x) => x.id === wp.job_key) ?? wp.job ?? null;
              const p = waitpointPrompt(wp.prompt);
              const fullJob = j?.id ? jobById.get(j.id) ?? null : null;
              const copy = waitpointCopy(wp.kind, p);
              const displaySummary = displayWaitpointSummary(p);
              const fallbackTitle = p.summary || [p.provider, p.applyUrl].filter(Boolean).join(' · ') || 'Ansökan behöver åtgärd';
              const questionDefs = derivedWaitpointQuestions(p);
              const questions = questionDefs.map((q) => q.label);
              const hasAnswers = questions.some((q) => (waitpointAnswers[wp.id]?.[q] ?? '').trim().length > 0);
              return (
                <li key={wp.id} className="rounded-lg bg-card px-3 py-3 text-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{j ? `${j.title} · ${j.company}` : fallbackTitle}</p>
                      <p className="mt-0.5 text-xs text-amber-800">{copy.text}</p>
                      {(p.provider || displaySummary) && (
                        <p className="mt-1 truncate text-xs text-muted-foreground">
                          {[p.provider, displaySummary && j ? displaySummary : null].filter(Boolean).join(' · ')}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-2">
                      {p.liveViewUrl && (
                        <Button size="sm" variant="outline" onClick={() => window.open(p.liveViewUrl ?? '', '_blank', 'noopener,noreferrer')}>
                          <ExternalLink className="size-4" /> Live browser
                        </Button>
                      )}
                      {!p.liveViewUrl && (p.applyUrl || j?.apply_target || j?.url) && (
                        <Button size="sm" variant="outline" onClick={() => window.open(p.applyUrl ?? j?.apply_target ?? j?.url ?? '', '_blank', 'noopener,noreferrer')}>
                          <ExternalLink className="size-4" /> Öppna ansökan
                        </Button>
                      )}
                      {fullJob && (
                        <Button size="sm" variant="outline" onClick={() => setSelected(fullJob)}>
                          <FileText className="size-4" /> Logg
                        </Button>
                      )}
                      {questions.length === 0 && (
                        <Button size="sm" disabled={confirming === wp.id} onClick={() => confirmWaitpoint(wp)}>
                          {confirming === wp.id ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} {copy.action}
                        </Button>
                      )}
                    </div>
                  </div>
                  {questions.length > 0 && (
                    <div className="mt-3 space-y-2 rounded-lg bg-amber-50 p-3">
                      <p className="text-xs text-amber-900">
                        {questionDefs.some((q) => q.transient)
                          ? 'Fyll verifieringskod/länk eller vad som saknas för just den här ansökan. Det sparas inte som återanvändbar profilinfo.'
                          : 'Fyll bara det som är sant. Svaren sparas i Ansökningsinfo och återanvänds automatiskt nästa gång.'}
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {questions.map((q) => (
                          <label key={q} className="block">
                            <span className="mb-1 block truncate text-xs font-medium text-amber-950" title={q}>{q}</span>
                            <Input
                              value={waitpointAnswers[wp.id]?.[q] ?? ''}
                              onChange={(e) => setWaitpointAnswers((current) => ({
                                ...current,
                                [wp.id]: { ...(current[wp.id] ?? {}), [q]: e.target.value },
                              }))}
                              placeholder={questionDefs.find((item) => item.label === q)?.transient ? 'Kod, magic link eller kort förklaring…' : 'Skriv ditt svar…'}
                              className="h-8 bg-white"
                            />
                          </label>
                        ))}
                      </div>
                      <div className="flex flex-wrap justify-end gap-2">
                        {questionDefs.some((q) => q.transient) && (
                          <>
                            {waitpointNeedsEmailVerification(p) && (
                              <>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={checkingInboxWaitpoint === wp.id}
                                  onClick={() => checkInboxVerification(wp)}
                                >
                                  {checkingInboxWaitpoint === wp.id ? <Loader2 className="size-4 animate-spin" /> : <MailCheck className="size-4" />}
                                  Kolla Gmail nu
                                </Button>
                                <Button size="sm" variant="outline" onClick={() => void reconnectGmail()}>
                                  <MailCheck className="size-4" />
                                  Koppla om Gmail
                                </Button>
                              </>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={confirming === wp.id}
                              onClick={() => confirmWaitpoint(wp)}
                            >
                              {confirming === wp.id ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}
                              Försök automatiskt igen
                            </Button>
                          </>
                        )}
                        <Button size="sm" disabled={answeringWaitpoint === wp.id || !hasAnswers} onClick={() => answerWaitpoint(wp, questions)}>
                          {answeringWaitpoint === wp.id ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                          Spara svar & försök igen
                        </Button>
                      </div>
                    </div>
                  )}
                  {questions.length === 0 && wp.kind === 'ANSWER_QUESTION' && (
                    <p className="mt-2 rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
                      Den här blockern saknar specifika fält i loggen. Öppna ansökan för kontroll eller tryck fortsätt så workern återköar med senaste patchlogik.
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <ApplyReportsPanel
        finished={worklist?.finished ?? []}
        onOpen={(jobId) => {
          const job = jobById.get(jobId);
          if (job) setSelected(job);
          else toast.info('Rapporten finns, men jobbet syns inte i aktuell lista ännu. Uppdatera sidan.');
        }}
      />

      {/* Live apply visualizer — see exactly what the agent does per job. */}
      {runLog.length > 0 && (
        <div className="mb-6 rounded-xl border border-border bg-card p-4">
          <p className="mb-2 text-sm font-medium">
            Ansökningskörning {applying ? '— pågår…' : '— klar'} ({runLog.filter((r) => r.status === 'sent').length} skickade ·{' '}
            {runLog.filter((r) => r.status === 'queued_browser').length} till webb-agent)
          </p>
          <ul className="max-h-72 space-y-1.5 overflow-auto">
            {runLog.map((r) => {
              const label =
                r.status === 'pending' ? 'Väntar'
                : r.status === 'working' ? 'Skriver brev & ansöker…'
                : r.status === 'QUEUED' ? 'Köad i autopilot'
                : r.status === 'BROWSER_RUNNING' ? 'Workern arbetar'
                : r.status === 'RETRY_SCHEDULED' ? 'Retry schemalagd'
                : r.status === 'BLOCKED_HUMAN' ? 'Parkerad blocker'
                : r.status === 'SUBMIT_UNVERIFIED' ? 'Submit osäker'
                : r.status === 'SUBMITTED_VERIFIED' ? 'Verifierat skickad'
                : r.status === 'sent' ? 'Skickad (mejl)'
                : r.status === 'queued_browser' ? 'Godkänd för webb-agenten'
                : r.status === 'needs_email_setup' ? 'Anslut Gmail för att skicka'
                : r.status === 'no_draft' ? 'Kunde inte skriva brev'
                : r.status === 'skipped' ? 'Hoppad (redan ansökt)'
                : 'Misslyckades';
              return (
                <li key={r.id} className="flex items-center gap-2 text-sm">
                  {r.status === 'working' && <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate">{r.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground" title={r.detail}>{label}</span>
                </li>
              );
            })}
          </ul>
          {runLog.some((r) => r.detail && (r.status === 'failed' || r.status === 'no_draft')) && (
            <p className="mt-2 text-xs text-muted-foreground">
              Detalj: {runLog.find((r) => r.detail && (r.status === 'failed' || r.status === 'no_draft'))?.detail}
            </p>
          )}
        </div>
      )}

      {isError ? (
        <EmptyState icon={ListChecks} title="Couldn't load applications" description="Please try again in a moment." />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}
        </div>
      ) : jobs.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-8">
          <EmptyState
            icon={ListChecks}
            title="Inga ansökningar på det här kontot"
            description={`Inloggad som ${profile?.email ?? profile?.gmail_email ?? 'okänt konto'}. Konton är separerade, så jobb från andra konton visas inte här.`}
          />
          <div className="mx-auto mt-4 grid max-w-xl grid-cols-4 gap-2 text-center text-xs text-muted-foreground">
            <div className="rounded-lg border border-border p-2"><p className="text-lg font-semibold text-foreground">{profile?.counts?.jobs ?? 0}</p><p>Jobb</p></div>
            <div className="rounded-lg border border-border p-2"><p className="text-lg font-semibold text-foreground">{profile?.counts?.applications ?? 0}</p><p>Ansökningar</p></div>
            <div className="rounded-lg border border-border p-2"><p className="text-lg font-semibold text-foreground">{profile?.counts?.applyRuns ?? 0}</p><p>Runs</p></div>
            <div className="rounded-lg border border-border p-2"><p className="text-lg font-semibold text-foreground">{profile?.counts?.openWaitpoints ?? 0}</p><p>Blockers</p></div>
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id}>
                  {hg.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.column.getCanSort() ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="inline-flex cursor-pointer items-center gap-1 hover:text-foreground"
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          <ArrowUpDown className="size-3" aria-hidden="true" />
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  onClick={() => setSelected(row.original)}
                  className="cursor-pointer"
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <JobDrawer
        key={selected?.id ?? 'empty'}
        job={selected}
        task={selected ? taskByJobId.get(selected.id) ?? null : null}
        profileRequests={profileRequests}
        onClose={() => setSelected(null)}
      />
    </div>
  );
}

function ApplyReportsPanel({ finished, onOpen }: { finished: WorkItem[]; onOpen: (jobId: string) => void }) {
  const reports = finished.filter((item) => item.report || item.answers.length > 0).slice(0, 8);
  if (reports.length === 0) return null;
  return (
    <section className="mb-6 rounded-xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="size-4 text-emerald-600" aria-hidden="true" />
            Slutrapporter
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Läs exakt vad workern gjorde och vilka fråga-svar som fanns i formuläret vid slutet.
          </p>
        </div>
        <Badge variant="outline">{reports.length} rapporter</Badge>
      </div>
      <ul className="space-y-2">
        {reports.map((item) => (
          <li key={item.taskId} className="rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{item.title ?? item.jobKey}</p>
                <p className="truncate text-xs text-muted-foreground">{item.company ?? 'Okänt företag'} · {taskStatusLabel(item.status, item.phase)}</p>
              </div>
              <Badge variant={item.status === 'SUBMITTED_VERIFIED' ? 'default' : item.status === 'FAILED' ? 'destructive' : 'secondary'}>
                {item.status === 'SUBMITTED_VERIFIED' ? 'Verifierad' : item.status === 'FAILED' ? 'Misslyckades' : item.status.toLowerCase().replaceAll('_', ' ')}
              </Badge>
            </div>
            {item.report && (() => {
              const parsed = parseReportSummary(item.report);
              if (item.status === 'SUBMITTED_VERIFIED') {
                return <p className="mt-2 text-sm text-emerald-700">Skickad och verifierad av portal eller arbetsgivarmejl.</p>;
              }
              return (
                <p className="mt-2 truncate text-sm text-muted-foreground" title={item.report}>
                  {parsed.status}{parsed.reason ? ` — ${parsed.reason}` : ''}
                </p>
              );
            })()}
            <div className="mt-2 flex justify-end">
              <Button size="sm" variant="outline" onClick={() => onOpen(item.jobId)}>
                <FileText className="size-4" aria-hidden="true" />
                Öppna full rapport
              </Button>
            </div>
            {item.answers.length > 0 && (
              <details className="mt-2 text-sm">
                <summary className="cursor-pointer font-medium text-brand">Visa vad som fylldes i ({item.answers.length})</summary>
                <dl className="mt-2 max-h-80 divide-y divide-border overflow-auto rounded-lg border border-border bg-card">
                  {item.answers.map((answer, index) => (
                    <div key={`${answer.q}-${index}`} className="grid gap-1 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                      <dt className="min-w-0 truncate text-muted-foreground" title={answer.q}>{answer.q}</dt>
                      <dd className="min-w-0 break-words font-medium">{answer.a}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function JobDrawer({ job, task, profileRequests, onClose }: { job: Job | null; task: ApplyTask | null; profileRequests: { key: string; label: string }[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [localLetter, setLocalLetter] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [savingLetter, setSavingLetter] = useState(false);
  const strategy = job ? parseStrategy(job.strategy_json) : null;
  const app = job?.applications?.[0];
  const letter = localLetter ?? (app?.cover_letter?.trim() || '');
  const isEmail = job?.apply_method === 'EMAIL' && Boolean(job.apply_target);
  const applyHref = job?.apply_target || job?.url || '';
  const canReject = job ? !['REJECTED', 'DISCARDED', 'APPLIED', 'APPROVED'].includes(job.status) : false;
  const hasWorkerProblem = Boolean(job?.latest_error) || job?.status === 'FAILED';
  const submitUnverified = job?.status === 'SUBMIT_UNVERIFIED';
  const canRetryWorker = Boolean(job && !['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status) && (hasWorkerProblem || job.status === 'APPROVED'));
  const report = latestWorkerReport(job);
  const infoRequestsForJob = missingInfoEvents(job);
  const globalRequestLabels = profileRequests.map((r) => r.label);

  const saveLetter = async () => {
    if (!app) return;
    setSavingLetter(true);
    try {
      const res = await fetch('/api/apply/letter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: app.id, coverLetter: draftText }),
      });
      if (!res.ok) throw new Error();
      setLocalLetter(draftText);
      setEditing(false);
      toast.success('Brevet sparat.');
      await queryClient.invalidateQueries();
    } catch {
      toast.error('Kunde inte spara brevet.');
    } finally {
      setSavingLetter(false);
    }
  };

  const copyLetter = async () => {
    if (!letter) return;
    try {
      await navigator.clipboard.writeText(letter);
      toast.success('Brevet kopierat — klistra in i ansökan.');
    } catch {
      toast.error('Kunde inte kopiera.');
    }
  };

  const generateDraft = async () => {
    if (!job) return;
    setDrafting(true);
    try {
      const res = await fetch('/api/apply/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id }),
      });
      const data = await res.json().catch(() => ({ success: false }));
      if (res.ok && data.success) {
        setLocalLetter(data.letter);
        toast.success('Utkast skapat.');
        await queryClient.invalidateQueries();
      } else {
        toast.error(data.error ?? 'Kunde inte skapa utkast.');
      }
    } finally {
      setDrafting(false);
    }
  };

  // Apply to THIS job: drafts a letter if missing, then sends (email) or queues
  // it for the browser agent (form/external). One button, any job.
  const applyOne = async () => {
    if (!job) return;
    setBusy(true);
    const id = toast.loading('Ansöker…');
    try {
      const res = await fetch(isEmail ? '/api/apply/one' : '/api/apply/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isEmail ? { jobId: job.id } : { jobIds: [job.id], mode: 'FULL_AUTOPILOT', speedProfile: 'AGGRESSIVE_HUMAN' }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !json.success) {
        toast.error(json.error ?? 'Kunde inte ansöka.', { id });
      } else if (isEmail && json.status === 'sent') {
        toast.success('Ansökan skickad (mejl).', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else if (!isEmail || json.status === 'queued_browser') {
        toast.success('Autopilot startad — workern fyller, skickar och verifierar.', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else if (json.status === 'needs_email_setup') {
        toast.error(json.detail ?? 'Anslut Gmail eller aktivera Gmail API för att skicka mejlansökningar.', { id });
      } else if (json.status === 'no_draft') {
        toast.error(json.detail ? `Kunde inte skapa utkast: ${json.detail}` : 'Kunde inte skapa utkast.', { id });
      } else if (json.status === 'skipped') {
        toast.info('Jobbet är redan hanterat.', { id });
      } else {
        toast.error(json.detail ?? 'Kunde inte ansöka.', { id });
      }
    } finally {
      setBusy(false);
    }
  };

  const retryWorker = async () => {
    if (!job) return;
    setBusy(true);
    const id = toast.loading('Återköar ansökan…');
    try {
      const res = await fetch('/api/apply/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (res.ok && json.success) {
        toast.success('Återköad — workern tar upp jobbet igen.', { id });
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error(json.error ?? 'Kunde inte återköa.', { id });
      }
    } catch {
      toast.error('Kunde inte återköa.', { id });
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: 'APPROVE' | 'REJECT') => {
    if (!job) return;
    setBusy(true);
    try {
      const res = await fetch('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, action, applicationId: app?.id }),
      });
      if (res.ok) {
        toast.success(action === 'APPROVE' ? 'Marked as applied.' : 'Rejected.');
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error('Could not update.');
      }
    } finally {
      setBusy(false);
    }
  };

  const recordOutcome = async (outcome: 'interview' | 'rejection') => {
    if (!job) return;
    setBusy(true);
    try {
      const res = await fetch('/api/outcomes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobKey: job.id, outcome }),
      });
      const json = await res.json().catch(() => ({ success: false }));
      if (json.success) {
        toast.success(outcome === 'interview' ? 'Logged: interview 🎉' : 'Logged: rejection.');
        await queryClient.invalidateQueries();
        onClose();
      } else {
        toast.error(json.error ?? 'Could not record outcome.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={Boolean(job)} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        {job && (
          <>
            <SheetHeader className="border-b border-border px-6 py-5">
              <SheetTitle className="font-display text-2xl leading-tight">{job.title}</SheetTitle>
              <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-1"><Briefcase className="size-4" aria-hidden="true" />{job.company}</span>
                {job.location && <span className="flex items-center gap-1"><MapPin className="size-4" aria-hidden="true" />{job.location}</span>}
                {job.score !== null && <Badge variant="secondary">{Math.round(job.score * 100)}% match</Badge>}
              </SheetDescription>
            </SheetHeader>

            <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
              <section className="rounded-lg border border-border bg-muted/30 p-4 text-sm">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <Target className="size-4" aria-hidden="true" /> Uppdrag
                  </h3>
                  <Badge variant={statusVariant(job.status)}>{statusLabel(job.status)}</Badge>
                </div>
                <p className="font-medium">Mål: fyll formuläret, bifoga CV, skicka och verifiera mottagning.</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  <div>
                    <p className="text-xs text-muted-foreground">Worker-status</p>
                    <p className="truncate">{task ? taskStatusLabel(task.status, task.phase) : 'Ingen aktiv task'}</p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">Försök</p>
                    <p>{task?.attempt_count ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">Provider</p>
                    <p>{task?.provider ?? job.apply_method ?? 'Generic'}</p>
                  </div>
                </div>
                {task?.last_error && <p className="mt-2 text-xs text-muted-foreground">Senaste hinder: {task.last_error}</p>}
              </section>

              {(infoRequestsForJob.length > 0 || globalRequestLabels.length > 0) && (
                <section className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-amber-950">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Information som gör agenten bättre
                  </div>
                  {infoRequestsForJob.length > 0 ? (
                    <div className="space-y-2 text-amber-900">
                      {infoRequestsForJob.map((request) => (
                        <p key={`${request.at}-${request.label}`}>{request.label}</p>
                      ))}
                    </div>
                  ) : (
                    <p className="text-amber-900">Det finns öppna profilfrågor som kan hjälpa kommande ansökningar.</p>
                  )}
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {(infoRequestsForJob.flatMap((r) => r.fields.map((f) => f.label)).length
                      ? infoRequestsForJob.flatMap((r) => r.fields.map((f) => f.label))
                      : globalRequestLabels
                    ).slice(0, 10).map((label) => <Badge key={label} variant="outline">{label}</Badge>)}
                  </div>
                  <Button className="mt-3" size="sm" variant="outline" render={<a href="/profile" />}>
                    Fyll i i profilen <ArrowUpRight className="size-4" aria-hidden="true" />
                  </Button>
                </section>
              )}

              {report && (
                <section className="rounded-lg border border-brand/25 bg-brand/5 p-4 text-sm">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-brand">
                      <ShieldCheck className="size-4" aria-hidden="true" /> Slutrapport
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      {new Date(report.at).toLocaleString('sv-SE', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  {(() => {
                    const parsed = parseReportSummary(report.summary);
                    return (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="font-medium text-foreground">{parsed.status}</span>
                          {parsed.minutes && <span className="text-xs text-muted-foreground">{parsed.minutes}</span>}
                        </div>
                        {parsed.details.length > 0 && (
                          <ul className="space-y-0.5 text-muted-foreground">
                            {parsed.details.map((detail, index) => <li key={index}>{detail}</li>)}
                          </ul>
                        )}
                        {parsed.reason && (
                          <div className="rounded-md bg-amber-50 px-2.5 py-1.5 text-amber-900">
                            <span className="font-medium">Orsak: </span>{parsed.reason}
                          </div>
                        )}
                        {parsed.nextStep && (
                          <div className="rounded-md bg-emerald-50 px-2.5 py-1.5 text-emerald-900">
                            <span className="font-medium">Nästa steg: </span>{parsed.nextStep}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {report.answers.length > 0 && (
                    <div className="mt-3 overflow-hidden rounded-lg border border-border bg-card">
                      <div className="border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">Fält som faktiskt var ifyllda vid submit</div>
                      <ul className="max-h-80 divide-y divide-border overflow-auto">
                        {report.answers.map((answer, index) => (
                          <li key={`${answer.q}-${index}`} className="grid gap-1 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                            <span className="min-w-0 truncate text-muted-foreground" title={answer.q}>{answer.q}</span>
                            <span className="min-w-0 truncate font-medium" title={answer.a}>{answer.a}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              )}

              {submitUnverified && (
                <section className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-amber-950">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Submit osäker
                  </div>
                  <p className="text-amber-900">
                    Workern klickade submit men hittade ingen bekräftelsesida eller bekräftelsetext. Det här jobbet räknas inte som bekräftat ansökt förrän portalen eller arbetsgivaren bekräftar.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {applyHref && (
                      <Button variant="outline" size="sm" render={<a href={applyHref} target="_blank" rel="noreferrer" />}>
                        Kontrollera portal <ExternalLink className="size-4" aria-hidden="true" />
                      </Button>
                    )}
                    <Button size="sm" disabled={busy} onClick={retryWorker}>
                      {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                      Försök igen
                    </Button>
                  </div>
                </section>
              )}

              {hasWorkerProblem && (
                <section className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
                  <div className="mb-1 flex items-center gap-2 font-medium text-destructive">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Workern fastnade
                  </div>
                  <p className="text-muted-foreground">{errorDetail(job.latest_error) || job.last_error || 'Okänt worker-fel.'}</p>
                  <Button size="sm" className="mt-3" disabled={busy} onClick={retryWorker}>
                    {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                    Återställ & kör igen
                  </Button>
                </section>
              )}

              {strategy && (
                <section>
                  <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <Target className="size-4" aria-hidden="true" /> Agent strategy
                  </h3>
                  <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-4 text-sm">
                    {strategy.candidate_angle && (
                      <p className="leading-relaxed"><span className="font-medium">Angle: </span>{strategy.candidate_angle}</p>
                    )}
                    {strategy.employer_wants && strategy.employer_wants.length > 0 && (
                      <ul className="list-inside list-disc space-y-0.5 leading-relaxed text-muted-foreground">
                        {strategy.employer_wants.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    )}
                    {strategy.key_points && strategy.key_points.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {strategy.key_points.map((p, i) => <Badge key={i} variant="outline">{p}</Badge>)}
                      </div>
                    )}
                  </div>
                </section>
              )}

              {job.recent_events && job.recent_events.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Ansökningsrapport</h3>
                  <ul className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                    {job.recent_events.slice(0, 8).map((event, index) => {
                      const detail = eventDetail(event);
                      return (
                        <li key={`${event.type}-${event.occurred_at}-${index}`} className="flex gap-3">
                          <span className="w-28 shrink-0 text-xs text-muted-foreground">
                            {new Date(event.occurred_at).toLocaleString('sv-SE', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="font-medium">{eventTitle(event)}</span>
                            {detail && <span className="text-muted-foreground"> · {detail}</span>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              <section>
                <h3 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Job description</h3>
                <div className="rounded-lg border border-border bg-muted/40 p-4 text-sm leading-relaxed text-foreground/90">
                  {job.description.slice(0, 700)}{job.description.length > 700 ? '…' : ''}
                  <a href={job.url} target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-1 text-brand hover:underline">
                    Full ad <ArrowUpRight className="size-3" aria-hidden="true" />
                  </a>
                </div>
              </section>

              <section>
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                    <FileText className="size-4" aria-hidden="true" /> Cover letter
                  </h3>
                  {letter && !editing && (
                    <div className="flex gap-1.5">
                      <Button variant="outline" size="sm" onClick={() => { setDraftText(letter); setEditing(true); }} className="h-7 gap-1.5 px-2 text-xs">
                        <PenLine className="size-3.5" aria-hidden="true" /> Ändra
                      </Button>
                      <Button variant="outline" size="sm" onClick={copyLetter} className="h-7 gap-1.5 px-2 text-xs">
                        <Copy className="size-3.5" aria-hidden="true" /> Copy
                      </Button>
                    </div>
                  )}
                </div>
                {editing ? (
                  <div className="space-y-2">
                    <textarea
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      rows={14}
                      className="w-full resize-y rounded-lg border border-border bg-card p-4 text-sm leading-relaxed"
                    />
                    <div className="flex gap-2">
                      <Button size="sm" disabled={savingLetter} onClick={saveLetter}>
                        {savingLetter ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />} Spara brev
                      </Button>
                      <Button variant="outline" size="sm" disabled={savingLetter} onClick={() => setEditing(false)}>Avbryt</Button>
                    </div>
                  </div>
                ) : letter ? (
                  <div className="whitespace-pre-wrap rounded-lg border border-border bg-card p-5 text-sm leading-relaxed text-foreground/90">
                    {letter}
                  </div>
                ) : (
                  <div className="space-y-3 rounded-lg border border-dashed border-border bg-muted/30 p-5 text-sm text-muted-foreground">
                    <p>No draft yet for this role. Generate one — grounded in your CV and profile — then send or copy it.</p>
                    <Button size="sm" disabled={drafting} onClick={generateDraft}>
                      {drafting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <PenLine className="size-4" aria-hidden="true" />}
                      {drafting ? 'Genererar…' : 'Generera utkast'}
                    </Button>
                  </div>
                )}
              </section>
            </div>

            <div className="flex flex-wrap items-center gap-3 border-t border-border px-6 py-4">
              {/* Always-available manual path so a draft is never a dead-end. */}
              {applyHref && job.status !== 'APPLIED' && (
                <Button variant="outline" disabled={busy} render={<a href={applyHref} target="_blank" rel="noreferrer" />}>
                  <ExternalLink aria-hidden="true" /> Open posting
                </Button>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-3">
                {canReject && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('REJECT')}>
                    <X aria-hidden="true" /> Avböj
                  </Button>
                )}
                {/* Primary: actually apply — drafts if needed, then sends (email) or
                    hands form/external to the browser agent. */}
                {!['APPLIED', 'APPROVED', 'REJECTED', 'DISCARDED'].includes(job.status) && (
                  <>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('APPROVE')} title="Markera som ansökt manuellt">
                      Markera ansökt
                    </Button>
                    <Button disabled={busy} onClick={applyOne}>
                      <Send aria-hidden="true" /> {isEmail ? 'Skicka ansökan' : 'Ansök'}
                    </Button>
                  </>
                )}
                {job.status === 'APPROVED' && (
                  <>
                    <span className="text-xs text-muted-foreground">
                      Vald för webb-agenten. Den fyller formuläret och öppnar en waitpoint om något kräver dig.
                    </span>
                    {canRetryWorker && (
                      <Button variant="outline" size="sm" disabled={busy} onClick={retryWorker}>
                        {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <RotateCcw className="size-4" aria-hidden="true" />}
                        Kör igen
                      </Button>
                    )}
                  </>
                )}
                {job.status === 'APPLIED' && (
                  <>
                    {job.submission_verification === 'HISTORICAL_UNVERIFIED' && (
                      <span className="text-xs text-amber-700">Migrerad historisk status — ingen lokal portal- eller Gmail-verifiering finns.</span>
                    )}
                    <span className="text-xs text-muted-foreground">Hörde du tillbaka?</span>
                    <Button variant="outline" disabled={busy} onClick={() => recordOutcome('rejection')}>
                      <X aria-hidden="true" /> Avslag
                    </Button>
                    <Button disabled={busy} onClick={() => recordOutcome('interview')}>
                      <Check aria-hidden="true" /> Intervju
                    </Button>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
