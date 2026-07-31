'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  FileText,
  KeyRound,
  Loader2,
  Mail,
  MessageCircle,
  Plus,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { openAuthUrlInBrowser } from '@/lib/open-auth-url';
import { extractCvOnboardingProposal, type CvEducationProposal, type CvOnboardingProposal, type CvWorkProposal } from '@/lib/cv-onboarding-proposals';

const STEPS = [
  ['identity', 'Identitet', 'Separat Google-profil'],
  ['cv_import', 'CV-import', 'Originalfil och lokal extraktion'],
  ['fact_review', 'Faktagranskning', 'Vad Nexus får säga om dig'],
  ['contact', 'Kontakt', 'Praktiska uppgifter'],
  ['experience', 'Erfarenhet', 'Arbete, utbildning och kompetenser'],
  ['job_strategy', 'Jobbstrategi', 'Rätt jobb — inte bara fler jobb'],
  ['voice', 'Ton & kvalitet', 'Dokument utan påhitt'],
  ['integrations', 'Integrationer', 'Gmail och Telegram — valfritt'],
  ['budget', 'Budget & rättigheter', 'Ett tydligt säkerhetskontrakt'],
] as const;
type StepId = typeof STEPS[number][0];

type Progress = {
  currentStep: StepId;
  completedSteps: StepId[];
  progressPercent: number;
  savedData: Record<string, { revision: number; completed: boolean; value: unknown }>;
  capabilities: { fetchReady: boolean; applyPrepareReady: boolean; emailReady: boolean; autonomyReady: boolean };
  blockers: string[];
};

type ProfilePayload = {
  id: string;
  name: string;
  email: string | null;
  google_email: string | null;
  google_name: string | null;
  google_picture: string | null;
  google_verified: boolean;
  cv_text: string;
  has_cv_file?: boolean;
  preferences?: {
    queries?: string[];
    locations?: string[];
    preferred_companies?: string[];
    exclude_companies?: string[];
    exclude_keywords?: string[];
    languages?: string[];
    tone?: string;
    must_not_claim?: string;
    work_authorization?: string;
    apply_phone?: string;
    apply_profile?: Record<string, string>;
  };
  sections?: {
    personal?: Record<string, string>;
    contact?: Record<string, string>;
    work?: Array<Record<string, string>>;
    education?: Array<Record<string, string>>;
    skills?: Array<Record<string, string>>;
    languages?: Array<Record<string, string>>;
  };
};

type IntegrationStatus = { connected: boolean; status: string; email?: string | null; pairingCode?: string | null; expiresAt?: string | null; botUsername?: string | null };
type WorkEntry = CvWorkProposal;
type EducationEntry = CvEducationProposal;

const EMPTY_WORK: WorkEntry = { employer: '', role: '', years: '', description: '' };
const EMPTY_EDUCATION: EducationEntry = { school: '', degree: '', graduation_year: '', level: '' };
const EMPTY_CV_PROPOSAL: CvOnboardingProposal = { work: [], education: [], skills: [], languages: [] };

function lines(value: string): string[] {
  return value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
}

function joined(values: unknown): string {
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string').join('\n') : '';
}

function textValues(values: unknown): string[] {
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim())
    : [];
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isTestPlaceholder(value: Record<string, string>): boolean {
  const meaningful = Object.values(value).map((entry) => entry.trim()).filter(Boolean);
  return meaningful.length > 0 && meaningful.every((entry) => /^(test|example|demo|prova)$/i.test(entry));
}

function asWorkEntries(values: Array<Record<string, string>> | undefined): WorkEntry[] {
  return (values ?? []).map((entry) => ({
    employer: entry.employer ?? '', role: entry.role ?? '', years: entry.years ?? '', description: entry.description ?? '',
  })).filter((entry) => !isTestPlaceholder(entry) && Boolean(entry.employer || entry.role || entry.description));
}

function asEducationEntries(values: Array<Record<string, string>> | undefined): EducationEntry[] {
  return (values ?? []).map((entry) => ({
    school: entry.school ?? '', degree: entry.degree ?? '', graduation_year: entry.graduation_year ?? '', level: entry.level ?? '',
  })).filter((entry) => !isTestPlaceholder(entry) && Boolean(entry.school || entry.degree));
}

function completeWork(entry: WorkEntry): boolean {
  return Boolean(entry.employer.trim() && entry.role.trim());
}

function completeEducation(entry: EducationEntry): boolean {
  return Boolean(entry.school.trim() && entry.degree.trim());
}

