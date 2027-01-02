import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index';

const dbUrl = process.env.DATABASE_URL || '';
const isLocal =
  process.env.NODE_ENV !== 'production' &&
  (dbUrl.includes('localhost') ||
    dbUrl.includes('127.0.0.1') ||
    dbUrl.includes('::1') ||
    dbUrl.includes('@postgres:'));

// If using local/CI Postgres, we use standard postgres-js driver (supports interactive transactions & FOR UPDATE)
// If using Neon Serverless, we use the neon-http driver (no interactive transactions; documented FIN-02 prod limitation)
export const db = isLocal
  ? drizzlePg(postgres(dbUrl), { schema })
  : drizzle(neon(dbUrl), { schema });

// Bun native SQL — for complex analytics queries and bulk operations
// Uses the pooled connection string to avoid exhausting NeonDB free-tier connections
export const rawSql = isLocal ? null : Bun.sql(process.env.DATABASE_POOLED_URL!);
