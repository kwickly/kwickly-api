import { neonConfig, Pool } from '@neondatabase/serverless';
import { drizzle as drizzleNeonServerless } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index';

export type SupportedDbDriver = 'postgres-js' | 'neon-serverless';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

/**
 * Resolves the transaction-capable database adapter explicitly (F40).
 * Rejects neon-http because FIN-02 requires interactive transactions,
 * row-level locks (SELECT ... FOR UPDATE), and transaction-scoped advisory locks.
 */
export function resolveDatabaseDriver(
  rawUrl: string | undefined,
  explicitDriver: string | undefined = process.env.DB_DRIVER
): SupportedDbDriver {
  const normalized = explicitDriver?.trim().toLowerCase();
  if (normalized) {
    if (normalized === 'neon-http') {
      throw new Error(
        'DB_DRIVER="neon-http" is incompatible with FIN-02 interactive transactions. Use "neon-serverless" or "postgres-js".'
      );
    }
    if (normalized === 'postgres-js' || normalized === 'neon-serverless') {
      return normalized;
    }
    throw new Error(
      `Unsupported DB_DRIVER="${explicitDriver}". Expected "postgres-js" or "neon-serverless".`
    );
  }

  if (!rawUrl || rawUrl.trim().length === 0) {
    return 'postgres-js';
  }

  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL.');
  }

  if (process.env.NODE_ENV !== 'production' && LOCAL_HOSTS.has(host)) {
    return 'postgres-js';
  }

  return 'neon-serverless';
}

const dbUrl = process.env.DATABASE_URL || '';
export const activeDbDriver: SupportedDbDriver = resolveDatabaseDriver(dbUrl);

if (activeDbDriver === 'neon-serverless' && typeof WebSocket !== 'undefined') {
  neonConfig.webSocketConstructor = WebSocket;
}

export const db =
  activeDbDriver === 'postgres-js'
    ? drizzlePg(postgres(dbUrl), { schema })
    : drizzleNeonServerless(new Pool({ connectionString: dbUrl }), { schema });

// Bun native SQL — for complex analytics queries and bulk operations when pooled URL is configured
export const rawSql =
  activeDbDriver === 'neon-serverless' && process.env.DATABASE_POOLED_URL
    ? Bun.sql(process.env.DATABASE_POOLED_URL)
    : null;