export default function OnboardingPage() {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const reextractionAttempted = useRef(new Set<string>());
  const [loading, setLoading] = useState(true);
  const [cvExtractionRefresh, setCvExtractionRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [step, setStep] = useState<StepId>('identity');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [profile, setProfile] = useState<ProfilePayload | null>(null);
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [facts, setFacts] = useState<Record<string, string>>({ name: '', email: '', phone: '', city: '' });
  const [personal, setPersonal] = useState({ name: '', city: '', availability: '', work_authorization: '' });
  const [contact, setContact] = useState({ email: '', phone: '', linkedin: '' });
  const [workEntries, setWorkEntries] = useState<WorkEntry[]>([]);
  const [educationEntries, setEducationEntries] = useState<EducationEntry[]>([]);
  const [cvProposal, setCvProposal] = useState<CvOnboardingProposal>(EMPTY_CV_PROPOSAL);
  const [skills, setSkills] = useState('');
  const [languages, setLanguages] = useState('');
  const [strategy, setStrategy] = useState({ targetRoles: '', locations: '', goodEmployers: '', avoidEmployers: '', dealbreakers: '' });
  const [voice, setVoice] = useState({ tone: 'Varm, konkret och professionell', documentStyle: 'Kort, specifik och anpassad till annonsen', forbiddenClaims: 'Påstå aldrig erfarenhet, examen, språk eller resultat som saknar verifierad fakta.' });
  const [gmail, setGmail] = useState<IntegrationStatus>({ connected: false, status: 'NOT_CONNECTED' });
  const [telegram, setTelegram] = useState<IntegrationStatus>({ connected: false, status: 'NOT_CONNECTED' });
  const [hasKey, setHasKey] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [openRouterConsent, setOpenRouterConsent] = useState(false);
  const [rights, setRights] = useState({ cvUpload: false, portalAccount: false, terms: false, email: false, submit: false });

  const activeIndex = STEPS.findIndex(([id]) => id === step);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [progressResponse, profileResponse, factsResponse, gmailResponse, telegramResponse, keyResponse, policyResponse] = await Promise.all([
        fetch('/api/v1/onboarding/progress', { cache: 'no-store' }),
        fetch('/api/profile', { cache: 'no-store' }),
        fetch('/api/v1/profile/facts', { cache: 'no-store' }),
        fetch('/api/v1/integrations/gmail', { cache: 'no-store' }),
        fetch('/api/v1/integrations/telegram', { cache: 'no-store' }),
        fetch('/api/keys', { cache: 'no-store' }),
        fetch('/api/v1/autonomy/policy', { cache: 'no-store' }),
      ]);
      if ([progressResponse, profileResponse, factsResponse].some((response) => response.status === 401)) {
        router.replace('/signin');
        return;
      }
      if (!progressResponse.ok || !profileResponse.ok || !factsResponse.ok) throw new Error('Onboardingen kunde inte läsas.');
      const nextProgress = await progressResponse.json() as Progress;
      const profileData = (await profileResponse.json() as { profile: ProfilePayload }).profile;
      const factsData = await factsResponse.json() as { facts: Array<{ key: string; value: string; verified: boolean }> };
      const gmailData = gmailResponse.ok ? await gmailResponse.json() as IntegrationStatus : { connected: false, status: 'ERROR' };
      const telegramData = telegramResponse.ok ? await telegramResponse.json() as IntegrationStatus : { connected: false, status: 'ERROR' };
      const keysData = keyResponse.ok ? await keyResponse.json() as { keys?: Array<{ is_active: boolean }> } : { keys: [] };
      const policyData = policyResponse.ok ? await policyResponse.json() as { policy?: { consents?: Record<string, string> } } : {};
      const sections = profileData.sections ?? {};
      const legacy = profileData.preferences ?? {};
      const legacyProfile = legacy.apply_profile ?? {};
      const extractedCv = extractCvOnboardingProposal(profileData.cv_text);
      const legacyQueries = textValues(legacy.queries);
      const legacyLocations = textValues(legacy.locations);
      const legacyPositiveEmployers = textValues(legacy.preferred_companies);
      const legacyAvoidEmployers = textValues(legacy.exclude_companies);
      const legacyDealbreakers = textValues(legacy.exclude_keywords);
      const legacyLanguages = textValues(legacy.languages);
      const savedStrategy = nextProgress.savedData.job_strategy?.value as Record<string, unknown> | undefined;
      const savedVoice = nextProgress.savedData.voice?.value as Record<string, unknown> | undefined;
      const verified = Object.fromEntries(factsData.facts.filter((fact) => fact.verified).map((fact) => [fact.key, fact.value]));

      // Earlier PDF imports could flatten an entire document into one line.
      // If the immutable original is available, repair only that local
      // representation once for this open profile. A real one-line text CV is
      // still attempted once, so this cannot create a request loop.
      const hasStructuredDraft = Boolean(extractedCv.work.length || extractedCv.education.length || extractedCv.skills.length || extractedCv.languages.length);
      if (
        profileData.has_cv_file
        && profileData.cv_text.trim()
        && !profileData.cv_text.includes('\n')
        && !hasStructuredDraft
        && !reextractionAttempted.current.has(profileData.id)
      ) {
        reextractionAttempted.current.add(profileData.id);
        const repaired = await fetch('/api/profile/cv-reextract', { method: 'POST' });
        if (repaired.ok) {
          setCvExtractionRefresh((current) => current + 1);
          return;
        }
      }

      setProgress(nextProgress);
      setStep(nextProgress.currentStep);
      setProfile(profileData);
      setRevisions(Object.fromEntries(Object.entries(nextProgress.savedData).map(([key, value]) => [key, value.revision])));
      setFacts({
        name: String(verified.name ?? profileData.google_name ?? profileData.name ?? ''),
        email: String(verified.email ?? profileData.google_email ?? profileData.email ?? ''),
        // Legacy values are drafts only. Completing fact review is what turns
        // them into verified CandidateFacts; no prefilled value gains authority
        // merely because it existed in an older profile representation.
        phone: firstText(verified.phone, sections.contact?.phone, legacy.apply_phone, legacyProfile.phone),
        city: firstText(verified.city, sections.personal?.city, legacyProfile.city, legacyLocations[0]),
      });
      setPersonal({
        name: sections.personal?.name ?? profileData.name ?? '',
        city: firstText(sections.personal?.city, verified.city, legacyProfile.city, legacyLocations[0]),
        availability: sections.personal?.availability ?? '',
        work_authorization: firstText(sections.personal?.work_authorization, legacy.work_authorization),
      });
      setContact({
        email: sections.contact?.email ?? profileData.google_email ?? profileData.email ?? '',
        phone: firstText(sections.contact?.phone, verified.phone, legacy.apply_phone, legacyProfile.phone),
        linkedin: sections.contact?.linkedin ?? '',
      });
      const storedWork = asWorkEntries(sections.work);
      const storedEducation = asEducationEntries(sections.education);
      const storedSkills = (sections.skills ?? []).map((entry) => entry.name).filter(Boolean).join('\n');
      const storedLanguages = (sections.languages ?? []).map((entry) => [entry.name, entry.level].filter(Boolean).join(' — ')).filter(Boolean).join('\n');
      setCvProposal(extractedCv);
      setWorkEntries(storedWork.length ? storedWork : extractedCv.work);
      setEducationEntries(storedEducation.length ? storedEducation : extractedCv.education);
      setSkills(storedSkills || extractedCv.skills.join('\n') || String(verified.strengths ?? ''));
      setLanguages(storedLanguages || extractedCv.languages.map((entry) => [entry.name, entry.level].filter(Boolean).join(' — ')).join('\n') || legacyLanguages.join('\n'));
      setStrategy({
        targetRoles: joined(savedStrategy?.targetRoles) || legacyQueries.join('\n'),
        locations: joined(savedStrategy?.locations) || legacyLocations.join('\n'),
        goodEmployers: joined(savedStrategy?.goodEmployers) || legacyPositiveEmployers.join('\n'),
        avoidEmployers: joined(savedStrategy?.avoidEmployers) || legacyAvoidEmployers.join('\n'),
        dealbreakers: joined(savedStrategy?.dealbreakers) || legacyDealbreakers.join('\n'),
      });
      if (savedVoice) setVoice((current) => ({
        tone: typeof savedVoice.tone === 'string' ? savedVoice.tone : firstText(legacy.tone, current.tone),
        documentStyle: typeof savedVoice.documentStyle === 'string' ? savedVoice.documentStyle : current.documentStyle,
        forbiddenClaims: typeof savedVoice.forbiddenClaims === 'string' ? savedVoice.forbiddenClaims : firstText(legacy.must_not_claim, current.forbiddenClaims),
      }));
      else setVoice((current) => ({
        ...current,
        tone: firstText(legacy.tone, current.tone),
        forbiddenClaims: firstText(legacy.must_not_claim, current.forbiddenClaims),
      }));
      setGmail(gmailData);
      setTelegram(telegramData);
      setHasKey(Boolean(keysData.keys?.some((key) => key.is_active)));
      const consents = policyData.policy?.consents ?? {};
      setRights({
        cvUpload: consents.cv_upload === 'nexus-autonomy-v1',
        portalAccount: consents.portal_account_create === 'nexus-autonomy-v1',
        terms: consents.terms_accept === 'nexus-autonomy-v1',
        email: consents.email_send === 'nexus-autonomy-v1',
        submit: consents.submit === 'nexus-autonomy-v1',
      });
      setOpenRouterConsent(Boolean(keysData.keys?.some((key) => key.is_active)));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Onboardingen kunde inte läsas.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initial);
  }, [load, cvExtractionRefresh]);

  async function saveSection(section: string, value: unknown, completed = true) {
    const response = await fetch(`/api/v1/profile/sections/${section}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value, expectedRevision: revisions[section] ?? 0, completed }),
    });
    const data = await response.json() as { revision?: number; error?: string; currentRevision?: number };
    if (response.status === 409) {
      setRevisions((current) => ({ ...current, [section]: data.currentRevision ?? current[section] ?? 0 }));
      throw new Error('Sektionen ändrades i en annan session. Läs om sidan och försök igen.');
    }
    if (!response.ok || data.revision === undefined) throw new Error(data.error ?? 'Sektionen kunde inte sparas.');
    setRevisions((current) => ({ ...current, [section]: data.revision! }));
  }

  async function completeCurrentStep() {
    setSaving(true);
    try {
      if (step === 'identity') {
        if (!profile?.google_verified) throw new Error('Verifiera profilen med Google först.');
        await saveSection('identity', { email: profile.google_email, verified: true });
      } else if (step === 'cv_import') {
        if (!profile?.cv_text) throw new Error('Ladda upp ditt original-CV först.');
        await saveSection('cv_import', { filenamePresent: true, locallyExtracted: true });
      } else if (step === 'fact_review') {
        if (!facts.name || !facts.email || !facts.phone || !facts.city) throw new Error('Bekräfta namn, e-post, telefon och ort.');
        const response = await fetch('/api/v1/profile/facts', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ facts: Object.entries(facts).map(([key, value]) => ({ key, value, decision: 'CONFIRM' })) }),
        });
        if (!response.ok) throw new Error('Fakta kunde inte bekräftas.');
        await saveSection('fact_review', { reviewedKeys: Object.keys(facts) });
      } else if (step === 'contact') {
        if (!personal.city || !contact.email || !contact.phone) throw new Error('Ort, e-post och telefon krävs för ansökningsprofilen.');
        await saveSection('personal', personal);
        await saveSection('contact', contact);
      } else if (step === 'experience') {
        const confirmedWork = workEntries.filter(completeWork);
        const confirmedEducation = educationEntries.filter(completeEducation);
        if (!confirmedWork.length && !confirmedEducation.length) {
          throw new Error('CV:t saknar en tydlig erfarenhets- eller utbildningsrad. Lägg till en rad som du själv kan bekräfta.');
        }
        if (!lines(skills).length) throw new Error('Lägg till minst en verifierad kompetens.');
        await saveSection('work', confirmedWork);
        await saveSection('education', confirmedEducation);
        await saveSection('skills', lines(skills).map((name) => ({ name })));
        await saveSection('languages', lines(languages).map((entry) => {
          const [name, level] = entry.split(/\s+[—-]\s+/, 2);
          return { name, level: level ?? '' };
        }));
        await saveSection('experience', { reviewed: true });
      } else if (step === 'job_strategy') {
        const value = {
          targetRoles: lines(strategy.targetRoles),
          locations: lines(strategy.locations),
          goodEmployers: lines(strategy.goodEmployers),
          avoidEmployers: lines(strategy.avoidEmployers),
          dealbreakers: lines(strategy.dealbreakers),
        };
        if (!value.targetRoles.length || !value.locations.length || !value.avoidEmployers.length) throw new Error('Målroller, orter och jobb/arbetsgivare att undvika krävs.');
        await saveSection('job_strategy', value);
        await fetch('/api/profile', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            preferences: {
              queries: value.targetRoles,
              locations: value.locations,
              preferred_companies: value.goodEmployers,
              exclude_companies: value.avoidEmployers,
              exclude_keywords: value.dealbreakers,
            },
          }),
        });
      } else if (step === 'voice') {
        if (!voice.tone || !voice.documentStyle || !voice.forbiddenClaims) throw new Error('Beskriv ton, dokumentstil och förbjudna påståenden.');
        await saveSection('voice', voice);
        await fetch('/api/profile', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ preferences: { tone: voice.tone, must_not_claim: lines(voice.forbiddenClaims) } }),
        });
      } else if (step === 'integrations') {
        await saveSection('integrations', {
          gmail: gmail.connected ? 'HEALTHY' : 'DEFERRED',
          telegram: telegram.connected ? 'HEALTHY' : 'DEFERRED',
        });
      } else if (step === 'budget') {
        if (!openRouterConsent) throw new Error('Godkänn den datareducerade OpenRouter-policyn.');
        if (!hasKey && apiKey.trim().length < 8) throw new Error('Lägg till din OpenRouter-nyckel.');
        if (!hasKey) {
          const keyResponse = await fetch('/api/keys', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: 'openrouter', apiKey: apiKey.trim(), consentVersion: 'openrouter-redacted-v1' }),
          });
          if (!keyResponse.ok) throw new Error((await keyResponse.json() as { error?: string }).error ?? 'Nyckeln kunde inte sparas.');
          setHasKey(true);
          setApiKey('');
        }
        const policyResponse = await fetch('/api/v1/autonomy/policy', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'REVIEW_EACH',
            enabled: false,
            maxDailySubmits: 3,
            minScoreThreshold: 85,
            budgetDayUsd: 0.03,
            budgetMissionUsd: 0.01,
            budgetVisionUsd: 0.005,
            cvUploadConsent: rights.cvUpload,
            portalAccountConsent: rights.portalAccount,
            termsConsent: rights.terms,
            emailSendConsent: rights.email,
            submitConsent: rights.submit,
          }),
        });
        if (!policyResponse.ok) throw new Error('Policyn kunde inte sparas.');
        await saveSection('budget', { reviewed: true, mode: 'REVIEW_EACH', caps: { day: 0.03, mission: 0.01, vision: 0.005 } });
      }
      await load();
      const nextIndex = Math.min(STEPS.length - 1, activeIndex + 1);
      setStep(STEPS[nextIndex][0]);
      toast.success('Sparat och verifierat.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Steget kunde inte sparas.');
    } finally {
      setSaving(false);
    }
  }

  async function uploadCv(file: File) {
    setSaving(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch('/api/profile/cv-upload', { method: 'POST', body: form });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error ?? 'CV:t kunde inte läsas.');
      await load();
      toast.success('Original-CV sparat och extraherat lokalt.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'CV:t kunde inte laddas upp.');
    } finally {
      setSaving(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function reextractCv() {
    setSaving(true);
    try {
      const response = await fetch('/api/profile/cv-reextract', { method: 'POST' });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error === 'NO_ORIGINAL_CV_FILE' ? 'Originalfilen saknas. Ladda upp CV:t igen.' : 'CV:t kunde inte läsas om.');
      await load();
      setStep('experience');
      toast.success('CV:t har lästs om lokalt och utkastet har uppdaterats.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'CV:t kunde inte läsas om.');
    } finally {
      setSaving(false);
    }
  }

  async function connectGmail() {
    setSaving(true);
    try {
      const response = await fetch('/api/v1/integrations/gmail', { method: 'POST' });
      const data = await response.json() as { authUrl?: string; error?: string; alreadyConnected?: boolean };
      if (data.alreadyConnected) { await load(); return; }
      if (!response.ok || !data.authUrl) throw new Error(data.error ?? 'Gmail kunde inte öppnas.');
      await openAuthUrlInBrowser(data.authUrl);
      for (let attempt = 0; attempt < 150; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const status = await fetch('/api/v1/integrations/gmail', { cache: 'no-store' });
        if (status.ok) {
          const current = await status.json() as IntegrationStatus;
          setGmail(current);
          if (current.connected) { toast.success('Gmail är verifierat.'); return; }
        }
      }
      throw new Error('Gmail-anslutningen tog för lång tid.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Gmail kunde inte anslutas.');
    } finally {
      setSaving(false);
    }
  }

  async function verifyGoogleIdentity() {
    setSaving(true);
    try {
      const response = await fetch('/api/v1/auth/google/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose: 'LINK_IDENTITY' }),
      });
      const data = await response.json() as { authUrl?: string; state?: string; error?: string };
      if (!response.ok || !data.authUrl || !data.state) throw new Error(data.error ?? 'Google kunde inte öppnas.');
      await openAuthUrlInBrowser(data.authUrl);
      for (let attempt = 0; attempt < 500; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const status = await fetch(`/api/v1/auth/google/status?state=${encodeURIComponent(data.state)}`, { cache: 'no-store' });
        if (status.status === 202) continue;
        if (!status.ok) throw new Error('Google-verifieringen slutfördes inte.');
        await load();
        toast.success('Google-identiteten är verifierad.');
        return;
      }
      throw new Error('Google-verifieringen tog för lång tid.');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Google-verifieringen misslyckades.');
    } finally {
      setSaving(false);
    }
  }

  async function pairTelegram() {
    setSaving(true);
    try {
      const response = await fetch('/api/v1/integrations/telegram', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceName: 'Nexus Desktop' }) });
      const data = await response.json() as IntegrationStatus;
      if (!response.ok) throw new Error('Telegram-koden kunde inte skapas.');
      setTelegram(data);
    } finally {
      setSaving(false);
    }
  }

  if (loading && !progress) {
    return <div className="mx-auto grid min-h-[70vh] max-w-5xl place-items-center"><div className="flex items-center gap-3 text-sm text-muted-foreground"><Loader2 className="size-5 animate-spin" />Kontrollerar profilens verkliga readiness…</div></div>;
  }

  return (
    <div className="mx-auto max-w-6xl py-5">
      <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-700">Profilgrund · {progress?.progressPercent ?? 0}% verifierad</p><h1 className="mt-1 font-display text-3xl tracking-tight">Gör Nexus redo för kvalitetsarbete</h1><p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">Samma verifierade profil styr både vilka jobb Fetch hämtar och hur Apply skriver, fyller i och dokumenterar varje ansökan.</p></div>
        <div className="grid grid-cols-3 gap-2 text-center text-[11px]"><Capability label="Fetch" ready={progress?.capabilities.fetchReady} /><Capability label="Förbered" ready={progress?.capabilities.applyPrepareReady} /><Capability label="Autonomi" ready={progress?.capabilities.autonomyReady} /></div>
      </div>
      <div className="mb-6 h-1.5 overflow-hidden rounded-full bg-accent"><div className="h-full rounded-full bg-emerald-600 transition-all" style={{ width: `${progress?.progressPercent ?? 0}%` }} /></div>

      <div className="grid gap-6 lg:grid-cols-[250px_minmax(0,1fr)]">
        <nav className="space-y-1" aria-label="Onboardingsteg">
          {STEPS.map(([id, label, description], index) => {
            const done = progress?.completedSteps.includes(id);
            const active = id === step;
            return <button key={id} type="button" onClick={() => setStep(id)} className={cn('flex w-full items-start gap-3 rounded-xl px-3 py-3 text-left transition', active ? 'bg-card shadow-sm ring-1 ring-border' : 'hover:bg-card/60')}><span className={cn('mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold', done ? 'bg-emerald-600 text-white' : active ? 'bg-foreground text-background' : 'bg-accent text-muted-foreground')}>{done ? <Check className="size-3.5" /> : index + 1}</span><span><span className="block text-sm font-semibold">{label}</span><span className="mt-0.5 block text-xs leading-snug text-muted-foreground">{description}</span></span></button>;
          })}
        </nav>

        <Card className="min-h-[560px] border-border/80 shadow-sm"><CardContent className="p-6 sm:p-8">
          {step === 'identity' && <Step title="Din permanenta profilidentitet" description="Google-subjektet binder all data till rätt person även om e-postadressen ändras."><StatusPanel ok={Boolean(profile?.google_verified)} title={profile?.google_verified ? profile.google_name || profile.name : 'Google behöver verifieras'} detail={profile?.google_email ?? profile?.email ?? 'Ingen e-post'} />{!profile?.google_verified && <Button onClick={() => void verifyGoogleIdentity()} disabled={saving}>{saving ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}Verifiera den här profilen med Google</Button>}<p className="text-sm leading-relaxed text-muted-foreground">Vill du lägga till en annan person gör du det från profilväljaren. Nexus skriver aldrig över den här profilen med någon annans Google-konto.</p></Step>}
          {step === 'cv_import' && <Step title="Original-CV som revisionskälla" description="Filen stannar lokalt. Texten extraheras lokalt och blir förslag — aldrig automatiskt sanningsdata."><input ref={fileRef} type="file" className="hidden" accept=".pdf,.docx,.txt,.md" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadCv(file); }} /><div className="rounded-2xl border border-dashed p-8 text-center"><FileText className="mx-auto size-8 text-muted-foreground" /><p className="mt-3 text-sm font-semibold">{profile?.cv_text ? `CV inläst · ${profile.cv_text.length.toLocaleString('sv-SE')} tecken` : 'PDF, DOCX eller textfil · max 8 MB'}</p><p className="mt-1 text-xs text-muted-foreground">Originalfilen bevaras oförändrad och varje senare dokument får hash och fact-mappning.</p><div className="mt-5 flex flex-wrap justify-center gap-2"><Button variant={profile?.cv_text ? 'outline' : 'default'} onClick={() => fileRef.current?.click()} disabled={saving}><Upload className="size-4" />{profile?.cv_text ? 'Byt original-CV' : 'Ladda upp CV'}</Button>{profile?.has_cv_file && <Button variant="outline" onClick={() => void reextractCv()} disabled={saving}><FileText className="size-4" />Läs om CV lokalt</Button>}</div></div></Step>}
          {step === 'fact_review' && <Step title="Bekräfta kärnfakta" description="Endast bekräftade värden kan skrivas i formulär eller användas i dokument."><FieldGrid fields={[['Namn','name'],['E-post','email'],['Telefon','phone'],['Ort','city']]} values={facts} onChange={(key, value) => setFacts((current) => ({ ...current, [key]: value }))} /><div className="rounded-xl bg-amber-50 p-4 text-sm text-amber-950"><strong>Ingen gissning:</strong> arbetstillstånd, lön, bakgrundskontroll, demografi och juridiska intyg frågas först när de verkligen behövs.</div></Step>}
          {step === 'contact' && <Step title="Kontakt och praktiska förutsättningar" description="Vanliga formulärfält sparas en gång och återanvänds med exakt revisionsspår."><div className="grid gap-4 sm:grid-cols-2"><LabeledInput label="Namn" value={personal.name} onChange={(value) => setPersonal({ ...personal, name: value })} /><LabeledInput label="Ort" value={personal.city} onChange={(value) => setPersonal({ ...personal, city: value })} /><LabeledInput label="E-post" value={contact.email} onChange={(value) => setContact({ ...contact, email: value })} /><LabeledInput label="Telefon" value={contact.phone} onChange={(value) => setContact({ ...contact, phone: value })} /><LabeledInput label="LinkedIn (valfritt)" value={contact.linkedin} onChange={(value) => setContact({ ...contact, linkedin: value })} /><LabeledInput label="Tillgänglighet (bekräftad)" value={personal.availability} onChange={(value) => setPersonal({ ...personal, availability: value })} /><LabeledInput label="Arbetsrätt i Sverige (lämna tomt om osäker)" value={personal.work_authorization} onChange={(value) => setPersonal({ ...personal, work_authorization: value })} /></div></Step>}
          {step === 'experience' && <Step title="CV-utkast för relevans" description="Nexus har läst ditt original-CV lokalt och förifyllt tydliga rader nedan. Kontrollera dem och spara med ett klick – du ska inte behöva skriva om ditt CV.">
            {(cvProposal.work.length || cvProposal.education.length || cvProposal.skills.length || cvProposal.languages.length) ? (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950"><strong>Lokalt CV-utkast klart.</strong> Inget i utkastet kan användas i ansökningar förrän du väljer <strong>Spara och fortsätt</strong>. Tomma datum och nivåer lämnas tomma i stället för att gissas.</div>
            ) : profile?.cv_text ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950"><strong>CV:t lästes in, men saknar tydliga rubriker eller rader som kan mappas säkert.</strong> Lägg till en rad nedan eller använd ett CV med rubriker som Erfarenhet, Utbildning, Kompetenser och Språk.</div>
            ) : null}
            <div className="flex items-center justify-between gap-3 pt-1"><h3 className="text-sm font-semibold">Arbetslivserfarenhet</h3><Button type="button" variant="outline" size="sm" onClick={() => setWorkEntries((entries) => [...entries, { ...EMPTY_WORK }])}><Plus className="size-3.5" />Lägg till rad</Button></div>
            {workEntries.length ? <div className="space-y-4">{workEntries.map((entry, index) => <div key={`work-${index}`} className="rounded-xl border bg-accent/20 p-4"><div className="mb-3 flex items-center justify-between gap-3"><p className="text-xs font-medium text-muted-foreground">Erfarenhet {index + 1}</p><Button type="button" variant="ghost" size="icon" aria-label={`Ta bort erfarenhet ${index + 1}`} onClick={() => setWorkEntries((entries) => entries.filter((_, itemIndex) => itemIndex !== index))}><Trash2 className="size-4" /></Button></div><div className="grid gap-3 sm:grid-cols-2"><LabeledInput label="Arbetsgivare" idSuffix={`work-${index}-employer`} value={entry.employer} onChange={(value) => setWorkEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, employer: value } : item))} /><LabeledInput label="Roll" idSuffix={`work-${index}-role`} value={entry.role} onChange={(value) => setWorkEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, role: value } : item))} /><LabeledInput label="År / period (om det står i CV:t)" idSuffix={`work-${index}-period`} value={entry.years} onChange={(value) => setWorkEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, years: value } : item))} /><LabeledInput label="Konkreta uppgifter eller resultat" idSuffix={`work-${index}-details`} value={entry.description} onChange={(value) => setWorkEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, description: value } : item))} /></div></div>)}</div> : <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">Ingen säker erfarenhetsrad hittades. Lägg bara till sådant som du själv kan bekräfta.</p>}
            <div className="flex items-center justify-between gap-3 pt-2"><h3 className="text-sm font-semibold">Utbildning</h3><Button type="button" variant="outline" size="sm" onClick={() => setEducationEntries((entries) => [...entries, { ...EMPTY_EDUCATION }])}><Plus className="size-3.5" />Lägg till rad</Button></div>
            {educationEntries.length ? <div className="space-y-4">{educationEntries.map((entry, index) => <div key={`education-${index}`} className="rounded-xl border bg-accent/20 p-4"><div className="mb-3 flex items-center justify-between gap-3"><p className="text-xs font-medium text-muted-foreground">Utbildning {index + 1}</p><Button type="button" variant="ghost" size="icon" aria-label={`Ta bort utbildning ${index + 1}`} onClick={() => setEducationEntries((entries) => entries.filter((_, itemIndex) => itemIndex !== index))}><Trash2 className="size-4" /></Button></div><div className="grid gap-3 sm:grid-cols-2"><LabeledInput label="Skola" idSuffix={`education-${index}-school`} value={entry.school} onChange={(value) => setEducationEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, school: value } : item))} /><LabeledInput label="Examen / program" idSuffix={`education-${index}-degree`} value={entry.degree} onChange={(value) => setEducationEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, degree: value } : item))} /><LabeledInput label="Examensår / period (om det står i CV:t)" idSuffix={`education-${index}-period`} value={entry.graduation_year} onChange={(value) => setEducationEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, graduation_year: value } : item))} /><LabeledInput label="Nivå (om det står i CV:t)" idSuffix={`education-${index}-level`} value={entry.level} onChange={(value) => setEducationEntries((entries) => entries.map((item, itemIndex) => itemIndex === index ? { ...item, level: value } : item))} /></div></div>)}</div> : null}
            <div className="grid gap-4 pt-2 sm:grid-cols-2"><LabeledArea label="Kompetenser · en per rad" value={skills} onChange={setSkills} /><LabeledArea label="Språk · exempel: Svenska — flytande" value={languages} onChange={setLanguages} /></div>
          </Step>}
          {step === 'job_strategy' && <Step title="Fetch ska kurera — inte fylla en lista" description="Målprofilen kombineras med annonsbevis, legitimitet, villkor och hårda konflikter innan ett jobb rekommenderas."><div className="grid gap-4 sm:grid-cols-2"><LabeledArea label="Målroller · en per rad" value={strategy.targetRoles} onChange={(value) => setStrategy({ ...strategy, targetRoles: value })} /><LabeledArea label="Orter / distans" value={strategy.locations} onChange={(value) => setStrategy({ ...strategy, locations: value })} /><LabeledArea label="Bra exempel · t.ex. Power, Elgiganten" value={strategy.goodEmployers} onChange={(value) => setStrategy({ ...strategy, goodEmployers: value })} /><LabeledArea label="Undvik · t.ex. telefonförsäljningsfunnel" value={strategy.avoidEmployers} onChange={(value) => setStrategy({ ...strategy, avoidEmployers: value })} /><LabeledArea label="Dealbreakers" value={strategy.dealbreakers} onChange={(value) => setStrategy({ ...strategy, dealbreakers: value })} /></div><div className="grid gap-2 rounded-xl border bg-accent/30 p-4 text-xs text-muted-foreground sm:grid-cols-5"><span>Rollmatch · 30</span><span>Erfarenhetsbevis · 25</span><span>Praktiskt · 20</span><span>Annonskvalitet · 15</span><span>Villkor/tillväxt · 10</span></div></Step>}
          {step === 'voice' && <Step title="Kvalitet med sanningsgräns" description="Varje brev anpassas till arbetsgivarens faktiska behov men alla påståenden måste mappa till en verifierad fact-revision."><LabeledArea label="Ton" value={voice.tone} onChange={(value) => setVoice({ ...voice, tone: value })} /><LabeledArea label="Dokumentstil" value={voice.documentStyle} onChange={(value) => setVoice({ ...voice, documentStyle: value })} /><LabeledArea label="Förbjudna påståenden · ett per rad" value={voice.forbiddenClaims} onChange={(value) => setVoice({ ...voice, forbiddenClaims: value })} /><div className="rounded-xl bg-emerald-50 p-4 text-sm text-emerald-950"><ShieldCheck className="mr-2 inline size-4" />Ett ogrunderat claim blockerar artefakten. Identitet och kontakt injiceras lokalt efter modellgenerering.</div></Step>}
          {step === 'integrations' && <Step title="Rätt kanal till rätt profil" description="Valfritt: Gmail verifierar kvitton och kan skicka till verifierade mottagare. Telegram fyller kunskapsluckor utan att blanda profiler."><div className="grid gap-4 sm:grid-cols-2"><IntegrationCard icon={Mail} title="Gmail" status={gmail.connected ? 'Hälsosam' : gmail.status} detail={gmail.email ?? 'Kan kopplas nu eller senare. E-postansökningar kräver samma Google-konto som profilen.'} connected={gmail.connected} action="Koppla Gmail" onClick={() => void connectGmail()} busy={saving} /><IntegrationCard icon={MessageCircle} title="Telegram" status={telegram.connected ? 'Hälsosam' : telegram.status} detail={telegram.pairingCode ? `Skicka /start ${telegram.pairingCode} till Nexus-boten.` : 'Kan kopplas nu eller senare. En Telegram-chat kan bara tillhöra en profil.'} connected={telegram.connected} action="Skapa kopplingskod" onClick={() => void pairTelegram()} busy={saving} /></div><p className="rounded-xl bg-accent/50 p-4 text-xs leading-relaxed text-muted-foreground">Du kan välja <strong>Spara och fortsätt</strong> utan att ansluta något. Fetch och förberedda ansökningar fungerar ändå; Gmail krävs först för e-postansökningar och Telegram först för autonom frågehantering.</p>{telegram.pairingCode && telegram.botUsername && <Button variant="outline" onClick={() => window.open(`https://t.me/${telegram.botUsername}?start=${telegram.pairingCode}`, '_blank', 'noopener,noreferrer')}><MessageCircle className="size-4" />Öppna Telegram</Button>}</Step>}
          {step === 'budget' && <Step title="Ett samlat säkerhetskontrakt" description="Det här är den enda samlade behörighetsgenomgången. Sen frågar Nexus bara när sann information, 2FA, BankID eller CAPTCHA faktiskt kräver dig."><div className="grid gap-3 sm:grid-cols-3"><Metric label="Per Stockholmsdygn" value="$0,03" /><Metric label="Per mission" value="$0,01" /><Metric label="Vision per anrop" value="$0,005" /></div><div className="rounded-xl border p-4"><label className="flex items-start gap-3 text-sm"><input type="checkbox" checked={openRouterConsent} onChange={(event) => setOpenRouterConsent(event.target.checked)} className="mt-1 size-4 accent-emerald-600" /><span><strong>OpenRouter datareducerad v1</strong><span className="mt-1 block text-xs leading-relaxed text-muted-foreground">Endast DeepSeek V4 Flash och Qwen3 VL 8B. Rått CV, identitet, credentials, OTP och känsliga fakta skickas aldrig.</span></span></label></div>{!hasKey && <div className="space-y-2"><Label htmlFor="openrouter-key">OpenRouter API-nyckel</Label><Input id="openrouter-key" type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-or-…" autoComplete="off" /><p className="text-xs text-muted-foreground">Sparas i en separat Keychain-post för just den här profilen.</p></div>}<div className="space-y-2"><p className="text-sm font-semibold">Förbered separata rättigheter</p>{([['cvUpload','Ladda upp verifierat CV'],['portalAccount','Skapa konto på verifierad ATS'],['terms','Godkänn versionsbundna obligatoriska villkor'],['email','Skicka till verifierad e-postmottagare'],['submit','Göra exakt ett deterministiskt slutklick']] as const).map(([key, label]) => <label key={key} className="flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm"><input type="checkbox" checked={rights[key]} onChange={(event) => setRights({ ...rights, [key]: event.target.checked })} className="mt-0.5 size-4 accent-emerald-600" /><span>{label}</span></label>)}</div><p className="rounded-xl bg-accent/50 p-4 text-xs leading-relaxed text-muted-foreground">Rättigheterna registreras versionsbundet men autonom drift aktiveras inte här. Global paus och Review each förblir aktiva tills du uttryckligen startar en Apply-session.</p></Step>}

          <div className="mt-8 flex items-center justify-between border-t pt-5"><Button variant="ghost" disabled={activeIndex === 0 || saving} onClick={() => setStep(STEPS[Math.max(0, activeIndex - 1)][0])}><ArrowLeft className="size-4" />Föregående</Button><div className="flex gap-2">{progress?.completedSteps.length === STEPS.length && <Button variant="outline" onClick={() => router.push('/autopilot/fetch')}>Öppna Fetch</Button>}<Button onClick={() => void completeCurrentStep()} disabled={saving}>{saving ? <Loader2 className="size-4 animate-spin" /> : progress?.completedSteps.includes(step) ? <CheckCircle2 className="size-4" /> : null}{progress?.completedSteps.includes(step) ? 'Verifiera igen' : 'Spara och fortsätt'}<ArrowRight className="size-4" /></Button></div></div>
        </CardContent></Card>
      </div>
    </div>
  );
}

function Step({ title, description, children }: { title: string; description: string; children: React.ReactNode }) { return <section className="space-y-5"><div><h2 className="text-2xl font-semibold tracking-tight">{title}</h2><p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p></div>{children}</section>; }
function Capability({ label, ready }: { label: string; ready?: boolean }) { return <div className={cn('rounded-lg border px-3 py-2', ready ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'bg-card text-muted-foreground')}><span className="block font-semibold">{label}</span><span>{ready ? 'Redo' : 'Ej redo'}</span></div>; }
function StatusPanel({ ok, title, detail }: { ok: boolean; title: string; detail: string }) { return <div className={cn('flex items-center gap-4 rounded-xl border p-4', ok ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50')}><span className={cn('grid size-10 place-items-center rounded-full', ok ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white')}>{ok ? <Check className="size-5" /> : <KeyRound className="size-5" />}</span><div><p className="text-sm font-semibold">{title}</p><p className="text-xs text-muted-foreground">{detail}</p></div></div>; }
function LabeledInput({ label, value, onChange, idSuffix }: { label: string; value: string; onChange: (value: string) => void; idSuffix?: string }) { const id = `field-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}${idSuffix ? `-${idSuffix}` : ''}`; return <div className="space-y-1.5"><Label htmlFor={id}>{label}</Label><Input id={id} value={value} onChange={(event) => onChange(event.target.value)} /></div>; }
function LabeledArea({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) { const id = `area-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`; return <div className="space-y-1.5"><Label htmlFor={id}>{label}</Label><Textarea id={id} rows={4} value={value} onChange={(event) => onChange(event.target.value)} /></div>; }
function FieldGrid({ fields, values, onChange }: { fields: Array<[string, string]>; values: Record<string, string>; onChange: (key: string, value: string) => void }) { return <div className="grid gap-4 sm:grid-cols-2">{fields.map(([label, key]) => <LabeledInput key={key} label={label} value={values[key] ?? ''} onChange={(value) => onChange(key, value)} />)}</div>; }
function IntegrationCard({ icon: Icon, title, status, detail, connected, action, onClick, busy }: { icon: typeof Mail; title: string; status: string; detail: string; connected: boolean; action: string; onClick: () => void; busy: boolean }) { return <div className="flex min-h-48 flex-col rounded-2xl border p-5"><span className={cn('grid size-10 place-items-center rounded-xl', connected ? 'bg-emerald-100 text-emerald-700' : 'bg-accent text-muted-foreground')}><Icon className="size-5" /></span><h3 className="mt-4 font-semibold">{title}</h3><p className={cn('mt-1 text-xs font-medium', connected ? 'text-emerald-700' : 'text-muted-foreground')}>{status}</p><p className="mt-2 flex-1 text-xs leading-relaxed text-muted-foreground">{detail}</p><Button className="mt-4" variant="outline" onClick={onClick} disabled={busy || connected}>{connected ? <><Check className="size-4" />Kopplad</> : action}</Button></div>; }
function Metric({ label, value }: { label: string; value: string }) { return <div className="rounded-xl border bg-accent/20 p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-xl font-semibold">{value}</p></div>; }
