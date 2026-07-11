'use client';

import { useEffect, useMemo, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Trash2, Plus, KeyRound, ExternalLink, CheckCircle2, Circle } from 'lucide-react';
import { PROVIDERS, type ProviderId, isProviderId } from '@/lib/providers';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type ApiKey = { id: string; provider: string; label: string | null; masked: string; is_active: boolean };
type Profile = { default_provider: string | null; default_model: string | null; premium_model: string | null };

const keySchema = z.object({
  provider: z.enum(['anthropic', 'openai', 'xai', 'deepseek', 'alibaba', 'openrouter']),
  label: z.string().max(60).optional(),
  apiKey: z.string().min(8, 'That key looks too short.'),
});
type KeyValues = z.infer<typeof keySchema>;

export default function SettingsPage() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  const { register, handleSubmit, control, watch, reset, formState: { errors, isSubmitting } } =
    useForm<KeyValues>({
      resolver: zodResolver(keySchema),
      defaultValues: { provider: 'deepseek', label: '', apiKey: '' },
    });
  const provider = watch('provider');

  const load = async () => {
    try {
      const [k, p] = await Promise.all([
        fetch('/api/keys').then((r) => r.json()),
        fetch('/api/profile').then((r) => r.json()),
      ]);
      if (k.success) setKeys(k.keys);
      if (p.success) setProfile(p.profile);
    } catch {
      toast.error('Could not load settings.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, []);

  const activeProvider = useMemo<ProviderId | null>(() => {
    const active = keys.find((k) => k.is_active);
    if (active && isProviderId(active.provider)) return active.provider;
    if (profile?.default_provider && isProviderId(profile.default_provider)) return profile.default_provider;
    return null;
  }, [keys, profile]);

  const addKey = async (values: KeyValues) => {
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      // The response isn't always JSON (an auth redirect or a 500 returns HTML) —
      // parse defensively so a non-JSON body surfaces a real message instead of
      // throwing and leaving the form looking like "nothing happened".
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        reset({ provider: values.provider, label: '', apiKey: '' });
        toast.success('Key saved and encrypted.');
        await load();
        return;
      }
      if (res.status === 401) {
        toast.error('You are signed out — reload the page and sign in, then save again.');
        return;
      }
      toast.error(data?.error ?? `Could not save key (HTTP ${res.status}).`);
    } catch (err) {
      toast.error(err instanceof Error ? `Could not save key: ${err.message}` : 'Could not save key — network error.');
    }
  };

  // Surface validation blocks: without this, an invalid field silently prevents
  // submit (the provider field has no inline error slot) and looks like a no-op.
  const onInvalid = () => toast.error('Check the form — pick a provider and paste a key (at least 8 characters).');

  const toggleActive = async (id: string, is_active: boolean) => {
    await fetch('/api/keys', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, is_active }) });
    await load();
  };

  const deleteKey = async (id: string) => {
    await fetch(`/api/keys?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast.success('Key removed.');
    await load();
  };

  const saveModels = async (patch: Partial<Profile>) => {
    const res = await fetch('/api/profile', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    const data = await res.json();
    if (data.success) {
      setProfile(data.profile);
      toast.success('Model preferences saved.');
    }
  };

  const models = activeProvider ? PROVIDERS[activeProvider].models : [];

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Configuration"
        title="Settings"
        description="Connect any provider. Keys are encrypted at rest and used via the AI Gateway — never exposed to the browser."
      />

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="size-4 text-brand" aria-hidden="true" /> Add an API key</CardTitle>
          <CardDescription>Paste a key from any supported provider — the engine adapts automatically.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit(addKey, onInvalid)} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="provider" className="mb-1.5 block">Provider</Label>
                <Controller
                  control={control}
                  name="provider"
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger id="provider" className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Object.values(PROVIDERS).map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  )}
                />
                <a href={PROVIDERS[provider].consoleUrl} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-xs text-brand hover:underline">
                  Get a key <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </div>
              <div>
                <Label htmlFor="label" className="mb-1.5 block">Label (optional)</Label>
                <Input id="label" {...register('label')} placeholder="e.g. Personal DeepSeek" />
              </div>
            </div>
            <div>
              <Label htmlFor="apiKey" className="mb-1.5 block">API key</Label>
              <Input id="apiKey" type="password" autoComplete="off" {...register('apiKey')} placeholder={PROVIDERS[provider].keyHint} aria-invalid={Boolean(errors.apiKey)} />
              {errors.apiKey && <p className="mt-1 text-xs text-destructive">{errors.apiKey.message}</p>}
            </div>
            <div>
              <Button type="submit" disabled={isSubmitting}><Plus aria-hidden="true" /> {isSubmitting ? 'Saving…' : 'Save key'}</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Your keys</CardTitle>
          <CardDescription>Stored encrypted (AES-256-GCM). Only a masked hint is shown.</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-3"><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
          ) : keys.length === 0 ? (
            <p className="text-sm text-muted-foreground">No keys yet. Add one above to activate the agent.</p>
          ) : (
            <ul className="divide-y divide-border">
              {keys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{PROVIDERS[k.provider as ProviderId]?.label ?? k.provider}</span>
                      {k.is_active ? <Badge>Active</Badge> : <Badge variant="outline">Inactive</Badge>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground"><code>{k.masked}</code>{k.label ? ` · ${k.label}` : ''}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="icon" onClick={() => toggleActive(k.id, !k.is_active)} aria-label={k.is_active ? 'Deactivate' : 'Activate'}>
                      {k.is_active ? <CheckCircle2 className="text-brand" aria-hidden="true" /> : <Circle aria-hidden="true" />}
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => deleteKey(k.id)} aria-label="Delete key">
                      <Trash2 className="text-destructive" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Models</CardTitle>
          <CardDescription>
            {activeProvider ? 'Pick a cheap model for scoring and a stronger one for cover letters.' : 'Activate a key above to choose models.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {activeProvider && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label className="mb-1.5 block">Scoring model</Label>
                <Select value={profile?.default_model ?? 'auto'} onValueChange={(v) => saveModels({ default_provider: activeProvider, default_model: v === 'auto' ? null : v })}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto (cheapest)</SelectItem>
                    {models.map((m) => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="mb-1.5 block">Cover-letter model</Label>
                <Select value={profile?.premium_model ?? 'auto'} onValueChange={(v) => saveModels({ default_provider: activeProvider, premium_model: v === 'auto' ? null : v })}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">Auto (strongest)</SelectItem>
                    {models.map((m) => <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
