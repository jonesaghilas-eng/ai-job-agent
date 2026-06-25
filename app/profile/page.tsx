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
  query: z.string().min(1, 'Add a target role or query.'),
  min_score: z.number().min(0).max(1),
  locations: z.string(),
});
type Values = z.infer<typeof schema>;

export default function ProfilePage() {
  const [loading, setLoading] = useState(true);
  const {
    register, handleSubmit, reset, watch,
    formState: { isSubmitting, errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', cv_text: '', query: '', min_score: 0.75, locations: '' },
  });

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => r.json())
      .then((data) => {
        if (data.success) {
          const p = data.profile;
          reset({
            name: p.name ?? '',
            cv_text: p.cv_text ?? '',
            query: p.preferences?.query ?? '',
            min_score: p.preferences?.min_score ?? 0.75,
            locations: (p.preferences?.locations ?? []).join(', '),
          });
        }
      })
      .catch(() => toast.error('Could not load profile.'))
      // eslint-disable-next-line react-hooks/set-state-in-effect
      .finally(() => setLoading(false));
  }, [reset]);

  const minScore = watch('min_score');

  const onSubmit = async (values: Values) => {
    const res = await fetch('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: values.name,
        cv_text: values.cv_text,
        preferences: {
          query: values.query,
          min_score: values.min_score,
          locations: values.locations.split(',').map((s) => s.trim()).filter(Boolean),
        },
      }),
    });
    const data = await res.json();
    toast[data.success ? 'success' : 'error'](data.success ? 'Profile saved.' : data.error ?? 'Could not save.');
  };

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader eyebrow="You" title="Profile" description="The agent uses this to score jobs and write cover letters in your voice." />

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
              <CardTitle>Search targeting</CardTitle>
              <CardDescription>What kind of jobs the agent should look for.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="query" className="mb-1.5 block">Target role / query</Label>
                <Input id="query" {...register('query')} placeholder="e.g. frontend developer" aria-invalid={Boolean(errors.query)} />
                {errors.query && <p className="mt-1 text-xs text-destructive">{errors.query.message}</p>}
              </div>
              <div>
                <Label htmlFor="locations" className="mb-1.5 block">Locations (comma-separated)</Label>
                <Input id="locations" {...register('locations')} placeholder="e.g. Göteborg, Stockholm, Remote" />
              </div>
              <div>
                <Label htmlFor="min_score" className="mb-1.5 block">
                  Minimum match score to draft a letter: {Math.round((minScore ?? 0) * 100)}%
                </Label>
                <input
                  id="min_score"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  {...register('min_score', { valueAsNumber: true })}
                  className="w-full cursor-pointer accent-[var(--brand)]"
                />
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
