'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Upload, FileText, Sparkles, CheckCircle2, Loader2, ArrowRight } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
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

  async function saveAnswers() {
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
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="Get started"
        description="Two steps: load your real CV, then answer a short AI-led interview so the agent searches and applies as you — without making things up."
      />

      {/* Step 1 — CV intake */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4" />
            1. Your real CV
            {hasCv && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          </CardTitle>
          <CardDescription>
            Upload a PDF, DOCX, or text file. This is the actual CV the agent sends with applications and grounds every
            answer in.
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
              Upload CV file
            </Button>
            {hasCv && (
              <span className="text-sm text-muted-foreground">
                {cvLength?.toLocaleString()} characters on file
              </span>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="paste">…or paste it</Label>
            <Textarea
              id="paste"
              rows={5}
              placeholder="Paste your CV text here if you don't have a file handy"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
            />
            <Button type="button" variant="outline" onClick={savePasted} disabled={uploading || pasted.trim().length < 30}>
              Save pasted CV
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Step 2 — AI interview */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" />
            2. The interview
          </CardTitle>
          <CardDescription>
            The agent reads your CV and asks only the critical things it can&apos;t safely infer — work authorization,
            salary, dealbreakers, your strongest achievements. Your answers become grounded facts it never invents.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!hasCv && (
            <p className="text-sm text-muted-foreground">Add your CV above first — the questions are built from it.</p>
          )}

          <Button type="button" onClick={generateQuestions} disabled={!hasCv || generating}>
            {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {questions.length ? 'Regenerate questions' : 'Start the interview'}
          </Button>

          {questions.length > 0 && (
            <div className="space-y-5 pt-2">
              {questions.map((q, i) => (
                <div key={i} className="space-y-2 border-l-2 border-muted pl-4">
                  <div className="flex items-start justify-between gap-3">
                    <Label htmlFor={`q-${i}`} className="text-sm font-medium">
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

              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" onClick={saveAnswers} disabled={saving}>
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Save answers
                </Button>
                {done && (
                  <Button variant="outline" render={<Link href="/jobs" />}>
                    Find jobs <ArrowRight className="h-4 w-4" />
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
