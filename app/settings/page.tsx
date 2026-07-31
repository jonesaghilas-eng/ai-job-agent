'use client';

import { useEffect, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Trash2, Plus, KeyRound, ExternalLink, CheckCircle2, Circle, Cpu, Gauge, Bot, ShieldCheck, Loader2 } from 'lucide-react';
import { PROVIDERS, type ProviderId } from '@/lib/providers';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type ApiKey = { id: string; provider: string; label: string | null; masked: string; is_active: boolean };
type RuntimePolicy = {
  status?: { executionPlane?: { paused?: boolean; label?: string } };
  runtime?: {
    models?: { normal?: string; vision?: string };
    budgets?: { dailyUsd?: number; runUsd?: number; visionUsd?: number };
  };
};
type AutonomyPolicyResponse = {
  policy: {
    enabled: boolean;
    paused: boolean;
    mode: 'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS';
    maxDailySubmits: number;
    minScoreThreshold: number;
    consents: Record<'submit' | 'email_send' | 'portal_account_create' | 'cv_upload' | 'terms_accept', string>;
  };
};

const keySchema = z.object({
  provider: z.literal('openrouter'),
  label: z.string().max(60).optional(),
  apiKey: z.string().min(8, 'Nyckeln ser för kort ut.'),
});
type KeyValues = z.infer<typeof keySchema>;

