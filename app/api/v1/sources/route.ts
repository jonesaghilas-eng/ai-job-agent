import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { listSourceCapabilities } from '@/lib/sources';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const updateSchema = z.object({ source: z.string().min(1).max(80), enabled: z.boolean() });

export async function GET() {
  return withUser(async (user) => {
    const [configs, circuits, runs] = await Promise.all([
      prisma.jobSourceConfig.findMany({ where: { user_id: user.id }, orderBy: { updated_at: 'desc' } }),
      prisma.sourceCircuitState.findMany({ where: { user_id: user.id } }),
      prisma.sourceRun.findMany({ where: { user_id: user.id }, orderBy: { started_at: 'desc' }, take: 100 }),
    ]);
    const latestConfig = new Map<string, (typeof configs)[number]>();
    for (const row of configs) if (!latestConfig.has(row.source)) latestConfig.set(row.source, row);
    const latestRun = new Map<string, (typeof runs)[number]>();
    for (const row of runs) if (!latestRun.has(row.source)) latestRun.set(row.source, row);
    const circuit = new Map(circuits.map((row) => [row.source, row]));
    return NextResponse.json({
      success: true,
      sources: listSourceCapabilities().map((source) => {
        const config = latestConfig.get(source.id);
        const breaker = circuit.get(source.id);
        const run = latestRun.get(source.id);
        return {
          ...source,
          enabled: source.runtimeConfigured && config?.enabled !== false,
          health: run?.health ?? (source.runtimeConfigured ? 'UNKNOWN' : 'NOT_CONFIGURED'),
          lastFetched: run?.finished_at ?? null,
          lastFetchedCount: run?.fetched ?? 0,
          errorCode: run?.error_code ?? breaker?.last_error_code ?? null,
          circuit: breaker?.state ?? 'CLOSED',
          retryAt: breaker?.retry_at ?? null,
        };
      }),
    }, { headers: { 'Cache-Control': 'no-store' } });
  });
}

export async function PATCH(req: Request) {
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltig källinställning' }, { status: 400 });
  return withUser(async (user) => {
    const capability = listSourceCapabilities().find((source) => source.id === parsed.data.source);
    if (!capability) return NextResponse.json({ success: false, error: 'Okänd jobbkälla' }, { status: 404 });
    if (parsed.data.enabled && !capability.runtimeConfigured) {
      return NextResponse.json({ success: false, error: 'Källan saknar lokal konfiguration' }, { status: 409 });
    }
    const configHash = `builtin:v1:${capability.id}`;
    const config = await prisma.jobSourceConfig.upsert({
      where: { user_id_source_config_hash: { user_id: user.id, source: capability.id, config_hash: configHash } },
      create: {
        user_id: user.id,
        source: capability.id,
        display_name: capability.displayName,
        enabled: parsed.data.enabled,
        config_hash: configHash,
      },
      update: { enabled: parsed.data.enabled },
    });
    return NextResponse.json({ success: true, config });
  });
}
