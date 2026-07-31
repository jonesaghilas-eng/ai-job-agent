'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, CheckCircle2, Loader2, Plus, ShieldCheck, UserRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { NexusMark } from '@/components/app/nexus-mark';
import { openAuthUrlInBrowser } from '@/lib/open-auth-url';

type Profile = {
  id: string;
  name: string;
  email: string | null;
  picture: string | null;
  googleVerified: boolean;
  available: boolean;
};

export default function SignInPage() {
  const router = useRouter();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/v1/auth/profiles', { cache: 'no-store' });
      if (!response.ok) throw new Error('Nexus kunde inte läsa lokala profiler.');
      const data = await response.json() as { profiles?: Profile[] };
      setProfiles(data.profiles ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Profiler kunde inte läsas.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void loadProfiles(), 0);
    return () => window.clearTimeout(initial);
  }, [loadProfiles]);

  async function signInWithGoogle(profile?: Profile) {
    setWorking(profile?.id ?? 'google');
    setError(null);
    try {
      const response = await fetch('/api/v1/auth/google/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(profile ? {
          purpose: profile.googleVerified ? 'REAUTH' : 'LINK_IDENTITY',
          profileId: profile.id,
        } : { purpose: 'IDENTITY' }),
      });
      const data = await response.json() as { authUrl?: string; state?: string; error?: string };
      if (!response.ok || !data.authUrl || !data.state) throw new Error(data.error ?? 'Google kunde inte öppnas.');
      await openAuthUrlInBrowser(data.authUrl);
      // Fixed bounded polling avoids a render-time clock read and keeps the
      // OAuth popup flow finite even if Google never calls back.
      for (let attempt = 0; attempt < 500; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const status = await fetch(`/api/v1/auth/google/status?state=${encodeURIComponent(data.state)}`, { cache: 'no-store' });
        if (status.status === 202) continue;
        if (!status.ok) throw new Error('Google-inloggningen slutfördes inte.');
        router.replace('/');
        router.refresh();
        return;
      }
      throw new Error('Google-inloggningen tog för lång tid. Försök igen.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Google-inloggningen misslyckades.');
      setWorking(null);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl items-center px-6 py-12">
      <div className="grid w-full gap-10 lg:grid-cols-[0.9fr_1.1fr] lg:items-center">
        <section className="space-y-6">
          <NexusMark />
          <div className="space-y-3">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-700">Lokal beta · separata profiler</p>
            <h1 className="max-w-xl font-display text-4xl leading-tight tracking-tight sm:text-5xl">Välj vem Nexus arbetar för</h1>
            <p className="max-w-lg text-base leading-relaxed text-muted-foreground">Varje profil har egna fakta, CV:n, Gmail, Telegram, budgetar, browserprofil och revisionshistorik. Information delas aldrig mellan profiler.</p>
          </div>
          <div className="grid gap-3 text-sm text-muted-foreground sm:grid-cols-2 lg:grid-cols-1">
            <div className="flex items-start gap-3"><ShieldCheck className="mt-0.5 size-5 text-emerald-700" /><span>Google-subjektet är den permanenta identiteten, inte en föränderlig e-postadress.</span></div>
            <div className="flex items-start gap-3"><CheckCircle2 className="mt-0.5 size-5 text-emerald-700" /><span>Gmail och OpenRouter lagras per profil i macOS Keychain.</span></div>
          </div>
        </section>

        <Card className="border-border/80 bg-card/95 shadow-xl shadow-black/5">
          <CardContent className="space-y-5 p-6 sm:p-8">
            <div>
              <h2 className="text-lg font-semibold">Profiler på den här Macen</h2>
              <p className="mt-1 text-sm text-muted-foreground">Välj uttryckligen en profil eller verifiera en ny med Google.</p>
            </div>
            <div className="space-y-2" aria-busy={loading}>
              {loading ? (
                <div className="grid min-h-28 place-items-center rounded-xl border border-dashed"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
              ) : profiles.length ? profiles.map((profile) => (
                <button
                  key={profile.id}
                  type="button"
                  disabled={!profile.available || working !== null}
                  onClick={() => void signInWithGoogle(profile)}
                  className="group flex w-full items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 text-left transition hover:border-foreground/20 hover:bg-accent/40 disabled:opacity-50"
                >
                  <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full bg-accent font-semibold"><UserRound className="size-5" /></span>
                  <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{profile.name}</span><span className="block truncate text-xs text-muted-foreground">{profile.email ?? 'Lokal profil'} · {profile.googleVerified ? 'Google-verifierad' : 'Behöver Google-verifiering'}</span></span>
                  {working === profile.id || (profile.googleVerified && working === 'google') ? <Loader2 className="size-4 animate-spin" /> : <ArrowRight className="size-4 text-muted-foreground transition group-hover:translate-x-0.5" />}
                </button>
              )) : (
                <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">Ingen profil är skapad ännu.</div>
              )}
            </div>
            {error && <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
            <Button className="w-full" size="lg" onClick={() => void signInWithGoogle()} disabled={working !== null}>
              {working === 'google' ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              Lägg till Google-profil
            </Button>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
