'use client';

import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Save } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { ProfileGraph } from '@/components/app/profile-graph';

const schema = z.object({
  name: z.string().max(120),
  cv_text: z.string(),
  queries: z.string().min(1, 'Add at least one role to search for.'),
  locations: z.string(),
  remote: z.enum(['any', 'remote', 'hybrid', 'onsite']),
  employment_types: z.string(),
  seniority: z.string(),
  min_salary: z.string(),
  currency: z.string(),
  industries: z.string(),
  must_have: z.string(),
  exclude_keywords: z.string(),
  exclude_companies: z.string(),
  languages: z.string(),
  min_score: z.number().min(0).max(1),
  tone: z.string(),
  notes: z.string(),
});
type Values = z.infer<typeof schema>;

const csv = (a: unknown): string => (Array.isArray(a) ? a.join(', ') : '');
const split = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);

export default function ProfilePage() {
  const [loading, setLoading] = useState(true);
  const {
    register, handleSubmit, reset, watch,
    formState: { isSubmitting, errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: '', cv_text: '', queries: '', locations: '', remote: 'any', employment_types: '',
      seniority: '', min_salary: '', currency: 'SEK', industries: '', must_have: '',
      exclude_keywords: '', exclude_companies: '', languages: '', min_score: 0.75, tone: '', notes: '',
    },
  });

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => r.json())
      .then((data) => {
        if (data.success) {
          const p = data.profile;
          const pref = p.preferences ?? {};
          reset({
            name: p.name ?? '',
            cv_text: p.cv_text ?? '',
            queries: csv(pref.queries),
            locations: csv(pref.locations),
            remote: pref.remote ?? 'any',
            employment_types: csv(pref.employment_types),
            seniority: csv(pref.seniority),
            min_salary: pref.min_salary != null ? String(pref.min_salary) : '',
            currency: pref.currency ?? 'SEK',
            industries: csv(pref.industries),
            must_have: csv(pref.must_have),
            exclude_keywords: csv(pref.exclude_keywords),
            exclude_companies: csv(pref.exclude_companies),
            languages: csv(pref.languages),
            min_score: pref.min_score ?? 0.75,
            tone: pref.tone ?? '',
            notes: pref.notes ?? '',
          });
        }
      })
      .catch(() => toast.error('Could not load profile.'))
      // eslint-disable-next-line react-hooks/set-state-in-effect
      .finally(() => setLoading(false));
  }, [reset]);

  const minScore = watch('min_score');

  const onSubmit = async (v: Values) => {
    const salary = v.min_salary.trim() === '' ? null : Number(v.min_salary);
    const res = await fetch('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: v.name,
        cv_text: v.cv_text,
        preferences: {
          queries: split(v.queries),
          locations: split(v.locations),
          remote: v.remote,
          employment_types: split(v.employment_types),
          seniority: split(v.seniority),
          min_salary: salary != null && Number.isFinite(salary) ? salary : null,
          currency: v.currency,
          industries: split(v.industries),
          must_have: split(v.must_have),
          exclude_keywords: split(v.exclude_keywords),
          exclude_companies: split(v.exclude_companies),
          languages: split(v.languages),
          min_score: v.min_score,
          tone: v.tone,
          notes: v.notes,
        },
      }),
    });
    const data = await res.json();
    toast[data.success ? 'success' : 'error'](data.success ? 'Profile saved.' : data.error ?? 'Could not save.');
  };

  const field = (id: keyof Values, label: string, placeholder?: string) => (
    <div>
      <Label htmlFor={id} className="mb-1.5 block">{label}</Label>
      <Input id={id} {...register(id)} placeholder={placeholder} />
    </div>
  );

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader eyebrow="You" title="Profile" description="Tell the agent who you are and exactly what to look for — it tailors search, scoring and letters to this." />

      {loading ? (
        <div className="space-y-4"><Skeleton className="h-11 w-full" /><Skeleton className="h-48 w-full" /></div>
      ) : (
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>About you</CardTitle>
              <CardDescription>Your CV is the source of truth for tailoring.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="name" className="mb-1.5 block">Name</Label>
                <Input id="name" {...register('name')} />
              </div>
              <div>
                <Label htmlFor="cv" className="mb-1.5 block">CV / résumé</Label>
                <Textarea id="cv" className="min-h-64" {...register('cv_text')} placeholder="Paste your full CV — experience, skills, achievements…" />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Advanced targeting</CardTitle>
              <CardDescription>Comma-separate multiple values. Everything here shapes which jobs are sourced, how they&apos;re scored, and how letters are written.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="queries" className="mb-1.5 block">Roles to search for</Label>
                <Input id="queries" {...register('queries')} placeholder="e.g. frontend developer, react engineer, UX engineer" aria-invalid={Boolean(errors.queries)} />
                {errors.queries && <p className="mt-1 text-xs text-destructive">{errors.queries.message}</p>}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                {field('locations', 'Locations', 'Göteborg, Stockholm, Remote')}
                <div>
                  <Label htmlFor="remote" className="mb-1.5 block">Work mode</Label>
                  <select id="remote" {...register('remote')} className="h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
                    <option value="any">Any</option>
                    <option value="remote">Remote</option>
                    <option value="hybrid">Hybrid</option>
                    <option value="onsite">On-site</option>
                  </select>
                </div>
                {field('employment_types', 'Employment types', 'full-time, contract')}
                {field('seniority', 'Seniority', 'senior, lead')}
                {field('min_salary', 'Minimum salary', 'e.g. 600000')}
                {field('currency', 'Currency', 'SEK')}
                {field('industries', 'Preferred industries', 'fintech, health, gaming')}
                {field('languages', 'Working languages', 'Swedish, English')}
              </div>

              {field('must_have', 'Must-have keywords', 'React, TypeScript')}
              {field('exclude_keywords', 'Dealbreakers (avoid)', 'on-call, relocation, PHP')}
              {field('exclude_companies', 'Avoid these companies', 'Acme, Foo AB')}

              <div>
                <Label htmlFor="tone" className="mb-1.5 block">Cover-letter tone</Label>
                <Input id="tone" {...register('tone')} placeholder="e.g. confident and warm, concise, technical" />
              </div>
              <div>
                <Label htmlFor="notes" className="mb-1.5 block">Extra guidance for the agent</Label>
                <Textarea id="notes" {...register('notes')} placeholder="Anything else: career goals, what you value, things to emphasize or avoid…" />
              </div>

              <div>
                <Label htmlFor="min_score" className="mb-1.5 block">
                  Minimum match score to draft a letter: {Math.round((minScore ?? 0) * 100)}%
                </Label>
                <input id="min_score" type="range" min={0} max={1} step={0.05} {...register('min_score', { valueAsNumber: true })} className="w-full cursor-pointer accent-[var(--brand)]" />
              </div>
            </CardContent>
          </Card>

          <Button type="submit" disabled={isSubmitting}><Save aria-hidden="true" /> {isSubmitting ? 'Saving…' : 'Save profile'}</Button>
        </form>
      )}

      {!loading && <div className="mt-6"><ProfileGraph /></div>}
    </div>
  );
}
