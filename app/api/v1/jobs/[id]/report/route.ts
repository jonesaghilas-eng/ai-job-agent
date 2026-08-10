import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { providerForApplyUrl } from '@/lib/apply/run';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseJsonString(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

function answerRows(value: unknown): Array<{ question: string; answer: string; source: string; grounded: boolean }> {
  return array(value).flatMap((entry) => {
    const row = object(entry);
    const question = text(row.q) ?? text(row.question) ?? text(row.label);
    const answer = text(row.a) ?? text(row.answer) ?? text(row.value);
    return question && answer ? [{ question, answer, source: 'Historiskt workerunderlag', grounded: false }] : [];
  });
}

function uniqueRows<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const value = key(row);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withUser(async (user) => {
    const job = await prisma.job.findFirst({ where: { id, user_id: user.id } });
    if (!job) return NextResponse.json({ success: false, error: 'Jobbet hittades inte' }, { status: 404 });

    const [
      applications,
      tasks,
      intents,
      waitpoints,
      events,
      evaluations,
      durableAssessments,
      aiLogs,
      fieldAudits,
      artifactAudits,
      portalEvents,
      persistedReports,
      sideEffectGrants,
    ] = await Promise.all([
      prisma.application.findMany({ where: { job_id: id, user_id: user.id }, orderBy: { timestamp: 'asc' } }),
      prisma.applyTask.findMany({
        where: { job_id: id, user_id: user.id },
        include: { applyRun: { select: { id: true, autopilot_run_id: true, started_at: true, ended_at: true } } },
        orderBy: { created_at: 'asc' },
      }),
      prisma.submissionIntent.findMany({
        where: { job_key: id, user_id: user.id },
        include: { evidences: { orderBy: { collected_at: 'asc' } } },
        orderBy: { created_at: 'asc' },
      }),
      prisma.waitpoint.findMany({ where: { job_key: id, user_id: user.id }, orderBy: { created_at: 'asc' } }),
      prisma.jobEvent.findMany({ where: { job_key: id, user_id: user.id }, orderBy: [{ occurred_at: 'asc' }, { sequence: 'asc' }] }),
      prisma.evaluationTask.findMany({ where: { job_id: id, user_id: user.id }, orderBy: { created_at: 'asc' } }),
      prisma.jobAssessment.findMany({ where: { job_id: id, user_id: user.id }, orderBy: { created_at: 'asc' } }),
      prisma.aiLog.findMany({ where: { job_id: id, user_id: user.id }, orderBy: { created_at: 'asc' } }),
      prisma.applicationFieldAudit.findMany({
        where: { job_id: id, user_id: user.id },
        orderBy: { occurred_at: 'asc' },
      }),
      prisma.applicationArtifactAudit.findMany({
        where: { job_id: id, user_id: user.id },
        orderBy: { created_at: 'asc' },
      }),
      prisma.portalAccountEvent.findMany({
        where: { job_id: id, user_id: user.id },
        orderBy: { occurred_at: 'asc' },
      }),
      prisma.applicationReport.findMany({
        where: { job_id: id, user_id: user.id },
        orderBy: { created_at: 'asc' },
      }),
      prisma.sideEffectGrant.findMany({
        where: { job_key: id, user_id: user.id },
        orderBy: { issued_at: 'asc' },
        select: {
          id: true,
          kind: true,
          consent_version: true,
          target_ref: true,
          status: true,
          origin: true,
          issued_at: true,
          consumed_at: true,
          completed_at: true,
        },
      }),
    ]);

    const runIds = [...new Set([
      job.run_id,
      ...events.map((event) => event.run_id),
      ...evaluations.map((task) => task.autopilot_run_id),
      ...tasks.map((task) => task.applyRun.autopilot_run_id),
      ...aiLogs.map((log) => log.run_id),
    ].filter((value): value is string => Boolean(value)))];
    const costs = runIds.length
      ? await prisma.runCost.findMany({ where: { run_id: { in: runIds } }, orderBy: { occurred_at: 'asc' } })
      : [];

    const applyUrl = job.apply_target || job.url;
    let portalDomain = '';
    try { portalDomain = new URL(applyUrl).hostname.toLowerCase(); } catch { /* malformed legacy URL */ }
    const portalAccount = portalDomain
      ? await prisma.portalCredential.findFirst({
          where: { user_id: user.id, domain: portalDomain },
          select: { account_email: true, status: true, last_verified_at: true },
        })
      : null;

    const terminalReportEvent = [...events].reverse().find((event) => {
      const payload = object(event.payload);
      return payload.step === 'Slutrapport' || event.event_code === 'APPLICATION_REPORT_FINAL';
    });
    const terminalPayload = object(terminalReportEvent?.payload);
    const terminalData = object(terminalPayload.data);
    const auditedQuestionsAndAnswers = fieldAudits.map((item) => ({
      question: item.field_label,
      answer: item.display_value ?? (item.encrypted_value ? '[SKYDDAT VÄRDE]' : '[VÄRDE EJ LAGRAT]'),
      source: item.fact_revision_id
        ? 'Verifierad profilfakta'
        : item.answer_revision_id
          ? 'Verifierat återanvänt svar'
          : 'Lokalt hostvärde',
      grounded: Boolean(item.fact_revision_id || item.answer_revision_id),
      sensitivity: item.sensitivity,
      occurredAt: item.occurred_at,
    }));
    const questionsAndAnswers = uniqueRows([
      ...auditedQuestionsAndAnswers,
      ...answerRows(terminalData.answers),
      ...tasks.flatMap((task) => answerRows(object(task.stage_report).answers)),
    ], (row) => `${row.question.toLowerCase()}\u0000${row.answer.toLowerCase()}`);

    const files = uniqueRows([
      ...artifactAudits.map((artifact) => ({
        name: artifact.kind === 'COVER_LETTER' ? 'Personligt brev' : artifact.kind === 'TAILORED_CV' ? 'Anpassat CV' : 'Original-CV',
        mime: artifact.kind === 'ORIGINAL_CV' ? user.cv_mime : 'application/pdf',
        kind: artifact.kind,
        source: artifact.model ? `Nexus · ${artifact.model}` : 'Nexus host',
        contentHash: artifact.content_hash,
        claimToFact: artifact.claim_to_fact,
      })),
      ...(user.cv_filename ? [{ name: user.cv_filename, mime: user.cv_mime, kind: 'CV', source: 'profile' }] : []),
      ...events.flatMap((event) => {
        const payload = object(event.payload);
        const step = text(payload.step) ?? event.display_text ?? '';
        if (!/laddade upp cv|cv uppladdat|cv återbifogat/i.test(step)) return [];
        return [{ name: user.cv_filename ?? 'CV', mime: user.cv_mime, kind: 'CV', source: event.source ?? 'worker' }];
      }),
    ], (file) => `${file.kind}:${file.name}:${file.source}`);

    const engineSteps = events.flatMap((event) => {
      const payload = object(event.payload);
      const step = text(payload.step) ?? event.display_text;
      const detail = text(payload.detail);
      if (!step) return [];
      const engine = text(payload.engine)
        ?? (/skyvern/i.test(`${step} ${detail ?? ''}`) ? 'Skyvern'
          : /stagehand|ai-agent/i.test(`${step} ${detail ?? ''}`) ? 'Stagehand'
            : /playwright|browser|formulär|fält|submit/i.test(`${step} ${detail ?? ''}`) ? 'Playwright'
              : null);
      return [{ at: event.occurred_at, code: event.event_code, step, detail, engine, source: event.source }];
    });

    const accountEvents = [
      ...portalEvents.map((event) => ({
        at: event.occurred_at,
        code: event.event_type,
        step: `${event.event_type}: ${event.status}`,
        detail: event.terms_url ?? event.origin,
        engine: 'Nexus host',
        source: 'portal-account-audit',
      })),
      ...engineSteps.filter((entry) =>
        /login|inlogg|konto|verifieringskod|magic-link|gmail/i.test(`${entry.step} ${entry.detail ?? ''}`),
      ),
    ];

    const consents = [
      ...sideEffectGrants.map((grant) => ({
        kind: grant.kind,
        version: grant.consent_version,
        target: grant.target_ref,
        status: grant.status,
        origin: grant.origin,
        at: grant.issued_at,
        consumedAt: grant.consumed_at,
        completedAt: grant.completed_at,
      })),
      ...portalEvents
        .filter((event) => event.terms_url || event.event_type === 'TERMS_ACCEPT' || event.event_type === 'TERMS_REJECT')
        .map((event) => ({
          kind: 'TERMS_ACCEPT' as const,
          version: event.terms_hash ?? 'unknown',
          target: event.terms_url,
          status: event.status,
          origin: event.origin,
          at: event.occurred_at,
          consumedAt: null,
          completedAt: event.occurred_at,
        })),
    ];
    const evidence = intents.flatMap((intent) => [
      ...intent.evidences.map((item) => ({
        type: item.evidence_type,
        reference: item.reference,
        confidence: item.confidence,
        collectedAt: item.collected_at,
        snapshot: parseJsonString(item.raw_snapshot),
      })),
      ...(intent.external_ref ? [{
        type: intent.external_ref.startsWith('gmail-confirmation:') ? 'GMAIL_MESSAGE' : 'EXTERNAL_REFERENCE',
        reference: intent.external_ref,
        confidence: intent.status === 'VERIFIED' ? 1 : 0.5,
        collectedAt: intent.verified_at ?? intent.created_at,
        snapshot: null,
      }] : []),
    ]);
    const verified = intents.some((intent) => intent.status === 'VERIFIED')
      || tasks.some((task) => task.status === 'SUBMITTED_VERIFIED');
    const uncertain = !verified && (
      intents.some((intent) => ['IN_FLIGHT', 'RECOVERING', 'SUBMIT_UNVERIFIED'].includes(intent.status))
      || tasks.some((task) => task.status === 'SUBMIT_UNVERIFIED')
      || job.status === 'SUBMIT_UNVERIFIED'
    );
    const blocked = !verified && tasks.some((task) => task.status === 'BLOCKED_HUMAN');
    const outcome = verified ? 'SUBMITTED_VERIFIED' : uncertain ? 'SUBMIT_UNVERIFIED' : blocked ? 'BLOCKED_HUMAN' : job.status;
    const timestamps = [
      job.created_at,
      ...applications.map((item) => item.timestamp),
      ...tasks.map((item) => item.created_at),
      ...events.map((item) => item.occurred_at),
    ];
    const startedAt = new Date(Math.min(...timestamps.map((value) => value.getTime())));
    const endedCandidates = [
      ...tasks.flatMap((task) => task.applyRun.ended_at ? [task.applyRun.ended_at] : []),
      ...intents.flatMap((intent) => intent.verified_at ? [intent.verified_at] : []),
      terminalReportEvent?.occurred_at,
    ].filter((value): value is Date => Boolean(value));
    const endedAt = endedCandidates.length ? new Date(Math.max(...endedCandidates.map((value) => value.getTime()))) : null;

    const scoring = [...evaluations].reverse().find((task) => task.kind === 'SCORE_JOB' && task.result);
    const durableScoring = [...durableAssessments].reverse().find((assessment) => assessment.decision !== 'INVALIDATED');
    const strategy = [...evaluations].reverse().find((task) => task.kind === 'BUILD_STRATEGY' && task.result);
    const latestApplication = applications.at(-1) ?? null;
    const diagnostics = [
      ...events.filter((event) => event.type === 'ERROR' || event.diagnostics).map((event) => ({
        at: event.occurred_at,
        code: event.event_code ?? 'WORKER_ERROR',
        message: text(object(event.payload).detail) ?? text(object(event.payload).step) ?? event.display_text,
        diagnostics: event.diagnostics,
      })),
      ...tasks.filter((task) => task.last_error).map((task) => ({
        at: task.updated_at,
        code: task.phase ?? 'APPLY_TASK_ERROR',
        message: task.last_error,
        diagnostics: task.stage_report,
      })),
    ];

    return NextResponse.json({
      success: true,
      report: {
        version: 1,
        job: {
          id: job.id,
          title: job.title,
          company: job.company,
          location: job.location,
          source: job.source,
          applyUrl,
          provider: providerForApplyUrl(applyUrl),
        },
        outcome,
        verified,
        summary: text(terminalPayload.detail)
          ?? text(object(persistedReports.at(-1)?.report).summary)
          ?? text(terminalData.summary)
          ?? null,
        timing: {
          startedAt,
          endedAt,
          durationMs: endedAt ? Math.max(0, endedAt.getTime() - startedAt.getTime()) : null,
        },
        score: {
          total: job.score,
          assessment: durableScoring?.assessment ?? scoring?.result ?? null,
          provenance: durableScoring ? {
            assessmentId: durableScoring.id,
            inputHash: durableScoring.input_hash,
            jobContentHash: durableScoring.job_content_hash,
            profileSnapshotId: durableScoring.profile_snapshot_id,
            scorerVersion: durableScoring.scorer_version,
            decision: durableScoring.decision,
          } : null,
          strategy: strategy?.result ?? parseJsonString(job.strategy_json),
        },
        application: latestApplication ? {
          status: latestApplication.status,
          coverLetter: latestApplication.cover_letter,
          critique: parseJsonString(latestApplication.critique_json),
          createdAt: latestApplication.timestamp,
        } : null,
        downloads: {
          cv: artifactAudits.some((artifact) => artifact.kind === 'TAILORED_CV' || artifact.kind === 'ORIGINAL_CV') || user.cv_file || user.cv_text.trim()
            ? `/api/v1/jobs/${encodeURIComponent(job.id)}/documents/cv`
            : null,
          coverLetter: artifactAudits.some((artifact) => artifact.kind === 'COVER_LETTER') || latestApplication?.cover_letter
            ? `/api/v1/jobs/${encodeURIComponent(job.id)}/documents/cover-letter`
            : null,
        },
        questionsAndAnswers,
        files,
        portalAccount,
        consents,
        accountEvents,
        engineSteps,
        submissionEvidence: evidence,
        costs: {
          usd: costs.reduce((sum, item) => sum + item.usd, 0),
          calls: costs.map((item) => ({ node: item.node, model: item.model, usd: item.usd, inputTokens: item.input_tokens, outputTokens: item.output_tokens, at: item.occurred_at })),
        },
        blockers: waitpoints.filter((waitpoint) => waitpoint.status === 'OPEN'),
        diagnostics,
        audit: {
          fieldCount: fieldAudits.length,
          artifactCount: artifactAudits.length,
          reportCount: persistedReports.length,
          latestReportHash: persistedReports.at(-1)?.report_hash ?? null,
        },
        raw: {
          applications,
          tasks,
          submissionIntents: intents,
          waitpoints,
          timeline: events,
          evaluationTasks: evaluations,
          jobAssessments: durableAssessments,
        },
      },
    }, { headers: { 'Cache-Control': 'no-store' } });
  });
}
