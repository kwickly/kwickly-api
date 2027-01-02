import { describe, expect, it } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { db, resolveDatabaseDriver } from '../db/index.ts';
import { tenants, branches, menuItems } from '../db/schema/index.ts';
import {
  validateTestConnectionUrl,
  assertIsolatedTestDatabase,
  assertMigrationsApplied,
  createIsolatedMultiTenantFixtures,
} from './fixtures.ts';

describe('S002 [TEST-01] Reusable PostgreSQL Qualification Foundation', () => {
  it('F33: enforces approved local/CI host and *_test DB identity guard', async () => {
    const expected = validateTestConnectionUrl(process.env.DATABASE_URL);
    const dbName = await assertIsolatedTestDatabase();
    expect(dbName).toBe(expected.database);
    expect(dbName.endsWith('_test')).toBe(true);

    // Reject missing DATABASE_URL
    expect(() => validateTestConnectionUrl(undefined)).toThrow('DATABASE_URL is required');

    // Reject remote/Neon hosts even if DB name ends in _test
    expect(() =>
      validateTestConnectionUrl('postgres://user:pass@ep-cool-pooler.aws.neon.tech:5432/kwickly_test')
    ).toThrow('unapproved host');

    // Reject non-_test DB on localhost
    expect(() =>
      validateTestConnectionUrl('postgres://cvs@localhost:5432/kwickly_prod')
    ).toThrow('non-test database');

    const fakeProdDb = {
      execute: async () => [{ db_name: 'neondb' }],
    };
    await expect(
      assertIsolatedTestDatabase(fakeProdDb, 'postgres://cvs@localhost:5432/kwickly_test')
    ).rejects.toThrow('Refusing to run test fixtures against non-test database "neondb"');
  });

  it('F34: derives expected migrations from _journal.json and verifies schema invariants', async () => {
    const info = await assertMigrationsApplied();
    expect(info.expectedCount).toBeGreaterThanOrEqual(9);
    expect(info.appliedCount).toBeGreaterThanOrEqual(info.expectedCount);
    expect(info.latestTag.length).toBeGreaterThan(0);
  });

  it('F35: supports concurrent fixture instances, idempotent cleanup, and leaves sibling fixtures intact', async () => {
    const [fx1, fx2] = await Promise.all([
      createIsolatedMultiTenantFixtures('conc1'),
      createIsolatedMultiTenantFixtures('conc2'),
    ]);

    try {
      const bothTenants = await db
        .select()
        .from(tenants)
        .where(inArray(tenants.id, [fx1.tenantAId, fx1.tenantBId, fx2.tenantAId, fx2.tenantBId]));
      expect(bothTenants.length).toBe(4);

      const bothBranches = await db
        .select()
        .from(branches)
        .where(inArray(branches.id, [fx1.branchAId, fx1.branchBId, fx2.branchAId, fx2.branchBId]));
      expect(bothBranches.length).toBe(4);

      const bothItems = await db
        .select()
        .from(menuItems)
        .where(inArray(menuItems.id, [fx1.menuItemAId, fx1.menuItemBId, fx2.menuItemAId, fx2.menuItemBId]));
      expect(bothItems.length).toBe(4);

      // Cleanup fx1 only — fx2 must remain completely intact
      await fx1.cleanup();
      // Idempotent repeated cleanup
      await fx1.cleanup();

      const fx1Remaining = await db
        .select()
        .from(tenants)
        .where(inArray(tenants.id, [fx1.tenantAId, fx1.tenantBId]));
      expect(fx1Remaining.length).toBe(0);

      const fx2Remaining = await db
        .select()
        .from(tenants)
        .where(inArray(tenants.id, [fx2.tenantAId, fx2.tenantBId]));
      expect(fx2Remaining.length).toBe(2);
    } finally {
      await fx1.cleanup();
      await fx2.cleanup();
    }

    const allRemaining = await db
      .select()
      .from(tenants)
      .where(inArray(tenants.id, [fx1.tenantAId, fx1.tenantBId, fx2.tenantAId, fx2.tenantBId]));
    expect(allRemaining.length).toBe(0);
  });

  it('F37: recovers cleanly from partial initialization failure without leaving orphaned rows', async () => {
    const beforeTenants = await db.select({ id: tenants.id }).from(tenants);
    const beforeCount = beforeTenants.length;

    await expect(
      createIsolatedMultiTenantFixtures('partialfail', { simulateFailureAfterBranchInsert: true })
    ).rejects.toThrow('Simulated partial-initialization failure');

    const afterTenants = await db.select({ id: tenants.id }).from(tenants);
    expect(afterTenants.length).toBe(beforeCount);
  });

  it('F40: selects transaction-capable drivers explicitly and rejects neon-http', () => {
    expect(resolveDatabaseDriver('postgres://cvs@localhost:5432/kwickly_test')).toBe('postgres-js');
    expect(resolveDatabaseDriver('postgres://user:pass@ep-cool.aws.neon.tech:5432/kwickly')).toBe('neon-serverless');
    expect(resolveDatabaseDriver('postgres://user:pass@ep-cool.aws.neon.tech:5432/kwickly', 'postgres-js')).toBe('postgres-js');
    expect(() =>
      resolveDatabaseDriver('postgres://user:pass@ep-cool.aws.neon.tech:5432/kwickly', 'neon-http')
    ).toThrow('incompatible with FIN-02 interactive transactions');
    expect(() =>
      resolveDatabaseDriver('postgres://cvs@localhost:5432/kwickly_test', 'unknown-driver')
    ).toThrow('Unsupported DB_DRIVER');
    expect(() => resolveDatabaseDriver('not-a-valid-url')).toThrow('not a valid PostgreSQL connection URL');
  });
});
