'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Upload, FileText, Sparkles, CheckCircle2, Loader2, ArrowRight, Lightbulb, Briefcase, Target } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface IntakeQuestion {
  question: string;
  why: string;
  category: 'fact' | 'preference' | 'constraint' | 'answer';
}

const CATEGORY_LABEL: Record<IntakeQuestion['category'], string> = {
  fact: 'Fact',
  preference: 'Preference',
  constraint: 'Constraint',
  answer: 'Detail',
};

export default function OnboardingPage() {
  const [cvLength, setCvLength] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pasted, setPasted] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // Foundational Strategy
  const [strengths, setStrengths] = useState('');
  const [currentJob, setCurrentJob] = useState('');
  const [desiredJob, setDesiredJob] = useState('');
  const [strategySaved, setStrategySaved] = useState(false);

  // AI Interview
  const [questions, setQuestions] = useState<IntakeQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  // Load current CV state so returning users see where they are.
  useEffect(() => {
    fetch('/api/profile')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const cv = d?.profile?.cv_text;
        if (cv) setCvLength(cv.length);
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
      if (!res.ok || !data.success) throw new Error(data.error || 'Upload failed');
      setCvLength(data.length);
      toast.success(`CV loaded — ${data.length.toLocaleString()} characters from ${data.filename}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function savePasted() {
    if (pasted.trim().length < 30) {
      toast.error('Paste a bit more of your CV first.');
      return;
    }
    setUploading(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cv_text: pasted.trim() }),
      });
      if (!res.ok) throw new Error('Save failed');
      setCvLength(pasted.trim().length);
      toast.success('CV saved.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setUploading(false);
    }
  }

  async function saveFoundationalStrategy() {
    if (!strengths || !currentJob || !desiredJob) {
      toast.error('Vänligen svara på alla tre strategiska frågorna.');
      return;
    }

    setSaving(true);
    try {
      const payload = [
        { question: 'Vad är du bra på?', answer: strengths, category: 'fact' },
        { question: 'Vilket yrke jobbar du inom nu?', answer: currentJob, category: 'fact' },
        { question: 'Vilket yrke skulle du vilja jobba med?', answer: desiredJob, category: 'preference' }
      ];

      const res = await fetch('/api/onboarding/answers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: payload }),
      });
      
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Strategin kunde inte sparas');
      
      setStrategySaved(true);
      toast.success('Strategisk grund sparad! AI:n bygger nu dina söktermer.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Ett fel uppstod');
    } finally {
      setSaving(false);
    }
  }

  async function generateQuestions() {
    setGenerating(true);
    setDone(false);
    try {
      const res = await fetch('/api/onboarding/questions', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not generate questions');
      setQuestions(data.questions);
      setAnswers({});
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not generate questions');
    } finally {
      setGenerating(false);
    }
  }

  async function saveAiAnswers() {
    const payload = questions
      .map((q, i) => ({ question: q.question, answer: (answers[i] || '').trim(), category: q.category }))
      .filter((a) => a.answer.length > 0);
      
    if (payload.length === 0) {
      toast.error('Answer at least one question.');
      return;
    }
    
    setSaving(true);
    try {
      const res = await fetch('/api/onboarding/answers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: payload }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Save failed');
      setDone(true);
      toast.success(`Saved ${data.saved} grounded facts — the agent will use these, not guesses.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  const hasCv = (cvLength ?? 0) > 0;

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <PageHeader
        title="Strategisk Onboarding"
        description="Tre steg för att bygga AI:ns förståelse för vem du är, så att den söker rätt jobb och skriver sylvassa, sanningsenliga personliga brev."
      />

      {/* Step 1 — CV intake */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-brand" />
            Steg 1: Grunden (Ditt CV)
            {hasCv && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          </CardTitle>
          <CardDescription>
            Ladda upp ett CV (PDF, DOCX) eller klistra in text. Detta är sanningen som AI:n utgår ifrån och aldrig frångår.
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
                {cvLength?.toLocaleString()} tecken inlästa
              </span>
            )}
          </div>

          <div className="space-y-2 pt-2">
            <Label htmlFor="paste">…eller klistra in det manuellt</Label>
            <Textarea
              id="paste"
              rows={4}
              placeholder="Klistra in din profil här..."
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
            />
            <Button type="button" variant="outline" onClick={savePasted} disabled={uploading || pasted.trim().length < 30}>
              Spara inklistrat CV
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Step 2 — Foundational Strategy */}
      <Card className={hasCv ? "opacity-100 transition-opacity" : "opacity-50 pointer-events-none"}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Target className="h-4 w-4 text-brand" />
            Steg 2: Strategin
            {strategySaved && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          </CardTitle>
          <CardDescription>
            Beskriv tydligt vad du vill. AI:n kommer använda detta för att automatiskt lista ut vilka jobb den ska söka efter.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-2">
            <Label className="flex items-center gap-2"><Lightbulb className="h-4 w-4 text-amber-500" /> Vad är du bra på?</Label>
            <Input placeholder="T.ex: Jag är duktig på att strukturera upp projekt och lösa tekniska problem." value={strengths} onChange={e => setStrengths(e.target.value)} />
          </div>
          
          <div className="space-y-2">
            <Label className="flex items-center gap-2"><Briefcase className="h-4 w-4 text-slate-500" /> Vilket yrke jobbar du inom nu?</Label>
            <Input placeholder="T.ex: Backend-utvecklare, Snickare, Projektledare" value={currentJob} onChange={e => setCurrentJob(e.target.value)} />
          </div>
          
          <div className="space-y-2">
            <Label className="flex items-center gap-2"><Target className="h-4 w-4 text-brand" /> Vilket yrke skulle du vilja jobba med?</Label>
            <Input placeholder="T.ex: Jag vill jobba som Tech Lead eller CTO" value={desiredJob} onChange={e => setDesiredJob(e.target.value)} />
            <p className="text-xs text-muted-foreground pt-1">Denna fråga styr exakt vilka sökord AI:n kommer att använda på jobbplattformar.</p>
          </div>

          <Button type="button" onClick={saveFoundationalStrategy} disabled={saving || strategySaved}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            {strategySaved ? 'Strategi Sparad' : 'Spara Strategi'}
          </Button>
        </CardContent>
      </Card>

      {/* Step 3 — AI interview */}
      <Card className={strategySaved ? "opacity-100 transition-opacity" : "opacity-50 pointer-events-none"}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-brand" />
            Steg 3: Djupdykning (AI Intervju)
          </CardTitle>
          <CardDescription>
            AI:n har läst ditt CV och din strategi, och ställer nu några avgörande följdfrågor (t.ex. kring lön, dealbreakers, location) för att garantera att den agerar helt i ditt intresse.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Button type="button" variant={questions.length > 0 ? "outline" : "default"} onClick={generateQuestions} disabled={generating}>
            {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {questions.length ? 'Generera nya frågor' : 'Starta AI-intervjun'}
          </Button>

          {questions.length > 0 && (
            <div className="space-y-6 pt-4">
              {questions.map((q, i) => (
                <div key={i} className="space-y-2 border-l-2 border-brand/40 pl-4">
                  <div className="flex items-start justify-between gap-3">
                    <Label htmlFor={`q-${i}`} className="text-sm font-medium leading-relaxed">
                      {q.question}
                    </Label>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {CATEGORY_LABEL[q.category] ?? q.category}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">{q.why}</p>
                  <Textarea
                    id={`q-${i}`}
                    rows={2}
                    value={answers[i] || ''}
                    onChange={(e) => setAnswers((prev) => ({ ...prev, [i]: e.target.value }))}
                  />
                </div>
              ))}

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Button type="button" onClick={saveAiAnswers} disabled={saving}>
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Spara svar
                </Button>
                {done && (
                  <Button variant="default" className="bg-emerald-600 hover:bg-emerald-700 text-white" render={<Link href="/" />}>
                    Slutför Onboarding & Gå till Dashboard <ArrowRight className="ml-2 h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
