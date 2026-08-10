/**
 * Shared types for the Nexus apply worker.
 *
 * Extracted from index.ts — all interfaces and type aliases used throughout
 * the worker live here so they can be imported by every module without
 * circular-reference hazards.
 */

import type { BrowserContext } from 'playwright';
import type { AutonomyPolicy } from './autonomy-policy.js';

// ── Browser session ────────────────────────────────────────────────────────

export interface Session {
  context: BrowserContext;
  sessionId?: string;
  liveViewUrl?: string;
  connectUrl?: string;
  engine?: 'playwright' | 'stagehand';
  stagehand?: StagehandClient;
  close: () => Promise<void>;
}

export type BrowserRuntime = 'local';

// ── Browser health & cookies ───────────────────────────────────────────────

export interface BrowserHealth {
  provider: string;
  status: 'unknown' | 'logged_in' | 'logged_out' | 'blocked';
  loginUrl: string;
  lastCheckedAt?: string | null;
  detail?: string | null;
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

// ── Apply account & queue item ─────────────────────────────────────────────

export interface ApplyAccount {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  password?: string | null;
  autoCreate?: boolean;
}

export interface QueueItem {
  applyTaskId?: string;
  workerId?: string | null;
  cancelEpoch?: number;
  applyRunId?: string;
  autopilotRunId?: string | null;
  attemptCount?: number;
  phase?: string | null;
  verificationStartedAt?: string | null;
  userId?: string;
  // Populated only after the local browser profile has been acquired. These
  // fields never come from the queue API and must be bound to FINAL_SUBMIT.
  browserLeaseId?: string;
  browserFenceToken?: string;
  browserLeaseGeneration?: number;
  browserLeaseUntil?: string;
  jobKey: string;
  applyUrl: string;
  /** Host-verified HTTPS origins derived from the persisted job/apply target. */
  allowedOrigins?: string[];
  title: string;
  company: string;
  contextId?: string | null;
  prepareOnly?: boolean;
  autoSubmit?: boolean;
  readyToSubmit?: boolean;
  browserHealth?: BrowserHealth[];
  applyAccount?: ApplyAccount;
  // Personal-info map the user filled in the Profile tab (phone, address, salary, …)
  // used to fill form fields; grows as the agent requests missing fields.
  applyProfile?: Record<string, string>;
  // One-job answers supplied from a waitpoint (verification code, magic link text).
  // These are never reusable profile facts.
  transientAnswers?: Record<string, string>;
  // Server-computed from active Keychain metadata plus exact consent version.
  // Contains no credential and is re-evaluated for every claimed task.
  modelGatewayAuthorized?: boolean;
  // Self-improvement memory: per-provider outcome counts per engine, plumbed from
  // the owner's preferences. Written back via /api/worker/engine-outcome.
  engineStats?: Record<string, Record<string, { ok: number; fail: number; lastAt: string }>>;
  // Persisted Skyvern recency (survives worker deploys) for the credit guard.
  skyvernLastRunAt?: string | null;
  // Server-computed effective autonomy policy. The worker uses this to gate
  // submit, CV upload, account creation, terms acceptance, and engine/source
  // selection without an extra round-trip.
  autonomyPolicy?: AutonomyPolicy;
  /** Snapshot bindings supplied by the trusted host; values never leave it. */
  factHash?: string;
  policyHash?: string;
  documentHash?: string | null;
  /** Capability identity supplied by the trusted control plane. */
  releaseId?: string;
  consentVersion?: string;
  /** Signed initial engine capabilities from the task claim (task-scoped, no lease). */
  stagehandCapability?: string;
  skyvernCapability?: string;
  /** Motor handoff capabilities bound to the current browser lease (short-lived). */
  stagehandMotorCapability?: string;
  skyvernMotorCapability?: string;
}

// ── Form fields ────────────────────────────────────────────────────────────

export interface RawField {
  name: string;
  label?: string;
  type?: string;
  options?: string[];
  required?: boolean;
  value?: string;
}

export interface FieldAnswer {
  name: string;
  value: string;
  confident: boolean;
  reason?: string;
  sourceKind?:
    | 'VERIFIED_FACT'
    | 'VERIFIED_ANSWER'
    | 'TASK_TRANSIENT'
    | 'GROUNDED_DOCUMENT'
    | 'HOST_CREDENTIAL'
    | 'HOST_POLICY';
  sourceId?: string;
  canonicalKey?: string;
}

export interface FilledField {
  name?: string;
  label: string;
  value: string;
  sourceKind?: FieldAnswer['sourceKind'];
  sourceId?: string;
  canonicalKey?: string;
  /** Original DOM name (e.g. radio group name or hidden input name) captured at fill time. */
  domName?: string;
  /** Original DOM id, when available, for reconciliation after page re-renders. */
  domId?: string;
}

export interface MissingField {
  label: string;
  name?: string;
  reason: string;
  required?: boolean;
}

// ── Page classification ────────────────────────────────────────────────────

export interface PageClassification {
  provider: string;
  pageKind: 'form' | 'login' | 'captcha' | 'confirmation' | 'external_listing' | 'unknown';
  blockers: string[];
}

export interface StageReport {
  step: number;
  url: string;
  provider: string;
  pageKind: PageClassification['pageKind'];
  fields: number;
  uploads: number;
  missing: number;
}

export interface EmbeddedApplicationInfo {
  applicationUrl?: string;
  closed?: boolean;
  reason?: string;
}

// ── Run report ─────────────────────────────────────────────────────────────

export interface RunReportData {
  summary: string;
  status: string;
  statusLabel: string;
  statusIcon: string;
  verification: string;
  engines: string[];
  filledFields: string[];
  agentFilled: boolean;
  cv: string;
  cvUploaded: boolean;
  blockers: string[];
  reason: string | null;
  nextStep: string | null;
  minutes: number;
  answers: Array<{ q: string; a: string }>;
  phase: string;
  jobKey: string;
  steps: Array<{ step: string; detail?: string; t: number }>;
}

// ── Inbox verification ─────────────────────────────────────────────────────

export type InboxVerification =
  | { found: false; reason?: string; detail?: string }
  | {
      found: true;
      kind: 'code' | 'magic_link';
      code?: string;
      magicLink?: string;
      subject?: string;
      from?: string;
      messageId?: string;
    };

// ── Stagehand ──────────────────────────────────────────────────────────────

export type StagehandObserveResult = {
  selector?: string;
  description?: string;
  method?: string;
  arguments?: string[];
};

export type StagehandAction = StagehandObserveResult;

export type StagehandClient = {
  init: () => Promise<void>;
  close: (opts?: { force?: boolean }) => Promise<void>;
  connectURL?: () => string;
  nexusRuntime?: 'local';
  observe: (
    instruction?: string,
    options?: { page?: unknown; variables?: Record<string, { value?: string; description?: string }>; timeout?: number },
  ) => Promise<StagehandObserveResult[]>;
  act: (
    instructionOrAction: string | StagehandAction,
    options?: { page?: unknown; variables?: Record<string, { value?: string; description?: string }>; timeout?: number },
  ) => Promise<{ success: boolean; message: string; actionDescription: string; actions: StagehandAction[] }>;
  agent: (opts?: Record<string, unknown>) => {
    execute: (opts: Record<string, unknown>) => Promise<{
      success?: boolean;
      completed?: boolean;
      message?: string;
      actions?: Array<Record<string, unknown>>;
    }>;
  };
  // DOM layer (works with any text LLM incl. DeepSeek — no vision/CUA needed).
  page?: {
    observe: (instruction: string) => Promise<StagehandObserveResult[]>;
    act: (action: string | StagehandObserveResult) => Promise<{ success?: boolean }>;
    goto?: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
    url?: () => string;
  };
};

export type StagehandOwnedPage = {
  goto: (url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeoutMs?: number }) => Promise<unknown>;
  url: () => string;
  title: () => Promise<string>;
  waitForLoadState: (state: 'load' | 'domcontentloaded' | 'networkidle', timeoutMs?: number) => Promise<void>;
  waitForTimeout: (ms: number) => Promise<void>;
  evaluate: <R = unknown, Arg = unknown>(fn: string | ((arg: Arg) => R | Promise<R>), arg?: Arg) => Promise<R>;
  screenshot: (opts?: Record<string, unknown>) => Promise<Buffer>;
};

export type StagehandOwnedResult = {
  attempted: boolean;
  submitted: boolean;
  clickedSubmit?: boolean;
  reason?: string;
  capacityError?: boolean;
};

// ── Skyvern ────────────────────────────────────────────────────────────────

export type SkyvernRunStatus =
  | 'created'
  | 'queued'
  | 'running'
  | 'timed_out'
  | 'failed'
  | 'terminated'
  | 'completed'
  | 'canceled';

export type SkyvernRunResponse = {
  run_id?: string;
  status?: SkyvernRunStatus;
  output?: Record<string, unknown> | null;
  failure_reason?: string | null;
  app_url?: string | null;
  recording_url?: string | null;
  screenshot_urls?: string[] | null;
  browser_session_id?: string | null;
  browser_profile_id?: string | null;
  step_count?: number | null;
  errors?: unknown[] | null;
};

export type SkyvernFallbackResult = {
  attempted: boolean;
  submitted: boolean;
  clickedSubmit?: boolean;
  externalStateUnknown?: boolean;
  reason?: string;
  runId?: string;
  appUrl?: string | null;
};
