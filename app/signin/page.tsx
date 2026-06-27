'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Loader2, Mail, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { createClient } from '@/lib/supabase/client';

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden="true">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.99.66-2.26 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z" />
      <path fill="#FBBC05" d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84Z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84C6.71 7.3 9.14 5.38 12 5.38Z" />
    </svg>
  );
}

function SignInInner() {
  const router = useRouter();
  const params = useSearchParams();
  const next = params.get('next') || '/';
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);

  async function withGoogle() {
    setGoogleLoading(true);
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${location.origin}/auth/callback?next=${encodeURIComponent('/onboarding')}` },
    });
    if (error) {
      setGoogleLoading(false);
      toast.error('Kunde inte starta Google-inloggning.');
    }
  }

  async function withEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || password.length < 6) {
      toast.error('Ange en giltig e-post och ett lösenord (minst 6 tecken).');
      return;
    }
    setLoading(true);
    const supabase = createClient();
    try {
      if (mode === 'signup') {
        const { data, error } = await supabase.auth.signUp({ email: email.trim(), password });
        if (error) throw error;
        if (!data.session) {
          // Email confirmation is on — tell the user to confirm.
          toast.success('Konto skapat! Kolla din mejl för att bekräfta, logga sedan in.');
          setMode('signin');
          setLoading(false);
          return;
        }
        router.push('/onboarding'); // new account → straight into onboarding
        router.refresh();
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) throw error;
        router.push(next === '/signin' ? '/' : next);
        router.refresh();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Något gick fel.';
      toast.error(
        /invalid login/i.test(msg) ? 'Fel e-post eller lösenord.' :
        /already registered/i.test(msg) ? 'E-posten är redan registrerad — logga in istället.' :
        msg,
      );
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-[80vh] max-w-md flex-col items-center justify-center gap-6 px-4">
      <div className="space-y-2 text-center">
        <h1 className="font-display text-3xl">Välkommen till Nexus</h1>
        <p className="text-muted-foreground">Din AI-agent för jobbansökningar. {mode === 'signup' ? 'Skapa ett konto för att börja.' : 'Logga in för att fortsätta.'}</p>
      </div>

      <Card className="w-full">
        <CardContent className="space-y-4 py-6">
          <Button variant="outline" className="w-full" disabled={googleLoading} onClick={() => void withGoogle()}>
            {googleLoading ? <Loader2 className="size-4 animate-spin" /> : <GoogleMark />}
            Fortsätt med Google
          </Button>

          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" /> eller med e-post <span className="h-px flex-1 bg-border" />
          </div>

          <form onSubmit={withEmail} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="email">E-post</Label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input id="email" type="email" autoComplete="email" placeholder="du@exempel.se" className="pl-9"
                  value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password">Lösenord</Label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input id="password" type="password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  placeholder="Minst 6 tecken" className="pl-9"
                  value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
            </div>
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? <Loader2 className="size-4 animate-spin" /> : null}
              {mode === 'signup' ? 'Skapa konto' : 'Logga in'}
            </Button>
          </form>

          <p className="text-center text-sm text-muted-foreground">
            {mode === 'signup' ? 'Har du redan ett konto?' : 'Har du inget konto?'}{' '}
            <button
              type="button"
              className="font-medium text-foreground underline-offset-4 hover:underline"
              onClick={() => setMode(mode === 'signup' ? 'signin' : 'signup')}
            >
              {mode === 'signup' ? 'Logga in' : 'Skapa ett'}
            </button>
          </p>
        </CardContent>
      </Card>

      <p className="text-center text-xs text-muted-foreground">Vi använder ditt konto enbart för inloggning.</p>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={null}>
      <SignInInner />
    </Suspense>
  );
}
