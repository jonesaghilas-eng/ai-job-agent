'use client';

import { useEffect, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Trash2, Plus, KeyRound, ExternalLink, CheckCircle2, Circle, Cpu, Gauge } from 'lucide-react';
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
import { MobilePairing } from '@/components/settings/mobile-pairing';

type ApiKey = { id: string; provider: string; label: string | null; masked: string; is_active: boolean };
type RuntimePolicy = {
  runtime?: {
    models?: { normal?: string; vision?: string };
    budgets?: { dailyUsd?: number; runUsd?: number; visionUsd?: number };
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
  const [loading, setLoading] = useState(true);

  const { register, handleSubmit, control, watch, reset, formState: { errors, isSubmitting } } =
    useForm<KeyValues>({
      resolver: zodResolver(keySchema),
      defaultValues: { provider: 'openrouter', label: '', apiKey: '' },
    });
  const provider = watch('provider');

  const load = async () => {
    try {
      const [k, system] = await Promise.all([
        fetch('/api/keys').then((r) => r.json()),
        fetch('/api/local/system', { cache: 'no-store' }).then((r) => r.json()),
      ]);
      if (k.success) setKeys(k.keys);
      if (system.success) setRuntimePolicy(system);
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

  return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:px-8">
      <PageHeader
        eyebrow="Konfiguration"
        title="Inställningar"
        description="Hantera krypterade anslutningar, fast modellpolicy, budgettak och privata mobilenheter."
      />

      <MobilePairing />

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
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.dailyUsd ?? 0.5).toFixed(2)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-muted-foreground">Tak per uppdrag</TableCell>
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.runUsd ?? 0.15).toFixed(2)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-muted-foreground">Tak per visionseskalering</TableCell>
                <TableCell className="font-mono font-medium">${(runtimePolicy?.runtime?.budgets?.visionUsd ?? 0.03).toFixed(2)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
