import { describe, expect, it } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { tenants, branches, menuItems } from '../db/schema/index.ts';
import {
  assertIsolatedTestDatabase,
  assertMigrationsApplied,
  createIsolatedMultiTenantFixtures,
} from './fixtures.ts';

describe('S002 [TEST-01] Reusable PostgreSQL Qualification Foundation', () => {
  it('enforces *_test database identity guard and rejects non-test databases', async () => {
    const dbName = await assertIsolatedTestDatabase();
    expect(dbName).toBe('kwickly_test');

    const fakeProdDb = {
      execute: async () => [{ db_name: 'neondb' }],
    };
    await expect(assertIsolatedTestDatabase(fakeProdDb)).rejects.toThrow(
      'Refusing to run test fixtures against non-test database "neondb"'
    );
  });

  it('verifies committed Drizzle migrations are applied (0000..0008)', async () => {
    const count = await assertMigrationsApplied(9);
    expect(count).toBeGreaterThanOrEqual(9);
  });

  it('seeds isolated multi-tenant fixtures and cleans up strictly its own rows', async () => {
    const fx = await createIsolatedMultiTenantFixtures('test01');
    try {
      const seededTenants = await db
        .select()
        .from(tenants)
        .where(inArray(tenants.id, [fx.tenantAId, fx.tenantBId]));
      expect(seededTenants.length).toBe(2);

      const seededBranches = await db
        .select()
        .from(branches)
        .where(inArray(branches.id, [fx.branchAId, fx.branchBId]));
      expect(seededBranches.length).toBe(2);

      const seededItems = await db
        .select()
        .from(menuItems)
        .where(inArray(menuItems.id, [fx.menuItemAId, fx.menuItemBId]));
      expect(seededItems.length).toBe(2);
    } finally {
      await fx.cleanup();
    }

    const remaining = await db
      .select()
      .from(tenants)
      .where(inArray(tenants.id, [fx.tenantAId, fx.tenantBId]));
    expect(remaining.length).toBe(0);
  });
});
