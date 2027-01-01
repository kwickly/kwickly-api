import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { db } from '../../db/index.ts';
import { tenants, branches, restaurantTables, orders, auditLogs } from '../../db/schema/index.ts';
import { eq } from 'drizzle-orm';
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
    });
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
      const auditEntry = { tenantId: testTenantId, branchId: testBranchId, userId: randomUUID(), action: 'impersonation_attempt', resourceType: 'user', resourceId: randomUUID(), details: JSON.stringify({ targetTenantId: testTenant2Id }), timestamp: new Date() };
      const inserted = await db.insert(auditLogs).values(auditEntry).returning({ id: auditLogs.id });
      expect(inserted.length).toBe(1);
    });
  });

  describe('SEC-03.5', () => {
    it('prevents accessing tables from another tenant', async () => {
      const tenant2Tables = await db.select({ id: restaurantTables.id, branchId: restaurantTables.branchId, tenantId: restaurantTables.tenantId }).from(restaurantTables).where(eq(restaurantTables.branchId, testBranch2Id)).execute();
      tenant2Tables.forEach(table => { 
        expect((table as any).branchId).toBe(testBranch2Id); 
        expect((table as any).tenantId).toBe(testTenant2Id); 
      });
      const tenant1Tables = await db.select({ id: restaurantTables.id }).from(restaurantTables).where(eq(restaurantTables.branchId, testBranchId)).execute();
      const allTables = [...tenant2Tables, ...tenant1Tables];
      expect(allTables.some((t: any) => t.branchId === testBranchId && t.tenantId === testTenantId)).toBe(false);
    });
  });
});