'use client';

import { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Textarea, Label } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';

type ProfileForm = {
  name: string;
  cv_text: string;
  query: string;
  min_score: number;
  locations: string;
};

export default function ProfilePage() {
  const [form, setForm] = useState<ProfileForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; msg: string } | null>(null);

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => r.json())
      .then((data) => {
        if (data.success) {
          const p = data.profile;
          setForm({
            name: p.name ?? '',
            cv_text: p.cv_text ?? '',
            query: p.preferences?.query ?? '',
            min_score: p.preferences?.min_score ?? 0.75,
            locations: (p.preferences?.locations ?? []).join(', '),
          });
        }
      });
  }, []);

  const update = (patch: Partial<ProfileForm>) =>
    setForm((f) => (f ? { ...f, ...patch } : f));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          cv_text: form.cv_text,
          preferences: {
            query: form.query,
            min_score: form.min_score,
            locations: form.locations
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          },
        }),
      });
      const data = await res.json();
      setStatus(
        data.success
          ? { kind: 'ok', msg: 'Profile saved.' }
          : { kind: 'err', msg: data.error ?? 'Could not save.' },
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl px-6 py-10 md:px-10">
      <header className="mb-8">
        <h1 className="text-2xl font-bold tracking-tight">Profile</h1>
        <p className="mt-1 text-sm text-muted">
          The agent uses this to score jobs and write cover letters in your voice.
        </p>
      </header>

      {status && (
        <div
          role="status"
          className={`mb-6 rounded-lg border px-4 py-3 text-sm ${
            status.kind === 'ok'
              ? 'border-accent/30 bg-accent/10 text-accent'
              : 'border-danger/30 bg-danger/10 text-danger'
          }`}
        >
          {status.msg}
        </div>
      )}

      {!form ? (
        <div className="space-y-4">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : (
        <form onSubmit={save} className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>About you</CardTitle>
              <CardDescription>Your CV is the source of truth for tailoring.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="name">Name</Label>
                <Input id="name" value={form.name} onChange={(e) => update({ name: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="cv">CV / résumé</Label>
                <Textarea
                  id="cv"
                  className="min-h-64"
                  value={form.cv_text}
                  onChange={(e) => update({ cv_text: e.target.value })}
                  placeholder="Paste your full CV here — experience, skills, achievements…"
                />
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
                <Label htmlFor="query">Target role / query</Label>
                <Input
                  id="query"
                  value={form.query}
                  onChange={(e) => update({ query: e.target.value })}
                  placeholder="e.g. frontend developer"
                />
              </div>
              <div>
                <Label htmlFor="locations">Locations (comma-separated)</Label>
                <Input
                  id="locations"
                  value={form.locations}
                  onChange={(e) => update({ locations: e.target.value })}
                  placeholder="e.g. Göteborg, Stockholm, Remote"
                />
              </div>
              <div>
                <Label htmlFor="min_score">
                  Minimum match score to draft a letter: {Math.round(form.min_score * 100)}%
                </Label>
                <input
                  id="min_score"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={form.min_score}
                  onChange={(e) => update({ min_score: Number(e.target.value) })}
                  className="w-full cursor-pointer accent-[var(--color-primary)]"
                />
              </div>
            </CardContent>
          </Card>

          <Button type="submit" disabled={saving}>
            <Save className="h-4 w-4" aria-hidden="true" />
            {saving ? 'Saving…' : 'Save profile'}
          </Button>
        </form>
      )}
    </div>
  );
}
