'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Upload, FileText, Sparkles, CheckCircle2, Loader2, ArrowRight, Target } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { INTAKE_FIELDS } from '@/lib/intake-fields';

interface Strategy {
  queries: string[];
  positioning: string;
}

export default function OnboardingPage() {
  const [cvLength, setCvLength] = useState<number | null>(null);
  const [cvName, setCvName] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pasted, setPasted] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [strategy, setStrategy] = useState<Strategy | null>(null);

  // Load existing state so returning users see where they are.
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
          if (pref.strategy && (pref.queries || []).length) {
            setStrategy({ queries: pref.queries, positioning: pref.strategy });
          }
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
      toast.success(`CV inläst — ${data.length.toLocaleString()} tecken från ${data.filename}`);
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

  async function submitIntake() {
    const missing = INTAKE_FIELDS.filter((f) => f.required && !(answers[f.id] || '').trim());
    if (missing.length) {
      toast.error(`Fyll i: ${missing.map((f) => f.label).join(', ')}`);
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

  const hasCv = (cvLength ?? 0) > 0;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="Kom igång"
        description="Det här är grunden för allt AI:n gör. Ladda upp ditt riktiga CV och svara på några frågor — så vet AI:n exakt vilka jobb den ska söka och hur den ska skräddarsy varje ansökan, utan att hitta på."
      />

      {/* Step 1 — CV */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4" />
            1. Ditt riktiga CV
            {hasCv && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          </CardTitle>
          <CardDescription>
            Ladda upp en PDF, DOCX eller textfil. Det här är CV:t AI:n skickar med ansökningar och grundar alla svar i.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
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
              {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              Ladda upp CV
            </Button>
            {hasCv && (
              <span className="text-sm text-muted-foreground">
                {cvName ? `${cvName} — ` : ''}
                {cvLength?.toLocaleString()} tecken inlästa
              </span>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="paste">…eller klistra in det</Label>
            <Textarea
              id="paste"
              rows={4}
              placeholder="Klistra in CV-text här om du inte har en fil"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
            />
            <Button type="button" variant="outline" onClick={savePasted} disabled={uploading || pasted.trim().length < 30}>
              Spara inklistrat CV
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Step 2 — Intake */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Target className="h-4 w-4" />
            2. Din inriktning
          </CardTitle>
          <CardDescription>
            Svara så utförligt du vill — ju mer AI:n vet, desto bättre kan den söka och skräddarsy. Allt grundas i det du
            skriver; AI:n hittar aldrig på.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {INTAKE_FIELDS.map((f) => (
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
          ))}

          <Button type="button" onClick={submitIntake} disabled={!hasCv || submitting}>
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {strategy ? 'Uppdatera min strategi' : 'Skapa min strategi'}
          </Button>
          {!hasCv && <p className="text-sm text-muted-foreground">Lägg till ditt CV ovan först.</p>}
        </CardContent>
      </Card>

      {/* Strategy result */}
      {strategy && (
        <Card className="border-emerald-200 bg-emerald-50/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Din strategi
            </CardTitle>
            <CardDescription>Så här kommer AI:n att arbeta åt dig — grundat i ditt CV och dina svar.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="text-sm font-medium">Jobb den söker</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {strategy.queries.map((q) => (
                  <span key={q} className="rounded-full bg-white px-3 py-1 text-sm shadow-sm ring-1 ring-emerald-200">
                    {q}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <p className="text-sm font-medium">Hur den positionerar dig</p>
              <p className="mt-1 whitespace-pre-line text-sm text-muted-foreground">{strategy.positioning}</p>
            </div>
            <Button variant="outline" render={<Link href="/jobs" />}>
              Till jobben <ArrowRight className="h-4 w-4" />
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
