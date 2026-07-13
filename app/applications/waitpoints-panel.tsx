'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ExternalLink,
  FileText,
  Check,
  Loader2,
  MailCheck,
  RotateCcw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  waitpointPrompt,
  waitpointNeedsEmailVerification,
  displayWaitpointSummary,
  waitpointCopy,
  derivedWaitpointQuestions,
  stripEmoji,
} from './utils';
import type { Waitpoint, Job } from '@/lib/api';

export function WaitpointsPanel({
  waitpoints,
  jobs,
  onOpenJob,
}: {
  waitpoints: Waitpoint[];
  jobs: Job[];
  onOpenJob: (job: Job) => void;
}) {
  const queryClient = useQueryClient();
  const jobById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [answeringWaitpoint, setAnsweringWaitpoint] = useState<string | null>(null);
  const [checkingInboxWaitpoint, setCheckingInboxWaitpoint] = useState<string | null>(null);
  const autoCheckedInboxWaitpoints = useRef<Set<string>>(new Set());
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
      if (autoCheckedInboxWaitpoints.current.has(item.id)) return false;
      return waitpointNeedsEmailVerification(waitpointPrompt(item.prompt));
    });
    if (!wp) return;
    autoCheckedInboxWaitpoints.current.add(wp.id);
    void checkInboxVerification(wp);
  }, [checkInboxVerification, checkingInboxWaitpoint, waitpoints]);

  if (waitpoints.length === 0) return null;

  return (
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
                  <p className="truncate font-medium">{j ? `${stripEmoji(j.title)} · ${stripEmoji(j.company)}` : fallbackTitle}</p>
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
                    <Button size="sm" variant="outline" onClick={() => onOpenJob(fullJob)}>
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
  );
}