export default function SettingsPage() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [runtimePolicy, setRuntimePolicy] = useState<RuntimePolicy | null>(null);
  const [autonomy, setAutonomy] = useState<AutonomyPolicyResponse['policy'] | null>(null);
  const [savingAutonomy, setSavingAutonomy] = useState(false);
  const [loading, setLoading] = useState(true);

  const { register, handleSubmit, control, watch, reset, formState: { errors, isSubmitting } } =
    useForm<KeyValues>({
      resolver: zodResolver(keySchema),
      defaultValues: { provider: 'openrouter', label: '', apiKey: '' },
    });
  const provider = watch('provider');

  const load = async () => {
    try {
      const [k, system, autonomyResponse] = await Promise.all([
        fetch('/api/keys').then((r) => r.json()),
        fetch('/api/local/system', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/v1/autonomy/policy', { cache: 'no-store' }).then((r) => r.json()),
      ]);
      if (k.success) setKeys(k.keys);
      if (system.success) setRuntimePolicy(system);
      if (autonomyResponse.success) setAutonomy(autonomyResponse.policy);
    } catch {
      toast.error('Kunde inte ladda inställningar.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const addKey = async (values: KeyValues) => {
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...values, consentVersion: 'openrouter-redacted-v1' }),
      });
      // The response isn't always JSON (an auth redirect or a 500 returns HTML) —
      // parse defensively so a non-JSON body surfaces a real message instead of
      // throwing and leaving the form looking like "nothing happened".
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        reset({ provider: values.provider, label: '', apiKey: '' });
        toast.success('Nyckel sparad i macOS Keychain.');
        await load();
        return;
      }
      if (res.status === 401) {
        toast.error('Du är utloggad — ladda om sidan, logga in och spara igen.');
        return;
      }
      toast.error(data?.error ?? `Kunde inte spara nyckeln (HTTP ${res.status}).`);
    } catch (err) {
      toast.error(err instanceof Error ? `Kunde inte spara nyckeln: ${err.message}` : 'Kunde inte spara nyckeln — nätverksfel.');
    }
  };

  // Surface validation blocks: without this, an invalid field silently prevents
  // submit (the provider field has no inline error slot) and looks like a no-op.
  const onInvalid = () => toast.error('Kontrollera formuläret — välj en leverantör och klistra in en nyckel (minst 8 tecken).');

  const toggleActive = async (id: string, is_active: boolean) => {
    await fetch('/api/keys', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, is_active, consentVersion: is_active ? 'openrouter-redacted-v1' : '' }) });
    await load();
  };

  const deleteKey = async (id: string) => {
    await fetch(`/api/keys?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast.success('Nyckel borttagen.');
    await load();
  };

  const saveAutonomy = async () => {
    if (!autonomy) return;
    setSavingAutonomy(true);
    try {
      const consented = (right: keyof AutonomyPolicyResponse['policy']['consents']) => autonomy.consents[right] === 'nexus-autonomy-v1';
      const response = await fetch('/api/v1/autonomy/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: autonomy.mode !== 'OFF',
          paused: autonomy.paused,
          mode: autonomy.mode,
          maxDailySubmits: autonomy.maxDailySubmits,
          minScoreThreshold: autonomy.minScoreThreshold,
          submitConsent: consented('submit'),
          emailSendConsent: consented('email_send'),
          portalAccountConsent: consented('portal_account_create'),
          cvUploadConsent: consented('cv_upload'),
          termsConsent: consented('terms_accept'),
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) throw new Error(data?.error ?? 'Kunde inte spara policyn');
      setAutonomy(data.policy);
      toast.success('Autopilot-policyn sparades för den här versionen.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Kunde inte spara policyn.');
    } finally {
      setSavingAutonomy(false);
    }
  };

  const setConsent = (right: keyof AutonomyPolicyResponse['policy']['consents'], enabled: boolean) => {
    setAutonomy((current) => current ? { ...current, consents: { ...current.consents, [right]: enabled ? 'nexus-autonomy-v1' : '' } } : current);
  };

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Konfiguration"
        title="Inställningar"
        description="Hantera krypterade anslutningar, fast modellpolicy och hårda budgettak."
      />

      <Card className="mb-6 border-primary/15">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bot className="size-4 text-brand" /> Autopilot-policy</CardTitle>
          <CardDescription>Ett versionsbundet beslut ersätter återkommande frågor. Hela appens säkerhetspaus är separat och kan inte kringgås här.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {runtimePolicy?.status?.executionPlane?.paused && (
            <Alert variant="warning"><AlertTitle>Autonom drift är säkerhetspausad</AlertTitle><AlertDescription>Du kan konfigurera policyn nu, men inga pass startar förrän pausen uttryckligen hävs i macOS-appen.</AlertDescription></Alert>
          )}
          {!autonomy ? <Skeleton className="h-44 w-full" /> : <>
            <div className="grid gap-2 sm:grid-cols-3">
              {([
                ['OFF', 'Av', 'Ingen hämtning eller ansökningsbearbetning.'],
                ['REVIEW_EACH', 'Granskningsläge', 'Hämtar, bedömer och förbereder utan autonoma sidoeffekter.'],
                ['AUTONOMOUS', 'Autonomt', 'Använder endast de separata rättigheter du markerar nedan.'],
              ] as const).map(([mode, label, description]) => <button key={mode} type="button" onClick={() => setAutonomy((current) => current ? { ...current, mode, enabled: mode !== 'OFF' } : current)} className={`rounded-lg border p-3 text-left transition-colors ${autonomy.mode === mode ? 'border-primary bg-primary/5' : 'hover:bg-muted/40'}`}><span className="text-sm font-medium">{label}</span><span className="mt-1 block text-xs leading-5 text-muted-foreground">{description}</span></button>)}
            </div>

            {autonomy.mode === 'AUTONOMOUS' && <div className="rounded-lg border p-4">
              <div className="mb-3 flex items-center gap-2"><ShieldCheck className="size-4 text-primary" /><p className="text-sm font-medium">Permanenta rättigheter för nexus-autonomy-v1</p></div>
              <div className="grid gap-2 sm:grid-cols-2">
                {([
                  ['cv_upload', 'Ladda upp verifierat CV'],
                  ['portal_account_create', 'Skapa konto på verifierad ATS'],
                  ['terms_accept', 'Godkänn obligatoriska portalvillkor'],
                  ['email_send', 'Skicka till verifierad e-postmottagare'],
                  ['submit', 'Gör ett deterministiskt slutklick'],
                ] as const).map(([right, label]) => <label key={right} className="flex items-start gap-3 rounded-md border px-3 py-2.5 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-[var(--brand)]" checked={autonomy.consents[right] === 'nexus-autonomy-v1'} onChange={(event) => setConsent(right, event.target.checked)} /><span>{label}</span></label>)}
              </div>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">Marknadsföring, CAPTCHA, BankID, 2FA och saknade sanningsuppgifter omfattas aldrig.</p>
            </div>}

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1.5 text-sm"><span className="font-medium">Max verifierade ansökningar per Stockholmsdygn</span><Input type="number" min={0} max={3} value={autonomy.maxDailySubmits} onChange={(event) => setAutonomy((current) => current ? { ...current, maxDailySubmits: Math.min(3, Math.max(0, Number(event.target.value))) } : current)} /></label>
              <label className="space-y-1.5 text-sm"><span className="font-medium">Minsta matchningspoäng</span><Input type="number" min={0} max={100} value={autonomy.minScoreThreshold} onChange={(event) => setAutonomy((current) => current ? { ...current, minScoreThreshold: Math.min(100, Math.max(0, Number(event.target.value))) } : current)} /></label>
            </div>
            <div className="flex justify-end"><Button onClick={saveAutonomy} disabled={savingAutonomy}>{savingAutonomy ? <Loader2 className="animate-spin" /> : <ShieldCheck />} Spara Autopilot-policy</Button></div>
          </>}
        </CardContent>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="size-4 text-brand" aria-hidden="true" /> Lägg till API-nyckel</CardTitle>
          <CardDescription>OpenRouter används i produktflödet. Övriga nycklar behålls för diagnostik och framtida explicit aktivering.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit(addKey, onInvalid)} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="provider" className="mb-1.5 block">Leverantör</Label>
                <Controller
                  control={control}
                  name="provider"
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger id="provider" className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="openrouter">{PROVIDERS.openrouter.label}</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
                <a href={PROVIDERS[provider].consoleUrl} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-xs text-brand hover:underline">
                  Hämta en nyckel <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </div>
              <div>
                <Label htmlFor="label" className="mb-1.5 block">Etikett (valfritt)</Label>
                <Input id="label" {...register('label')} placeholder="t.ex. Personlig DeepSeek" />
              </div>
            </div>
            <div>
              <Label htmlFor="apiKey" className="mb-1.5 block">API-nyckel</Label>
              <Input id="apiKey" type="password" autoComplete="off" {...register('apiKey')} placeholder={PROVIDERS[provider].keyHint} aria-invalid={Boolean(errors.apiKey)} />
              {errors.apiKey && <p className="mt-1 text-xs text-destructive">{errors.apiKey.message}</p>}
            </div>
            <div>
              <Button type="submit" disabled={isSubmitting}><Plus aria-hidden="true" /> {isSubmitting ? 'Sparar…' : 'Spara nyckel'}</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="size-4 text-brand" aria-hidden="true" /> Dina nycklar</CardTitle>
        </CardHeader>
        <CardContent>
          <Alert variant="info" className="mb-4">
            <AlertTitle>Säker lagring</AlertTitle>
            <AlertDescription>
              OpenRouter-nyckeln lagras endast i macOS Keychain. Samtycket gäller datareduceringspolicy openrouter-redacted-v1.
            </AlertDescription>
          </Alert>
          {loading ? (
            <div className="space-y-3"><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
          ) : keys.length === 0 ? (
            <p className="text-sm text-muted-foreground">Inga nycklar än. Lägg till en ovan för att aktivera agenten.</p>
          ) : (
            <ul className="divide-y divide-border">
              {keys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{PROVIDERS[k.provider as ProviderId]?.label ?? k.provider}</span>
                      {k.is_active ? <Badge>Aktiv</Badge> : <Badge variant="outline">Inaktiv</Badge>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground"><code>{k.masked}</code>{k.label ? ` · ${k.label}` : ''}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="icon" onClick={() => toggleActive(k.id, !k.is_active)} aria-label={k.is_active ? 'Inaktivera' : 'Aktivera'}>
                      {k.is_active ? <CheckCircle2 className="text-brand" aria-hidden="true" /> : <Circle aria-hidden="true" />}
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => deleteKey(k.id)} aria-label="Ta bort nyckel">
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
          <CardTitle className="flex items-center gap-2"><Cpu className="size-4 text-brand" /> Modell- och kostnadspolicy</CardTitle>
          <CardDescription>Produktionsmotorn använder en fast, budgeterad väg. Dyrare modeller väljs aldrig tyst.</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-52">Inställning</TableHead>
                <TableHead>Värde</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell className="text-muted-foreground">Normal modell</TableCell>
                <TableCell className="font-mono font-medium">{runtimePolicy?.runtime?.models?.normal ?? 'deepseek/deepseek-v4-flash'}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-muted-foreground">Vision efter browserfel</TableCell>
                <TableCell className="font-mono font-medium">{runtimePolicy?.runtime?.models?.vision ?? 'Qwen vision (explicit eskalering)'}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="flex items-center gap-1.5 text-muted-foreground"><Gauge className="size-3.5" aria-hidden="true" /> Dagstak</TableCell>
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.dailyUsd ?? 0.03).toFixed(2)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-muted-foreground">Tak per uppdrag</TableCell>
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.runUsd ?? 0.01).toFixed(2)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-muted-foreground">Tak per visionseskalering</TableCell>
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.visionUsd ?? 0.005).toFixed(3)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
