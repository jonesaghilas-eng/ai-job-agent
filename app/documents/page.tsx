'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { useJobs } from '@/lib/api';
import { PageHeader } from '@/components/ui/page-header';
import { Button } from '@/components/ui/button';

type ResumeDoc = {
  name: string; headline: string; location: string | null; email: string | null; phone: string | null;
  links: string[]; summary: string;
  experience: { role: string; company: string; period: string; bullets: string[] }[];
  skills: string[]; education: { school: string; detail: string; period: string }[];
};
type Scan = { ats_score: number; present_keywords: string[]; missing_keywords: string[]; suggestions: string[] };

const LANGUAGES = ['English', 'Svenska', 'Deutsch', 'Français', 'Español', 'Nederlands', 'Norsk', 'Dansk'];

function resumeToText(r: ResumeDoc): string {
  const exp = r.experience
    .map((e) => `${e.role} — ${e.company} (${e.period})\n${e.bullets.map((b) => `• ${b}`).join('\n')}`)
    .join('\n\n');
  const edu = r.education.map((e) => `${e.school} — ${e.detail} (${e.period})`).join('\n');
  return [
    r.name, r.headline,
    [r.location, r.email, r.phone, ...r.links].filter(Boolean).join(' · '),
    '', r.summary, '', 'EXPERIENCE', exp, '', 'SKILLS', r.skills.join(', '), '', 'EDUCATION', edu,
  ].join('\n');
}

export default function DocumentsPage() {
  const { data } = useJobs();
  const jobs = data?.jobs ?? [];

  const [buildJob, setBuildJob] = useState('');
  const [resume, setResume] = useState<ResumeDoc | null>(null);
  const [scanJob, setScanJob] = useState('');
  const [scan, setScan] = useState<Scan | null>(null);
  const [text, setText] = useState('');
  const [language, setLanguage] = useState('Svenska');
  const [translated, setTranslated] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  async function run<T>(key: string, url: string, body: unknown, onOk: (json: T) => void) {
    if (busy) return;
    setBusy(key);
    const id = toast.loading('Working…');
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({ success: false }));
      if (!json.success) toast.error(json.error ?? 'Failed.', { id });
      else { onOk(json); toast.success('Done.', { id }); }
    } catch {
      toast.error('Failed.', { id });
    } finally {
      setBusy(null);
    }
  }

  const jobOptions = (
    <>
      <option value="">No specific role (general)</option>
      {jobs.map((j) => <option key={j.id} value={j.id}>{j.title} — {j.company}</option>)}
    </>
  );

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Documents"
        title="Résumé tools"
        description="Build a tailored, ATS-friendly résumé from your profile, check it against a job, and translate it — all grounded in your real experience."
      />

      {/* Build */}
      <section className="mt-2">
        <h2 className="font-display text-lg">Build a résumé</h2>
        <div className="mt-3 flex flex-col gap-3 sm:flex-row">
          <select value={buildJob} onChange={(e) => setBuildJob(e.target.value)} className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-sm" aria-label="Tailor to role">
            {jobOptions}
          </select>
          <Button disabled={busy === 'build'} onClick={() => run<{ resume: ResumeDoc }>('build', '/api/resume/build', { jobId: buildJob || undefined }, (j) => setResume(j.resume))}>
            {busy === 'build' ? 'Building…' : 'Build'}
          </Button>
        </div>
        {resume && (
          <div className="mt-4 rounded-xl border border-border bg-card p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-display text-xl">{resume.name}</p>
                <p className="text-sm text-muted-foreground">{resume.headline}</p>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => { navigator.clipboard.writeText(resumeToText(resume)); toast.success('Copied'); }}>Copy</Button>
                <Button size="sm" variant="outline" onClick={() => window.print()}>Print / PDF</Button>
              </div>
            </div>
            <p className="mt-3 text-sm">{resume.summary}</p>
            <div className="mt-4 space-y-3">
              {resume.experience.map((e, i) => (
                <div key={i}>
                  <p className="text-sm font-medium">{e.role} — {e.company} <span className="text-muted-foreground">({e.period})</span></p>
                  <ul className="mt-1 list-disc pl-5 text-sm text-foreground/90">{e.bullets.map((b, k) => <li key={k}>{b}</li>)}</ul>
                </div>
              ))}
            </div>
            {resume.skills.length > 0 && <p className="mt-4 text-sm"><span className="font-medium">Skills:</span> {resume.skills.join(', ')}</p>}
          </div>
        )}
      </section>

      {/* Scan */}
      <section className="mt-10">
        <h2 className="font-display text-lg">ATS scan</h2>
        <div className="mt-3 flex flex-col gap-3 sm:flex-row">
          <select value={scanJob} onChange={(e) => setScanJob(e.target.value)} className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-sm" aria-label="Scan against role">
            <option value="">Choose a role…</option>
            {jobs.map((j) => <option key={j.id} value={j.id}>{j.title} — {j.company}</option>)}
          </select>
          <Button disabled={!scanJob || busy === 'scan'} onClick={() => run<{ scan: Scan }>('scan', '/api/resume/scan', { jobId: scanJob }, (j) => setScan(j.scan))}>
            {busy === 'scan' ? 'Scanning…' : 'Scan'}
          </Button>
        </div>
        {scan && (
          <div className="mt-4 rounded-xl border border-border bg-card p-5">
            <p className="text-sm">ATS match: <span className="font-display text-2xl">{scan.ats_score}</span>/100</p>
            {scan.missing_keywords.length > 0 && <p className="mt-2 text-sm"><span className="font-medium">Missing keywords:</span> {scan.missing_keywords.join(', ')}</p>}
            {scan.suggestions.length > 0 && <ul className="mt-2 list-disc pl-5 text-sm text-foreground/90">{scan.suggestions.map((s, i) => <li key={i}>{s}</li>)}</ul>}
          </div>
        )}
      </section>

      {/* Translate */}
      <section className="mt-10">
        <h2 className="font-display text-lg">Translate</h2>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="Paste résumé or cover-letter text…" className="mt-3 w-full rounded-md border border-border bg-card px-3 py-2 text-sm" />
        <div className="mt-2 flex flex-col gap-3 sm:flex-row">
          <select value={language} onChange={(e) => setLanguage(e.target.value)} className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-sm" aria-label="Target language">
            {LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          <Button disabled={!text.trim() || busy === 'translate'} onClick={() => run<{ translated: string }>('translate', '/api/resume/translate', { text, language }, (j) => setTranslated(j.translated))}>
            {busy === 'translate' ? 'Translating…' : 'Translate'}
          </Button>
        </div>
        {translated && <p className="mt-4 whitespace-pre-line rounded-xl border border-border bg-card p-5 text-sm">{translated}</p>}
      </section>
    </div>
  );
}
