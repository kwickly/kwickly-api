import { randomUUID } from 'crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  tenants,
  branches,
  restaurantTables,
  users,
  auditLogs,
  sessions,
  menuCategories,
  menuItems,
  orders,
  orderItems,
  kots,
  tableSessions,
  payments,
} from '../db/schema/index.ts';

const ALL_HOURS_OPEN = {
  mon: { open: '00:00', close: '23:59' },
  tue: { open: '00:00', close: '23:59' },
  wed: { open: '00:00', close: '23:59' },
  thu: { open: '00:00', close: '23:59' },
  fri: { open: '00:00', close: '23:59' },
  sat: { open: '00:00', close: '23:59' },
  sun: { open: '00:00', close: '23:59' },
};

/**
 * Fail-closed guard ensuring destructive test fixtures never run against
 * production, staging, or developer Neon databases.
 */
export async function assertIsolatedTestDatabase(
  queryDb: { execute: (q: any) => Promise<any> } = db
): Promise<string> {
  const res: any = await queryDb.execute(sql`SELECT current_database() AS db_name`);
  const row = Array.isArray(res) ? res[0] : res?.rows?.[0];
  const dbName: string | undefined = row?.db_name;
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run test fixtures against non-test database "${dbName ?? 'unknown'}". Expected *_test.`
    );
  }
  return dbName;
}

/**
 * Verifies committed Drizzle migrations have been applied to the test database.
 */
export async function assertMigrationsApplied(
  minCount = 9,
  queryDb: { execute: (q: any) => Promise<any> } = db
): Promise<number> {
  const res: any = await queryDb.execute(
    sql`SELECT count(*)::int AS cnt FROM drizzle.__drizzle_migrations`
  );
  const row = Array.isArray(res) ? res[0] : res?.rows?.[0];
  const count = Number(row?.cnt ?? 0);
  if (count < minCount) {
    throw new Error(`Expected >= ${minCount} applied Drizzle migrations, found ${count}`);
  }
  return count;
}

export interface MultiTenantFixtures {
  runId: string;
  tenantAId: string;
  tenantBId: string;
  slugA: string;
  slugB: string;
  branchAId: string;
  branchBId: string;
  tableAId: string;
  tableBId: string;
  qrA: string;
  qrB: string;
  platformOwnerAId: string;
  tenantOwnerAId: string;
  cashierAId: string;
  tenantOwnerBId: string;
  menuCatAId: string;
  menuCatBId: string;
  menuItemAId: string;
  menuItemBId: string;
  cleanup: () => Promise<void>;
}

/**
 * Seeds isolated, RUN_ID-scoped two-tenant fixtures and returns a deterministic
 * cleanup function that only deletes records owned by this fixture instance.
 */
export async function createIsolatedMultiTenantFixtures(
  prefix = 't01'
): Promise<MultiTenantFixtures> {
  await assertIsolatedTestDatabase();

  const runId = `${prefix}-${randomUUID().slice(0, 8)}`;
  const tenantAId = randomUUID();
  const tenantBId = randomUUID();
  const slugA = `${runId}-a`;
  const slugB = `${runId}-b`;
  const branchAId = randomUUID();
  const branchBId = randomUUID();
  const tableAId = randomUUID();
  const tableBId = randomUUID();
  const qrA = `QR_${runId}_A`;
  const qrB = `QR_${runId}_B`;
  const platformOwnerAId = randomUUID();
  const tenantOwnerAId = randomUUID();
  const cashierAId = randomUUID();
  const tenantOwnerBId = randomUUID();
  const menuCatAId = randomUUID();
  const menuCatBId = randomUUID();
  const menuItemAId = randomUUID();
  const menuItemBId = randomUUID();

  await db.insert(tenants).values([
    { id: tenantAId, name: `Tenant A ${runId}`, slug: slugA, plan: 'GROWTH', status: 'ACTIVE', maxTables: 10 },
    { id: tenantBId, name: `Tenant B ${runId}`, slug: slugB, plan: 'GROWTH', status: 'ACTIVE', maxTables: 10 },
  ]);

  await db.insert(branches).values([
    { id: branchAId, tenantId: tenantAId, name: 'Branch A', status: 'ACTIVE', openingHours: ALL_HOURS_OPEN, timezone: 'UTC' },
    { id: branchBId, tenantId: tenantBId, name: 'Branch B', status: 'ACTIVE', openingHours: ALL_HOURS_OPEN, timezone: 'UTC' },
  ]);

  await db.insert(restaurantTables).values([
    { id: tableAId, branchId: branchAId, name: 'Table A1', capacity: 4, status: 'available', qrToken: qrA },
    { id: tableBId, branchId: branchBId, name: 'Table B1', capacity: 4, status: 'available', qrToken: qrB },
  ]);

  await db.insert(users).values([
    { id: platformOwnerAId, tenantId: tenantAId, branchId: branchAId, name: 'Platform Owner A', role: 'platform_owner', status: 'ACTIVE' },
    { id: tenantOwnerAId, tenantId: tenantAId, branchId: branchAId, name: 'Owner A', role: 'tenant_owner', status: 'ACTIVE' },
    { id: cashierAId, tenantId: tenantAId, branchId: branchAId, name: 'Cashier A', role: 'cashier', status: 'ACTIVE' },
    { id: tenantOwnerBId, tenantId: tenantBId, branchId: branchBId, name: 'Owner B', role: 'tenant_owner', status: 'ACTIVE' },
  ]);

  await db.insert(menuCategories).values([
    { id: menuCatAId, tenantId: tenantAId, name: 'Cat A' },
    { id: menuCatBId, tenantId: tenantBId, name: 'Cat B' },
  ]);

  await db.insert(menuItems).values([
    { id: menuItemAId, tenantId: tenantAId, categoryId: menuCatAId, name: 'Item A', price: '250.00' },
    { id: menuItemBId, tenantId: tenantBId, categoryId: menuCatBId, name: 'Item B', price: '180.00' },
  ]);

  const cleanup = async () => {
    await assertIsolatedTestDatabase();
    const tenantIds = [tenantAId, tenantBId];
    const branchIds = [branchAId, branchBId];
    const userIds = [platformOwnerAId, tenantOwnerAId, cashierAId, tenantOwnerBId];

    await db.update(restaurantTables).set({ currentSessionId: null }).where(inArray(restaurantTables.branchId, branchIds));
    await db.delete(tableSessions).where(inArray(tableSessions.branchId, branchIds));

    const tenantOrders = await db.select({ id: orders.id }).from(orders).where(inArray(orders.tenantId, tenantIds));
    const orderIds = tenantOrders.map(o => o.id);
    if (orderIds.length > 0) {
      await db.delete(payments).where(inArray(payments.orderId, orderIds));
      await db.delete(kots).where(inArray(kots.orderId, orderIds));
      await db.delete(orderItems).where(inArray(orderItems.orderId, orderIds));
      await db.delete(orders).where(inArray(orders.id, orderIds));
    }

    await db.delete(menuItems).where(inArray(menuItems.tenantId, tenantIds));
    await db.delete(menuCategories).where(inArray(menuCategories.tenantId, tenantIds));
    await db.delete(auditLogs).where(inArray(auditLogs.tenantId, tenantIds));
    await db.delete(sessions).where(inArray(sessions.userId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
    await db.delete(restaurantTables).where(inArray(restaurantTables.branchId, branchIds));
    await db.delete(branches).where(inArray(branches.id, branchIds));
    await db.delete(tenants).where(inArray(tenants.id, tenantIds));
  };

  return {
    runId,
    tenantAId,
    tenantBId,
    slugA,
    slugB,
    branchAId,
    branchBId,
    tableAId,
    tableBId,
    qrA,
    qrB,
    platformOwnerAId,
    tenantOwnerAId,
    cashierAId,
    tenantOwnerBId,
    menuCatAId,
    menuCatBId,
    menuItemAId,
    menuItemBId,
    cleanup,
  };
}
