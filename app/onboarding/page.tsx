'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Upload,
  FileText,
  Sparkles,
  CheckCircle2,
  Loader2,
  ArrowRight,
  ArrowLeft,
  Target,
  Award,
  MapPin,
  ShieldCheck,
  User,
  Compass,
  KeyRound,
  Lock,
  ExternalLink,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { INTAKE_FIELDS, INTAKE_STEPS, type IntakeField } from '@/lib/intake-fields';
import { PROVIDERS, type ProviderId } from '@/lib/providers';

interface Strategy {
  queries: string[];
  positioning: string;
}

const STEP_ICONS: Record<string, typeof Target> = {
  background: User,
  direction: Compass,
  strengths: Award,
  practical: MapPin,
  voice: ShieldCheck,
};

// Question steps are derived from the shared intake definition (grouped by step).
const QUESTION_STEPS = INTAKE_STEPS.map((s) => ({
  id: s.id,
  title: s.title,
  subtitle: s.subtitle,
  icon: STEP_ICONS[s.id] ?? Target,
  fieldIds: INTAKE_FIELDS.filter((f) => f.step === s.id).map((f) => f.id),
}));

// Flow: CV → question groups → AI key (the key MUST exist before we ask the AI to
// build a strategy, otherwise synthesis silently fails). Key is the final step.
const KEY_STEP = 1 + QUESTION_STEPS.length;
const TOTAL_STEPS = KEY_STEP + 1; // CV + question groups + AI key

// Ordered so the recommended (cheapest, JSON-safe) provider is first.
const PROVIDER_ORDER: ProviderId[] = ['openrouter'];

