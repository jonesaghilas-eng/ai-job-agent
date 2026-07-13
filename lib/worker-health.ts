import { checkWorkerAuth } from './worker-auth';
import { setOperator } from './tenant';

export interface WorkerHealthPrisma {
  applyTask: {
    count: (args?: {
      where?: {
        status?:
          | string
          | {
              in: string[];
            };
      };
    }) => Promise<number>;
  };
  workerState: {
    findUnique: (args: {
      where: { key: string };
    }) => Promise<{ key: string; value: string } | null>;
    upsert: (args: {
      where: { key: string };
      update: { value: string };
      create: { key: string; value: string };
    }) => Promise<unknown>;
  };
}

function parseNumberState(value: string | null): number | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

export async function getWorkerHealth(
  req: Request,
  prisma: WorkerHealthPrisma,
): Promise<Response> {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  try {
    const [queueDepth, inFlightRow] = await Promise.all([
      prisma.applyTask.count({ where: { status: 'QUEUED' } }),
      prisma.workerState.findUnique({ where: { key: 'worker:inFlight' } }),
    ]);
    const inFlight = parseNumberState(inFlightRow?.value ?? null) ?? 0;
    return Response.json({ ok: true, db: 'connected', queueDepth, inFlight });
  } catch (e) {
    console.error(
      'worker health GET failed:',
      e instanceof Error ? e.message : e,
    );
    return Response.json(
      { ok: false, db: 'unreachable', reason: 'failed to read task state' },
      { status: 503 },
    );
  }
}

export async function getWorkerMetrics(
  req: Request,
  prisma: WorkerHealthPrisma,
): Promise<Response> {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  try {
    const [
      queueDepth,
      inFlight,
      submitted,
      blockedHuman,
      failed,
      skyvernCooldownUntil,
      stagehandCooldownUntil,
      browserbaseCooldownUntil,
    ] = await Promise.all([
      prisma.applyTask.count({ where: { status: 'QUEUED' } }),
      prisma.applyTask.count({
        where: {
          status: {
            in: ['BROWSER_RUNNING', 'RETRY_SCHEDULED', 'PREPARING'],
          },
        },
      }),
      prisma.applyTask.count({ where: { status: 'SUBMIT_UNVERIFIED' } }),
      prisma.applyTask.count({ where: { status: 'BLOCKED_HUMAN' } }),
      prisma.applyTask.count({ where: { status: 'FAILED' } }),
      prisma.workerState.findUnique({ where: { key: 'skyvern:cooldown' } }),
      prisma.workerState.findUnique({ where: { key: 'stagehand:cooldown' } }),
      prisma.workerState.findUnique({ where: { key: 'browserbase:cooldown' } }),
    ]);

    return Response.json({
      success: true,
      queueDepth,
      inFlight,
      submitted,
      blockedHuman,
      failed,
      skyvernCooldownUntil: parseNumberState(skyvernCooldownUntil?.value ?? null),
      stagehandCooldownUntil: parseNumberState(
        stagehandCooldownUntil?.value ?? null,
      ),
      browserbaseCooldownUntil: parseNumberState(
        browserbaseCooldownUntil?.value ?? null,
      ),
    });
  } catch (e) {
    console.error(
      'worker metrics GET failed:',
      e instanceof Error ? e.message : e,
    );
    return Response.json(
      { success: false, error: 'Failed to read metrics' },
      { status: 500 },
    );
  }
}

export async function postWorkerMetrics(
  req: Request,
  prisma: WorkerHealthPrisma,
): Promise<Response> {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { inFlight?: number; workerId?: string } = {};
  try {
    body = await req.json();
  } catch {
    return Response.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 },
    );
  }

  const inFlight = body.inFlight ?? 0;
  try {
    await prisma.workerState.upsert({
      where: { key: 'worker:inFlight' },
      update: { value: JSON.stringify(inFlight) },
      create: { key: 'worker:inFlight', value: JSON.stringify(inFlight) },
    });

    if (body.workerId) {
      await prisma.workerState.upsert({
        where: { key: 'worker:workerId' },
        update: { value: JSON.stringify(body.workerId) },
        create: { key: 'worker:workerId', value: JSON.stringify(body.workerId) },
      });
    }

    return Response.json({ success: true });
  } catch (e) {
    console.error(
      'worker metrics POST failed:',
      e instanceof Error ? e.message : e,
    );
    return Response.json(
      { success: false, error: 'Failed to save worker metrics' },
      { status: 500 },
    );
  }
}
