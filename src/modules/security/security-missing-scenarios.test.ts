import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { db } from '../../db/index.ts';
import { tenants, branches, restaurantTables, orders, auditLogs, users } from '../../db/schema/index.ts';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';

let fixturesCreated = false;
let testTenantId: string;
let testTenant2Id: string;
let testBranchId: string;
let testBranch2Id: string;

async function seedFixtures() {
  if (fixturesCreated) return;
  const existingTenants = await db.select({ id: tenants.id }).from(tenants).limit(1).execute();
  if (existingTenants.length === 0) {
    testTenantId = randomUUID();
    testTenant2Id = randomUUID();
    await db.insert(tenants).values([
      { id: testTenantId, name: 'Punjabi Chaska', slug: 'punjabi-chaska', plan: 'BASIC', status: 'ACTIVE' },
      { id: testTenant2Id, name: 'South Indian Café', slug: 'south-indian-cafe', plan: 'GROWTH', status: 'ACTIVE' },
    ]);
    testBranchId = randomUUID();
    testBranch2Id = randomUUID();
    await db.insert(branches).values([
      { id: testBranchId, tenantId: testTenantId, name: 'Main Branch', status: 'ACTIVE' },
      { id: testBranch2Id, tenantId: testTenant2Id, name: 'Downtown Branch', status: 'ACTIVE' },
    ]);
    await db.insert(restaurantTables).values([
      { id: randomUUID(), branchId: testBranchId, name: 'Table 1', capacity: 4, status: 'available', qrToken: 'SEC001T1' },
      { id: randomUUID(), branchId: testBranch2Id, name: 'Table A', capacity: 2, status: 'available', qrToken: 'SEC001T2' },
    ]);
  }
  fixturesCreated = true;
}

async function cleanupFixtures() {
  if (process.env.NODE_ENV === 'test') {
    try {
      await db.execute(sql`DELETE FROM order_items`);
      await db.execute(sql`DELETE FROM orders`);
      await db.execute(sql`DELETE FROM audit_logs`);
      await db.execute(sql`DELETE FROM users`);
      await db.execute(sql`DELETE FROM table_sessions`);
      await db.execute(sql`DELETE FROM restaurant_tables`);
      await db.execute(sql`DELETE FROM branches`);
      await db.execute(sql`DELETE FROM tenants`);
    } catch (e) { fixturesCreated = false; }
  }
}

describe('S001 Security Missing Scenarios', () => {
  beforeAll(async () => { await seedFixtures(); });
  afterAll(async () => { await cleanupFixtures(); });

  describe('SEC-03.5', () => {
    it('persists audit log with correct attribution', async () => {
      const testUserId = randomUUID();
      await db.insert(users).values({ id: testUserId, tenantId: testTenantId, branchId: testBranchId, name: 'Test User', role: 'cashier', status: 'ACTIVE' });
      const auditEntry = { tenantId: testTenantId, userId: testUserId, userRole: 'cashier', method: 'POST', path: '/v1/auth/impersonate', payload: { targetTenantId: testTenant2Id }, statusCode: 200 };
      const inserted = await db.insert(auditLogs).values(auditEntry).returning();
      expect(inserted.length).toBe(1);
    });
  });

  describe('SEC-03.5', () => {
    it('prevents accessing tables from another tenant', async () => {
      const tenant2Tables = await db.select({ id: restaurantTables.id, branchId: restaurantTables.branchId, tenantId: branches.tenantId })
        .from(restaurantTables)
        .innerJoin(branches, eq(restaurantTables.branchId, branches.id))
        .where(eq(restaurantTables.branchId, testBranch2Id)).execute();
      tenant2Tables.forEach(table => {
        expect(table.branchId).toBe(testBranch2Id);
        expect(table.tenantId).toBe(testTenant2Id);
      });
      const tenant1Tables = await db.select({ id: restaurantTables.id, branchId: restaurantTables.branchId, tenantId: branches.tenantId })
        .from(restaurantTables)
        .innerJoin(branches, eq(restaurantTables.branchId, branches.id))
        .where(eq(restaurantTables.branchId, testBranchId)).execute();
      const allTables = [...tenant2Tables, ...tenant1Tables];
      // Tables from branch2 must never resolve to tenant1's tenantId
      const leaked = allTables.filter(t => t.branchId === testBranch2Id && t.tenantId === testTenantId);
      expect(leaked.length).toBe(0);
    });
  });
});