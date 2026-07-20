import { PrismaClient } from '@prisma/client'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import os from 'node:os'
import { tenantStore, type TenantStore } from './tenant'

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
  'CandidateProfileSnapshot',
  'JobAssessment',
  'ShortlistEntry',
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

// Key used to ferry the tenant context through the Prisma query `args` object.
// This is a fallback for environments (such as a bundled Next.js server) where
// `AsyncLocalStorage` propagation into Prisma `$allOperations` is lost.
// It is stripped before the query reaches the engine.
const TENANT_CONTEXT_ARG = '__nexusTenantContext' as const

function stripTenantContext(args: Record<string, unknown>): Record<string, unknown> {
  if (!(TENANT_CONTEXT_ARG in args)) return args
  const { [TENANT_CONTEXT_ARG]: _unused, ...rest } = args
  void _unused;
  return rest
}

function getTenantFromArgs(args: Record<string, unknown> | undefined): TenantStore | undefined {
  if (!args) return undefined
  return args[TENANT_CONTEXT_ARG] as TenantStore | undefined
}

const wrappedClientCache = new WeakMap<PrismaClient, PrismaClient>()
const wrappedModelCache = new WeakMap<object, object>()

function isModelObject(value: unknown): value is Record<string, unknown> & { findMany: unknown } {
  return value !== null && typeof value === 'object' && typeof (value as Record<string, unknown>).findMany === 'function'
}

/**
 * Wrap a Prisma model object so every method call captures the current
 * `tenantStore()` value and attaches it to the query `args`.
 *
 * Prisma query extensions may lose `AsyncLocalStorage` context in bundled
 * runtimes (Turbopack/Vercel Edge/Cloudflare), so we pass the tenant context
 * explicitly through `args` and use it as a fallback in `$allOperations`.
 */
function wrapModel<T extends Record<string, unknown>>(model: T): T {
  const cached = wrappedModelCache.get(model) as T | undefined
  if (cached) return cached

  const wrapped = new Proxy(model, {
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop as unknown as keyof T]
      const value = target[prop]
      if (typeof value !== 'function') return value

      return function (...fnArgs: unknown[]) {
        const store = tenantStore()
        const valueFn = value as (...args: unknown[]) => unknown

        if (fnArgs.length === 0 || fnArgs[0] == null) {
          if (store) {
            fnArgs[0] = { [TENANT_CONTEXT_ARG]: store }
          }
        } else if (typeof fnArgs[0] === 'object') {
          const firstArg = fnArgs[0] as Record<string, unknown>
          if (Object.isExtensible(firstArg)) {
            if (store) {
              firstArg[TENANT_CONTEXT_ARG] = store
            } else {
              delete firstArg[TENANT_CONTEXT_ARG]
            }
          } else {
            const { [TENANT_CONTEXT_ARG]: _unused, ...rest } = firstArg
            void _unused;
            fnArgs[0] = store ? { ...rest, [TENANT_CONTEXT_ARG]: store } : rest
          }
        }

        return valueFn.apply(target, fnArgs)
      }
    },
  }) as T

  wrappedModelCache.set(model, wrapped)
  return wrapped
}

/**
 * Wrap a Prisma client (or transaction client) so:
 * - model objects are wrapped to inject tenant context into args
 * - `$transaction` callbacks receive a wrapped `tx`
 */
function wrapClient<T extends PrismaClient>(client: T): T {
  const cached = wrappedClientCache.get(client) as T | undefined
  if (cached) return cached

  const wrapped = new Proxy(client, {
    get(target, prop) {
      if (typeof prop === 'symbol') return (target as unknown as Record<symbol, unknown>)[prop]
      const value = (target as unknown as Record<string, unknown>)[prop]

      if (prop === '$transaction' && typeof value === 'function') {
        return function (...txArgs: unknown[]) {
          const firstArg = txArgs[0]
          const txFn = value as (...args: unknown[]) => unknown

          if (typeof firstArg === 'function') {
            const wrappedCallback = async (tx: unknown) => {
              const wrappedTx = wrapClient(tx as PrismaClient)
              return await (firstArg as (tx: PrismaClient) => Promise<unknown>)(wrappedTx)
            }
            return txFn.apply(target, [wrappedCallback, ...txArgs.slice(1)])
          }

          return txFn.apply(target, txArgs)
        }
      }

      if (isModelObject(value)) {
        return wrapModel(value)
      }

      if (typeof value === 'function') {
        // $queryRaw / $queryRawUnsafe are tagged-template methods that carry their
        // own `this` (the Prisma client) and must not be rebound, otherwise the
        // template-to-SQL conversion is skipped and the driver adapter receives
        // the raw TemplateStringsArray.
        if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
          // These must be invoked as methods on the real Prisma client Proxy so
          // `this` is the client (not another wrapper) and tag templates are
          // correctly converted to SQL before reaching the driver adapter.
          return function (this: unknown, ...fnArgs: unknown[]) {
            return (target as unknown as Record<string, (...args: unknown[]) => unknown>)[prop](...fnArgs)
          }
        }
        return (value as (...args: unknown[]) => unknown).bind(target)
      }

      return value
    },
  }) as T

  wrappedClientCache.set(client, wrapped)
  return wrapped
}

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
        if (!model || !TENANT_MODELS.has(model)) {
          const a = args ? stripTenantContext(args as Record<string, unknown>) : args
          return query(a)
        }

        const argRecord = (args ?? {}) as Record<string, unknown>
        // Prefer live AsyncLocalStorage context; fall back to the context that
        // was captured at the call site and embedded in query args. This works
        // around runtimes where `AsyncLocalStorage` propagation into Prisma
        // query extensions is lost due to module chunking or edge runtimes.
        const store = tenantStore() ?? getTenantFromArgs(argRecord)

        if (store && store.userId === null) {
          const a = stripTenantContext(argRecord)
          return query(a) // operator: unscoped
        }

        const userId = store?.userId
        if (!userId) {
          throw new Error(`Tenant isolation: ${model}.${operation} ran without a user context`)
        }

        const a = stripTenantContext(argRecord)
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
  return wrapClient(globalForPrisma.prisma)
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    return (getPrismaClient() as unknown as Record<string, unknown>)[prop as string]
  },
})
