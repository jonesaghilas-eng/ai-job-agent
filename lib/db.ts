import { PrismaClient } from '@prisma/client'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import os from 'node:os'
import { tenantStore } from './tenant'

// Models that carry a `user_id` and must be isolated per tenant.
const TENANT_MODELS = new Set([
  'Job',
  'AgentRun',
  'Application',
  'AiLog',
  'JobEvent',
  'Waitpoint',
  'SubmissionIntent',
  'ApplyRun',
  'ApplyTask',
  'ExternalAgentRun',
  'ProfileNode',
  'RunCost',
  'DeadLetter',
  'SourceRun',
  'SourceCursorState',
  'SourceCircuitState',
  'DeliveryOutbox',
  'SubmissionEvidence',
  'SideEffectGrant',
  'SubmitQuotaReservation',
  'AutopilotRun',
  'EvaluationTask',
  'CandidateFact',
  'CandidateAnswer',
  'ServiceHeartbeat',
  'BudgetReservation',
  'BrowserLease',
  'PortalCredential',
  'TelegramUpdate',
  'DevicePairing',
])

// Operations whose `where` we scope by user_id. (findUnique is safe on its own
// globally-unique key; upsert's where is a unique selector the caller supplies.)
const WHERE_SCOPED = new Set([
  'findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy',
  'updateMany', 'deleteMany', 'update', 'delete', 'findUnique', 'findUniqueOrThrow',
])
const DATA_SCOPED = new Set(['create', 'createMany', 'upsert'])

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined }

function createPrismaClient() {
  const connectionString = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`
  const adapter = new PrismaBetterSqlite3(
    { url: connectionString },
    { timestampFormat: 'iso8601' },
  )

  const base = new PrismaClient({
    adapter,
    transactionOptions: {
      maxWait: Number(process.env.PRISMA_TX_MAX_WAIT_MS ?? '10000'),
      timeout: Number(process.env.PRISMA_TX_TIMEOUT_MS ?? '20000'),
    },
  })

  // Tenant isolation: every tenant-model query is auto-scoped to the current
  // user. No context (and not an explicit operator) → throw, so a missing scope
  // can never silently leak another user's data.
  return base.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        if (!model || !TENANT_MODELS.has(model)) return query(args)

        const store = tenantStore()
        if (store && store.userId === null) return query(args) // operator: unscoped
        const userId = store?.userId
        if (!userId) {
          throw new Error(`Tenant isolation: ${model}.${operation} ran without a user context`)
        }

        const a = (args ?? {}) as Record<string, unknown>
        if (WHERE_SCOPED.has(operation)) {
          a.where = { ...(a.where as object | undefined), user_id: userId }
        } else if (DATA_SCOPED.has(operation)) {
          if (operation === 'createMany') {
            const data = a.data as Record<string, unknown> | Record<string, unknown>[]
            a.data = Array.isArray(data)
              ? data.map((d) => ({ ...d, user_id: userId }))
              : { ...data, user_id: userId }
          } else if (operation === 'upsert') {
            a.create = { ...(a.create as object | undefined), user_id: userId }
            // upsert.where is a unique selector supplied by the caller (must
            // already include user_id via a compound unique).
          } else {
            a.data = { ...(a.data as object | undefined), user_id: userId }
          }
        }
        return query(a)
      },
    },
  }) as unknown as PrismaClient
}

function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient()
  }
  return globalForPrisma.prisma
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string, unknown>)[prop as string]
  },
})
