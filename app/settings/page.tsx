'use client';

import { useEffect, useMemo, useState } from 'react';
import { Trash2, Plus, KeyRound, ExternalLink, CheckCircle2, Circle } from 'lucide-react';
import { PROVIDERS, type ProviderId, isProviderId } from '@/lib/providers';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Select, Label } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';

type ApiKey = {
  id: string;
  provider: string;
  label: string | null;
  masked: string;
  is_active: boolean;
  created_at: string;
};

type Profile = {
  default_provider: string | null;
  default_model: string | null;
  premium_model: string | null;
};

export default function SettingsPage() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; msg: string } | null>(null);

  const [provider, setProvider] = useState<ProviderId>('deepseek');
  const [apiKey, setApiKey] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const [k, p] = await Promise.all([
        fetch('/api/keys').then((r) => r.json()),
        fetch('/api/profile').then((r) => r.json()),
      ]);
      if (k.success) setKeys(k.keys);
      if (p.success) setProfile(p.profile);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const activeProvider = useMemo<ProviderId | null>(() => {
    const active = keys.find((k) => k.is_active);
    if (active && isProviderId(active.provider)) return active.provider;
    if (profile?.default_provider && isProviderId(profile.default_provider)) return profile.default_provider;
    return null;
  }, [keys, profile]);

  const addKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey, label }),
      });
      const data = await res.json();
      if (data.success) {
        setApiKey('');
        setLabel('');
        setStatus({ kind: 'ok', msg: 'Key saved and encrypted.' });
        await load();
      } else {
        setStatus({ kind: 'err', msg: data.error ?? 'Could not save key.' });
      }
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (id: string, is_active: boolean) => {
    await fetch('/api/keys', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, is_active }),
    });
    await load();
  };

  const deleteKey = async (id: string) => {
    await fetch(`/api/keys?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    await load();
  };

  const saveModels = async (patch: Partial<Profile>) => {
    const res = await fetch('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (data.success) {
      setProfile(data.profile);
      setStatus({ kind: 'ok', msg: 'Model preferences saved.' });
    }
  };

  const models = activeProvider ? PROVIDERS[activeProvider].models : [];

  return (
    <div className="mx-auto max-w-3xl px-6 py-10 md:px-10">
      <header className="mb-8">
        <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted">
          Connect any provider. Your key is encrypted at rest and used via the AI Gateway — never exposed to the browser.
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

      {/* Add a key */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" /> Add an API key
          </CardTitle>
          <CardDescription>
            Paste a key from any supported provider — the engine adapts automatically.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={addKey} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="provider">Provider</Label>
                <Select
                  id="provider"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as ProviderId)}
                >
                  {Object.values(PROVIDERS).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </Select>
                <a
                  href={PROVIDERS[provider].consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1.5 inline-flex items-center gap-1 text-xs text-primary hover:underline"
                >
                  Get a key <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              </div>
              <div>
                <Label htmlFor="label">Label (optional)</Label>
                <Input
                  id="label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. Personal DeepSeek"
                />
              </div>
            </div>
            <div>
              <Label htmlFor="apiKey">API key</Label>
              <Input
                id="apiKey"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={PROVIDERS[provider].keyHint}
                required
              />
            </div>
            <div>
              <Button type="submit" size="sm" disabled={saving || apiKey.length < 8}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {saving ? 'Saving…' : 'Save key'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Existing keys */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Your keys</CardTitle>
          <CardDescription>Stored encrypted (AES-256-GCM). Only a masked hint is shown.</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : keys.length === 0 ? (
            <p className="text-sm text-muted">No keys yet. Add one above to activate the agent.</p>
          ) : (
            <ul className="divide-y divide-border">
              {keys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {PROVIDERS[k.provider as ProviderId]?.label ?? k.provider}
                      </span>
                      {k.is_active ? <Badge tone="success">Active</Badge> : <Badge>Inactive</Badge>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted">
                      <code>{k.masked}</code>
                      {k.label ? ` · ${k.label}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => toggleActive(k.id, !k.is_active)}
                      aria-label={k.is_active ? 'Deactivate key' : 'Activate key'}
                    >
                      {k.is_active ? (
                        <CheckCircle2 className="h-4 w-4 text-accent" aria-hidden="true" />
                      ) : (
                        <Circle className="h-4 w-4" aria-hidden="true" />
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => deleteKey(k.id)}
                      aria-label="Delete key"
                    >
                      <Trash2 className="h-4 w-4 text-danger" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Model selection */}
      <Card>
        <CardHeader>
          <CardTitle>Models</CardTitle>
          <CardDescription>
            {activeProvider
              ? 'Pick a cheap model for high-volume scoring and a stronger one for cover letters.'
              : 'Activate a key above to choose models.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {activeProvider && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="default_model">Scoring model (cheap)</Label>
                <Select
                  id="default_model"
                  value={profile?.default_model ?? ''}
                  onChange={(e) =>
                    saveModels({ default_provider: activeProvider, default_model: e.target.value })
                  }
                >
                  <option value="">Auto (cheapest)</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} · {m.tier}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="premium_model">Cover-letter model (strong)</Label>
                <Select
                  id="premium_model"
                  value={profile?.premium_model ?? ''}
                  onChange={(e) =>
                    saveModels({ default_provider: activeProvider, premium_model: e.target.value })
                  }
                >
                  <option value="">Auto (strongest)</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} · {m.tier}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
