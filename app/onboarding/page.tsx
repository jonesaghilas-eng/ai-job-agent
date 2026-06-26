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
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { INTAKE_FIELDS, type IntakeField } from '@/lib/intake-fields';

interface Strategy {
  queries: string[];
  positioning: string;
}

type StepDef = {
  id: string;
  title: string;
  subtitle: string;
  icon: typeof Target;
  fieldIds: string[];
};

const QUESTION_STEPS: StepDef[] = [
  { id: 'role', title: 'Din roll', subtitle: 'Vad du gör idag och vart du vill.', icon: Target, fieldIds: ['current_role', 'desired_roles', 'seniority'] },
  { id: 'strengths', title: 'Dina styrkor', subtitle: 'Det AI:n ska lyfta fram i varje ansökan.', icon: Award, fieldIds: ['strengths', 'achievements'] },
  { id: 'practical', title: 'Praktiskt', subtitle: 'Var, hur och på vilka villkor du vill jobba.', icon: MapPin, fieldIds: ['location', 'work_authorization', 'salary', 'languages'] },
  { id: 'limits', title: 'Ramar', subtitle: 'Vad AI:n ska undvika och aldrig påstå om dig.', icon: ShieldCheck, fieldIds: ['dealbreakers', 'must_not_claim', 'elaboration'] },
];

const TOTAL_STEPS = 1 + QUESTION_STEPS.length; // CV + question groups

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

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const p = d?.profile;
        if (p?.cv_text) setCvLength(p.cv_text.length);
        if (p?.preferences) {
          const pref = p.preferences;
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
      })
      .catch(() => {});
  }, []);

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

  function next() {
    if (step === 0) {
      if (!hasCv) {
        toast.error('Lägg till ditt CV för att fortsätta.');
        return;
      }
      setStep(1);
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
    if (step < TOTAL_STEPS - 1) setStep(step + 1);
    else void submitIntake();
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
            Justera svar
          </Button>
          <Button onClick={() => router.push('/jobs')}>
            Till jobben <ArrowRight className="size-4" />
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
            <Button type="button" onClick={next} disabled={submitting || (step === 0 && !hasCv)}>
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