export default function OnboardingPage() {
  const router = useRouter();
  const fieldsById = useMemo(() => new Map(INTAKE_FIELDS.map((f) => [f.id, f])), []);

  const [step, setStep] = useState(0); // 0 = CV, 1..4 = question groups
  const [cvLength, setCvLength] = useState<number | null>(null);
  const [cvName, setCvName] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pasted, setPasted] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [strategy, setStrategy] = useState<Strategy | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);

  // AI key step
  const [provider, setProvider] = useState<ProviderId>('openrouter');
  const [apiKey, setApiKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [keyMask, setKeyMask] = useState<string | null>(null);

  // Detect an existing key so returning users don't have to paste it again.
  useEffect(() => {
    fetch('/api/keys')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const active = (d?.keys || []).find((k: { is_active?: boolean }) => k?.is_active);
        if (active) {
          setKeySaved(true);
          setKeyMask(active.masked || null);
          if (active.provider) setProvider(active.provider);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const p = d?.profile;
        if (p?.cv_text) setCvLength(p.cv_text.length);
        const pref = p?.preferences;
        if (pref) {
          const saved = pref.intake_answers as Record<string, string> | undefined;
          if (saved && Object.keys(saved).length) {
            // Reload exactly what was entered last time.
            setAnswers((prev) => ({ ...prev, ...saved }));
          } else {
            // Older profiles (saved before raw answers were kept): rebuild what we can.
            setAnswers((prev) => ({
              ...prev,
              current_role: pref.current_role || '',
              desired_roles: (pref.queries || []).join(', '),
              seniority: (pref.seniority || []).join(', '),
              location: (pref.locations || []).join(', '),
              languages: (pref.languages || []).join(', '),
              dealbreakers: (pref.exclude_keywords || []).join(', '),
            }));
          }
          // Already set up? Show the finished strategy so returning here reads as
          // "done" instead of a blank form. They can still tweak via "Justera svar".
          if (p?.cv_text && (pref.queries?.length ?? 0) > 0 && pref.strategy) {
            setStrategy({ queries: pref.queries, positioning: pref.strategy });
          }
        }
      })
      .catch(() => {})
      .finally(() => setProfileLoading(false));
  }, []);

  // Autosave everything typed (debounced) so nothing is lost — adjusting answers
  // and coming back restores them exactly as left.
  useEffect(() => {
    if (Object.keys(answers).length === 0) return;
    const t = setTimeout(() => {
      fetch('/api/onboarding/answers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers }),
      }).catch(() => {});
    }, 800);
    return () => clearTimeout(t);
  }, [answers]);

  async function uploadFile(file: File) {
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/profile/cv-upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Uppladdning misslyckades');
      setCvLength(data.length);
      setCvName(data.filename);
      toast.success(`CV inläst — ${data.length.toLocaleString()} tecken`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Uppladdning misslyckades');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function savePasted() {
    if (pasted.trim().length < 30) {
      toast.error('Klistra in lite mer av ditt CV först.');
      return;
    }
    setUploading(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cv_text: pasted.trim() }),
      });
      if (!res.ok) throw new Error('Kunde inte spara');
      setCvLength(pasted.trim().length);
      toast.success('CV sparat.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Kunde inte spara');
    } finally {
      setUploading(false);
    }
  }

  const hasCv = (cvLength ?? 0) > 0;

  async function saveKey() {
    const key = apiKey.trim();
    if (key.length < 8) {
      toast.error('Nyckeln ser för kort ut — kontrollera att du kopierade hela.');
      return;
    }
    setSavingKey(true);
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, apiKey: key, consentVersion: 'openrouter-redacted-v1' }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Kunde inte spara nyckeln');
      setKeySaved(true);
      setKeyMask(data.key?.masked || null);
      setApiKey('');
      toast.success('Nyckeln är sparad i macOS Keychain.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Kunde inte spara nyckeln');
    } finally {
      setSavingKey(false);
    }
  }

  function next() {
    if (step === 0) {
      if (!hasCv) {
        toast.error('Lägg till ditt CV för att fortsätta.');
        return;
      }
      setStep(1);
      return;
    }
    // Final step: the AI key. Strategy synthesis needs it, so it's required here.
    if (step === KEY_STEP) {
      if (!keySaved) {
        toast.error('Lägg till en API-nyckel så att AI:n kan bygga din strategi.');
        return;
      }
      void submitIntake();
      return;
    }
    const group = QUESTION_STEPS[step - 1];
    const missing = group.fieldIds
      .map((id) => fieldsById.get(id))
      .filter((f): f is IntakeField => !!f && !!f.required && !(answers[f.id] || '').trim());
    if (missing.length) {
      toast.error(`Fyll i: ${missing.map((f) => f.label).join(', ')}`);
      return;
    }
    setStep(step + 1);
  }

  async function submitIntake() {
    const required = INTAKE_FIELDS.filter((f) => f.required && !(answers[f.id] || '').trim());
    if (required.length) {
      toast.error(`Fyll i: ${required.map((f) => f.label).join(', ')}`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/onboarding/intake', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Något gick fel');
      if (data.strategy) {
        setStrategy(data.strategy);
        toast.success('Klart! AI:n har byggt din strategi.');
      } else {
        toast.warning(data.warning || 'Sparat, men strategin kunde inte byggas — kontrollera din API-nyckel i Inställningar.');
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Något gick fel');
    } finally {
      setSubmitting(false);
    }
  }

  // Keep navigation visually stable while the existing strategy is loaded. Without
  // this guard, returning users briefly saw the first-time wizard before the API
  // response switched the page to the completed strategy.
  if (profileLoading) {
    return (
      <div className="mx-auto max-w-xl space-y-5 py-8" aria-busy="true" aria-label="Laddar strategi">
        <div className="h-8 w-48 animate-pulse rounded bg-accent" />
        <div className="h-4 w-full animate-pulse rounded bg-accent/70" />
        <div className="h-56 animate-pulse rounded-lg border border-border bg-card" />
      </div>
    );
  }

  // ---------- Strategy result (final) ----------
  if (strategy) {
    return (
      <div className="mx-auto max-w-xl space-y-6 py-6 text-center">
        <div className="mx-auto grid size-14 place-items-center rounded-full bg-emerald-100 text-emerald-700">
          <CheckCircle2 className="size-7" />
        </div>
        <div className="space-y-1.5">
          <h1 className="font-display text-3xl">Din strategi är klar</h1>
          <p className="text-muted-foreground">Så här arbetar AI:n åt dig — grundat i ditt CV och dina svar, utan att hitta på.</p>
        </div>
        <Card className="text-left">
          <CardContent className="space-y-5 py-6">
            <div>
              <p className="text-sm font-medium">Jobb den söker</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {strategy.queries.map((q) => (
                  <span key={q} className="rounded-full bg-accent px-3 py-1 text-sm font-medium">
                    {q}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <p className="text-sm font-medium">Hur den positionerar dig</p>
              <p className="mt-1.5 whitespace-pre-line text-sm leading-relaxed text-muted-foreground">{strategy.positioning}</p>
            </div>
          </CardContent>
        </Card>
        <div className="flex justify-center gap-3">
          <Button variant="outline" onClick={() => setStrategy(null)}>
            Öppna onboarding / justera svar
          </Button>
          <Button onClick={() => router.push('/applications')}>
            Till ansökningar <ArrowRight className="size-4" />
          </Button>
        </div>
      </div>
    );
  }

  const pct = Math.round(((step + 1) / TOTAL_STEPS) * 100);

  return (
    <div className="mx-auto max-w-xl space-y-8 py-4">
      {/* Header */}
      <div className="space-y-2 text-center">
        <h1 className="font-display text-3xl">Kom igång</h1>
        <p className="mx-auto max-w-md text-muted-foreground">
          Grunden för allt AI:n gör. Det tar någon minut — sen vet den exakt vilka jobb den ska söka och hur den
          skräddarsyr varje ansökan, utan att hitta på.
        </p>
      </div>

      {/* Progress */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>Steg {step + 1} av {TOTAL_STEPS}</span>
          <span>{pct}%</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-accent">
          <div className="h-full rounded-full bg-foreground transition-all duration-300" style={{ width: `${pct}%` }} />
        </div>
      </div>

      <Card>
        <CardContent className="space-y-6 py-6">
          {step === 0 ? (
            <>
              <StepHeading icon={FileText} title="Ditt riktiga CV" subtitle="Det här CV:t skickar AI:n med ansökningar och grundar alla svar i." done={hasCv} />
              <div className="flex flex-wrap items-center gap-3">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) uploadFile(f);
                  }}
                />
                <Button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}>
                  {uploading ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
                  Ladda upp CV
                </Button>
                {hasCv && (
                  <span className="inline-flex items-center gap-1.5 text-sm text-emerald-700">
                    <CheckCircle2 className="size-4" />
                    {cvName ? `${cvName} · ` : ''}
                    {cvLength?.toLocaleString()} tecken
                  </span>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="paste" className="text-sm text-muted-foreground">…eller klistra in texten</Label>
                <Textarea
                  id="paste"
                  rows={4}
                  placeholder="Klistra in ditt CV här om du inte har en fil"
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                />
                <Button type="button" variant="outline" size="sm" onClick={savePasted} disabled={uploading || pasted.trim().length < 30}>
                  Spara inklistrat CV
                </Button>
              </div>
            </>
          ) : step === KEY_STEP ? (
            <>
              <StepHeading
                icon={KeyRound}
                title="Koppla din AI"
                subtitle="AI:n driver allt — sökning, matchning och dina personliga brev. Lägg till en egen nyckel så bygger den din strategi i nästa steg."
                done={keySaved}
              />

              <div className="space-y-1.5">
                <Label htmlFor="provider">AI-leverantör</Label>
                <Select
                  value={provider}
                  onValueChange={(value) => {
                    setProvider(value as ProviderId);
                    setKeySaved(false);
                    setKeyMask(null);
                  }}
                >
                  <SelectTrigger id="provider" className="w-full">
                    <SelectValue>{(value: ProviderId | null) => (value ? PROVIDERS[value]?.label : 'Välj leverantör')}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {PROVIDER_ORDER.map((id) => (
                      <SelectItem key={id} value={id}>
                        {PROVIDERS[id].label}{id === 'deepseek' ? ' — rekommenderas (billigast)' : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <a
                  href={PROVIDERS[provider].consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
                >
                  Hämta en nyckel hos {PROVIDERS[provider].label} <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </div>

              {keySaved ? (
                <div className="flex items-center justify-between rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="size-4" />
                    Nyckel kopplad{keyMask ? ` · ${keyMask}` : ''}
                  </span>
                  <button
                    type="button"
                    className="text-xs underline underline-offset-2"
                    onClick={() => {
                      setKeySaved(false);
                      setKeyMask(null);
                    }}
                  >
                    Byt nyckel
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="apiKey">API-nyckel</Label>
                  <div className="flex gap-2">
                    <Input
                      id="apiKey"
                      type="password"
                      autoComplete="off"
                      placeholder="sk-…"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void saveKey();
                        }
                      }}
                    />
                    <Button type="button" onClick={() => void saveKey()} disabled={savingKey || apiKey.trim().length < 8}>
                      {savingKey ? <Loader2 className="size-4 animate-spin" /> : 'Spara'}
                    </Button>
                  </div>
                </div>
              )}

              <div className="flex items-start gap-2 rounded-md bg-accent/60 px-3 py-2.5 text-xs text-muted-foreground">
                <Lock className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  Nyckeln lagras endast i macOS Keychain. När du sparar godkänner du policy openrouter-redacted-v1:
                  endast datareducerade uppgifter får skickas via OpenRouter, aldrig rå CV-text, credentials, OTP eller personnummer.
                </span>
              </div>
            </>
          ) : (
            <>
              {(() => {
                const group = QUESTION_STEPS[step - 1];
                return (
                  <>
                    <StepHeading icon={group.icon} title={group.title} subtitle={group.subtitle} />
                    <div className="space-y-5">
                      {group.fieldIds.map((id) => {
                        const f = fieldsById.get(id);
                        if (!f) return null;
                        return (
                          <div key={f.id} className="space-y-1.5">
                            <Label htmlFor={f.id}>
                              {f.label}
                              {f.required && <span className="text-destructive"> *</span>}
                            </Label>
                            <p className="text-xs text-muted-foreground">{f.help}</p>
                            {f.multiline ? (
                              <Textarea
                                id={f.id}
                                rows={3}
                                value={answers[f.id] || ''}
                                onChange={(e) => setAnswers((prev) => ({ ...prev, [f.id]: e.target.value }))}
                              />
                            ) : (
                              <Input
                                id={f.id}
                                value={answers[f.id] || ''}
                                onChange={(e) => setAnswers((prev) => ({ ...prev, [f.id]: e.target.value }))}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </>
          )}

          {/* Nav */}
          <div className="flex items-center justify-between border-t border-border pt-5">
            <Button type="button" variant="ghost" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0 || submitting}>
              <ArrowLeft className="size-4" /> Tillbaka
            </Button>
            <Button
              type="button"
              onClick={next}
              disabled={submitting || (step === 0 && !hasCv) || (step === KEY_STEP && !keySaved)}
            >
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" /> Bygger strategi…
                </>
              ) : step === TOTAL_STEPS - 1 ? (
                <>
                  <Sparkles className="size-4" /> Skapa min strategi
                </>
              ) : (
                <>
                  Nästa <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function StepHeading({
  icon: Icon,
  title,
  subtitle,
  done,
}: {
  icon: typeof Target;
  title: string;
  subtitle: string;
  done?: boolean;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-foreground">
        <Icon className="size-5" />
      </div>
      <div className="space-y-0.5">
        <h2 className="flex items-center gap-2 font-display text-xl leading-tight">
          {title}
          {done && <CheckCircle2 className="size-4 text-emerald-600" />}
        </h2>
        <p className="text-sm text-muted-foreground">{subtitle}</p>
      </div>
    </div>
  );
}
