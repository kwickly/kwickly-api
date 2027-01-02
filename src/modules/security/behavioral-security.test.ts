import { describe, expect, it, beforeAll, afterAll, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import crypto from 'crypto';
import { randomUUID } from 'crypto';
import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../../db/index.ts';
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
} from '../../db/schema/index.ts';
import { requireAuth, authPlugin } from '../auth/auth.guard.ts';
import { authController } from '../auth/auth.controller.ts';
import { tablesController } from '../tables/tables.controller.ts';
import { ordersController } from '../orders/orders.controller.ts';
import { PaymentsService } from '../payments/payments.service.ts';
import { requireEnv } from '../../shared/env.ts';

const RUN_ID = randomUUID().slice(0, 8);
const SLUG_A = `behav-a-${RUN_ID}`;
const SLUG_B = `behav-b-${RUN_ID}`;
const QR_A = `QR_${RUN_ID}_A`;
const QR_B = `QR_${RUN_ID}_B`;

let tenantAId: string;
let tenantBId: string;
let branchAId: string;
let branchBId: string;
let tableAId: string;
let tableBId: string;
let platformOwnerId: string;
let superAdminId: string;
let tenantACashierId: string;
let tenantAOwnerId: string;
let menuCatAId: string;
let menuItemAId: string;

const allHoursOpen = {
  mon: { open: '00:00', close: '23:59' },
  tue: { open: '00:00', close: '23:59' },
  wed: { open: '00:00', close: '23:59' },
  thu: { open: '00:00', close: '23:59' },
  fri: { open: '00:00', close: '23:59' },
  sat: { open: '00:00', close: '23:59' },
  sun: { open: '00:00', close: '23:59' },
};

async function signJwt(payload: Record<string, any>): Promise<string> {
  // Use a minimal Elysia instance with authPlugin to sign tokens with the exact app JWT config
  let signed = '';
  const signer = new Elysia()
    .use(authPlugin)
    .get('/sign', async ({ jwt }) => {
      signed = await jwt.sign(payload);
      return { token: signed };
    });
  await signer.handle(new Request('http://localhost/sign'));
  return signed;
}

describe('S001 Behavioral Security Qualification', () => {
  beforeAll(async () => {
    tenantAId = randomUUID();
    tenantBId = randomUUID();
    branchAId = randomUUID();
    branchBId = randomUUID();
    tableAId = randomUUID();
    tableBId = randomUUID();
    platformOwnerId = randomUUID();
    superAdminId = randomUUID();
    tenantACashierId = randomUUID();
    tenantAOwnerId = randomUUID();
    menuCatAId = randomUUID();
    menuItemAId = randomUUID();

    await db.insert(tenants).values([
      { id: tenantAId, name: 'Behav Tenant A', slug: SLUG_A, plan: 'GROWTH', status: 'ACTIVE', maxTables: 10 },
      { id: tenantBId, name: 'Behav Tenant B', slug: SLUG_B, plan: 'GROWTH', status: 'ACTIVE', maxTables: 10 },
    ]);

    await db.insert(branches).values([
      { id: branchAId, tenantId: tenantAId, name: 'Branch A', status: 'ACTIVE', openingHours: allHoursOpen, timezone: 'UTC' },
      { id: branchBId, tenantId: tenantBId, name: 'Branch B', status: 'ACTIVE', openingHours: allHoursOpen, timezone: 'UTC' },
    ]);

    await db.insert(restaurantTables).values([
      { id: tableAId, branchId: branchAId, name: 'Table A1', capacity: 4, status: 'available', qrToken: QR_A },
      { id: tableBId, branchId: branchBId, name: 'Table B1', capacity: 4, status: 'available', qrToken: QR_B },
    ]);

    await db.insert(users).values([
      { id: platformOwnerId, tenantId: tenantAId, branchId: branchAId, name: 'Platform Owner', role: 'platform_owner', status: 'ACTIVE' },
      { id: superAdminId, tenantId: null, branchId: null, name: 'Super Admin', role: 'super_admin', status: 'ACTIVE' },
      { id: tenantACashierId, tenantId: tenantAId, branchId: branchAId, name: 'Cashier A', role: 'cashier', status: 'ACTIVE' },
      { id: tenantAOwnerId, tenantId: tenantAId, branchId: branchAId, name: 'Owner A', role: 'tenant_owner', status: 'ACTIVE' },
    ]);

    await db.insert(menuCategories).values({
      id: menuCatAId,
      tenantId: tenantAId,
      name: 'Starters',
    });

    await db.insert(menuItems).values({
      id: menuItemAId,
      tenantId: tenantAId,
      categoryId: menuCatAId,
      name: 'Paneer Tikka',
      price: '250.00',
    });
  });

  afterAll(async () => {
    const tenantIds = [tenantAId, tenantBId];
    await db.update(restaurantTables).set({ currentSessionId: null }).where(inArray(restaurantTables.branchId, [branchAId, branchBId]));
    await db.delete(tableSessions).where(inArray(tableSessions.branchId, [branchAId, branchBId]));
    const tenantOrders = await db.select({ id: orders.id }).from(orders).where(inArray(orders.tenantId, tenantIds));
    const orderIds = tenantOrders.map(o => o.id);
    if (orderIds.length > 0) {
      await db.delete(payments).where(inArray(payments.orderId, orderIds));
      await db.delete(kots).where(inArray(kots.orderId, orderIds));
      await db.delete(orderItems).where(inArray(orderItems.orderId, orderIds));
      await db.delete(orders).where(inArray(orders.id, orderIds));
    }
    await db.delete(menuItems).where(eq(menuItems.tenantId, tenantAId));
    await db.delete(menuCategories).where(eq(menuCategories.tenantId, tenantAId));
    await db.delete(auditLogs).where(inArray(auditLogs.tenantId, tenantIds));
    await db.delete(sessions).where(inArray(sessions.userId, [platformOwnerId, superAdminId, tenantACashierId, tenantAOwnerId]));
    await db.delete(users).where(inArray(users.id, [platformOwnerId, superAdminId, tenantACashierId, tenantAOwnerId]));
    await db.delete(restaurantTables).where(inArray(restaurantTables.branchId, [branchAId, branchBId]));
    await db.delete(branches).where(inArray(branches.id, [branchAId, branchBId]));
    await db.delete(tenants).where(inArray(tenants.id, tenantIds));
  });

  describe('SEC-01: Refresh secret and refresh-token lifecycle', () => {
    const app = new Elysia().use(authController);

    it('SEC-01.2: requires JWT_REFRESH_SECRET and throws when missing', () => {
      expect(() => requireEnv('JWT_REFRESH_SECRET')).not.toThrow();
      const orig = process.env.JWT_REFRESH_SECRET;
      delete process.env.JWT_REFRESH_SECRET;
      expect(() => requireEnv('JWT_REFRESH_SECRET')).toThrow('Missing required environment variable: JWT_REFRESH_SECRET');
      if (orig) process.env.JWT_REFRESH_SECRET = orig;
    });

    it('SEC-01.5: accepts valid refresh token, rejects expired/revoked/unknown refresh tokens', async () => {
      const validToken = `valid_${randomUUID().replace(/-/g, '')}`;
      const expiredToken = `expired_${randomUUID().replace(/-/g, '')}`;
      const revokedToken = `revoked_${randomUUID().replace(/-/g, '')}`;

      await db.insert(sessions).values([
        { userId: tenantACashierId, refreshToken: validToken, deviceInfo: 'test', expiresAt: new Date(Date.now() + 60_000), isRevoked: false },
        { userId: tenantACashierId, refreshToken: expiredToken, deviceInfo: 'test', expiresAt: new Date(Date.now() - 60_000), isRevoked: false },
        { userId: tenantACashierId, refreshToken: revokedToken, deviceInfo: 'test', expiresAt: new Date(Date.now() + 60_000), isRevoked: true },
      ]);

      const validRes = await app.handle(new Request('http://localhost/v1/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: validToken }),
      }));
      expect(validRes.status).toBe(200);
      const validBody: any = await validRes.json();
      expect(validBody.success).toBe(true);
      expect(typeof validBody.accessToken).toBe('string');

      for (const badToken of [expiredToken, revokedToken, 'nonexistent-refresh-token']) {
        const res = await app.handle(new Request('http://localhost/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: badToken }),
        }));
        expect(res.status).toBe(401);
        const body: any = await res.json();
        expect(body.success).toBe(false);
      }
    });
  });

  describe('SEC-02: Webhook signature verification & payload integrity', () => {
    const paymentsService = new PaymentsService();

    it('SEC-02.2 / SEC-02.4: accepts valid HMAC signature and rejects invalid or tampered payload without mutating DB', async () => {
      const secret = requireEnv('RAZORPAY_WEBHOOK_SECRET');
      const rzpOrderId = randomUUID();
      const rzpPaymentId = randomUUID();
      const [order] = await db.insert(orders).values({
        tenantId: tenantAId,
        branchId: branchAId,
        type: 'paid',
        mode: 'takeaway',
        status: 'pending',
        paymentStatus: 'pending',
        subtotal: '100.00',
        total: '100.00',
      }).returning();
      expect(order).toBeDefined();

      const [payment] = await db.insert(payments).values({
        orderId: order!.id,
        razorpayOrderId: rzpOrderId,
        method: 'razorpay',
        amount: '100.00',
        currency: 'INR',
        status: 'pending',
      }).returning();
      expect(payment).toBeDefined();

      const payloadObj = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: rzpPaymentId, order_id: rzpOrderId } } },
      };
      const bodyText = JSON.stringify(payloadObj);
      const validSig = crypto.createHmac('sha256', secret).update(bodyText).digest('hex');

      // 1. Modified payload with original signature must be rejected (SEC-02.4)
      const tamperedBodyText = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: randomUUID(), order_id: rzpOrderId } } },
      });
      await expect(paymentsService.handleWebhook(validSig, tamperedBodyText, JSON.parse(tamperedBodyText))).rejects.toThrow('Invalid webhook signature');

      // Verify no mutation occurred
      const [afterTamper] = await db.select().from(payments).where(eq(payments.id, payment!.id));
      expect(afterTamper!.status).toBe('pending');

      // 2. Invalid signature must be rejected (SEC-02.3)
      await expect(paymentsService.handleWebhook('deadbeef', bodyText, payloadObj)).rejects.toThrow('Invalid webhook signature');

      // 3. Valid signature succeeds and updates payment + order (SEC-02.2)
      const result = await paymentsService.handleWebhook(validSig, bodyText, payloadObj);
      expect(result.success).toBe(true);
      const [afterValid] = await db.select().from(payments).where(eq(payments.id, payment!.id));
      expect(afterValid!.status).toBe('paid');
      const [orderAfterValid] = await db.select().from(orders).where(eq(orders.id, order!.id));
      expect(orderAfterValid!.status).toBe('accepted');
    });
  });

  describe('SEC-03: Real impersonation flow, attribution & fail-closed audit', () => {
    const app = new Elysia()
      .use(requireAuth)
      .get('/probe', ({ user }) => ({ tenantId: user?.tenantId, sub: user?.sub, role: user?.role }));

    it('SEC-03.2: allows platform_owner and super_admin impersonation and persists real audit_logs', async () => {
      const ownerToken = await signJwt({ sub: platformOwnerId, role: 'platform_owner', roleId: null, tenantId: tenantAId, branchId: branchAId });
      const adminToken = await signJwt({ sub: superAdminId, role: 'super_admin', roleId: null, tenantId: null, branchId: null });

      for (const [actorId, role, token] of [
        [platformOwnerId, 'platform_owner', ownerToken],
        [superAdminId, 'super_admin', adminToken],
      ] as const) {
        const res = await app.handle(new Request('http://localhost/probe', {
          headers: { authorization: `Bearer ${token}`, 'x-impersonate-tenant-id': tenantBId },
        }));
        expect(res.status).toBe(200);
        const body: any = await res.json();
        expect(body.tenantId).toBe(tenantBId);

        const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.userId, actorId), eq(auditLogs.tenantId, tenantBId)));
        expect(logs.length).toBeGreaterThanOrEqual(1);
        expect(logs[0]!.userRole).toBe(role);
        expect(logs[0]!.path).toBe('/v1/platform/impersonate');
        expect((logs[0]!.payload as any).impersonatedTenantId).toBe(tenantBId);
      }
    });

    it('SEC-03.3: ignores impersonation header for non-privileged cashier, keeps original tenant/role context, and creates no audit row', async () => {
      const cashierToken = await signJwt({ sub: tenantACashierId, role: 'cashier', roleId: null, tenantId: tenantAId, branchId: branchAId });
      const res = await app.handle(new Request('http://localhost/probe', {
        headers: { authorization: `Bearer ${cashierToken}`, 'x-impersonate-tenant-id': tenantBId },
      }));
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.tenantId).toBe(tenantAId);
      expect(body.sub).toBe(tenantACashierId);
      expect(body.role).toBe('cashier');

      const logs = await db.select().from(auditLogs).where(eq(auditLogs.userId, tenantACashierId));
      expect(logs.length).toBe(0);
    });

    it('SEC-03.4: rejects impersonation of nonexistent target tenant', async () => {
      const ownerToken = await signJwt({ sub: platformOwnerId, role: 'platform_owner', roleId: null, tenantId: tenantAId, branchId: branchAId });
      const fakeTenantId = randomUUID();
      const res = await app.handle(new Request('http://localhost/probe', {
        headers: { authorization: `Bearer ${ownerToken}`, 'x-impersonate-tenant-id': fakeTenantId },
      }));
      expect(res.status).toBe(401);
      const logs = await db.select().from(auditLogs).where(eq(auditLogs.tenantId, fakeTenantId));
      expect(logs.length).toBe(0);
    });

    it('SEC-03.7: fails closed when mandatory impersonation audit persistence fails', async () => {
      const ownerToken = await signJwt({ sub: platformOwnerId, role: 'platform_owner', roleId: null, tenantId: tenantAId, branchId: branchAId });
      const insertSpy = spyOn(db, 'insert').mockImplementation(() => ({
        values: async () => { throw new Error('Simulated audit_logs write failure'); },
      }) as any);

      try {
        const res = await app.handle(new Request('http://localhost/probe', {
          headers: { authorization: `Bearer ${ownerToken}`, 'x-impersonate-tenant-id': tenantBId },
        }));
        expect(res.status).not.toBe(200);
      } finally {
        insertSpy.mockRestore();
      }
    });
  });

  describe('SEC-03.5 / TEN-01: Cross-tenant endpoint authorization', () => {
    const app = new Elysia().use(tablesController);

    it('denies Tenant A reads and writes against Tenant B branch while allowing same-tenant access', async () => {
      const ownerAToken = await signJwt({ sub: tenantAOwnerId, role: 'tenant_owner', roleId: null, tenantId: tenantAId, branchId: branchAId });

      // Cross-tenant read denied
      const crossRead = await app.handle(new Request(`http://localhost/v1/tables?branchId=${branchBId}`, {
        headers: { authorization: `Bearer ${ownerAToken}` },
      }));
      expect(crossRead.status).not.toBe(200);
      const crossReadText = await crossRead.text();
      expect(crossReadText).not.toContain('Table B1');
      expect(crossReadText).not.toContain(QR_B);

      // Cross-tenant write denied via TablesService tenant ownership check (bypassing RBAC via platform_owner scoped to tenantAId)
      const platformOwnerTenantAToken = await signJwt({ sub: platformOwnerId, role: 'platform_owner', roleId: null, tenantId: tenantAId, branchId: branchAId });
      const crossWrite = await app.handle(new Request('http://localhost/v1/tables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${platformOwnerTenantAToken}` },
        body: JSON.stringify({ branchId: branchBId, name: 'Injected Table' }),
      }));
      expect(crossWrite.status).not.toBe(200);
      const branchBTables = await db.select().from(restaurantTables).where(eq(restaurantTables.branchId, branchBId));
      expect(branchBTables.length).toBe(1);
      expect(branchBTables[0]!.name).toBe('Table B1');

      // Same-tenant read succeeds
      const sameRead = await app.handle(new Request(`http://localhost/v1/tables?branchId=${branchAId}`, {
        headers: { authorization: `Bearer ${ownerAToken}` },
      }));
      expect(sameRead.status).toBe(200);
      const sameTables: any = await sameRead.json();
      expect(Array.isArray(sameTables)).toBe(true);
      expect(sameTables.length).toBe(1);
      expect(sameTables[0].name).toBe('Table A1');
    });
  });

  describe('SEC-04: Public QR omission, invalid/cross-tenant QR rejection & valid QR acceptance', () => {
    const app = new Elysia().use(ordersController);

    it('SEC-04.1: omits qrToken from real DB-backed GET /v1/orders/public/:slug/tables', async () => {
      const res = await app.handle(new Request(`http://localhost/v1/orders/public/${SLUG_A}/tables`));
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.success).toBe(true);
      expect(body.tables.length).toBe(1);
      expect(body.tables[0].qrToken).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain(QR_A);
    });

    it('SEC-04.3 / SEC-04.5: rejects invalid QR and cross-tenant QR without creating orders', async () => {
      for (const badQr of ['INVALID_QR_999', QR_B]) {
        const res = await app.handle(new Request(`http://localhost/v1/orders/public/${SLUG_A}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            branchId: branchAId,
            mode: 'dine_in',
            qrToken: badQr,
            items: [{ menuItemId: menuItemAId, quantity: 1 }],
          }),
        }));
        const body: any = await res.json();
        expect(body.success).toBe(false);
      }

      const tenantAOrders = await db.select().from(orders).where(and(eq(orders.tenantId, tenantAId), eq(orders.mode, 'dine_in')));
      expect(tenantAOrders.length).toBe(0);
    });

    it('SEC-04.4: accepts valid same-tenant QR and creates dine-in order', async () => {
      const res = await app.handle(new Request(`http://localhost/v1/orders/public/${SLUG_A}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branchId: branchAId,
          mode: 'dine_in',
          qrToken: QR_A,
          items: [{ menuItemId: menuItemAId, quantity: 2 }],
        }),
      }));
      const body: any = await res.json();
      expect(body.success).toBe(true);
      expect(body.data?.order?.tenantId).toBe(tenantAId);
    });

    it('SEC-04.6: rejects unauthenticated POST /v1/orders with 401 and no side effects', async () => {
      const beforeCount = (await db.select().from(orders).where(eq(orders.tenantId, tenantAId))).length;
      const res = await app.handle(new Request('http://localhost/v1/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branchId: branchAId,
          type: 'paid',
          items: [{ menuItemId: menuItemAId, quantity: 1 }],
        }),
      }));
      expect(res.status).toBe(401);
      const afterCount = (await db.select().from(orders).where(eq(orders.tenantId, tenantAId))).length;
      expect(afterCount).toBe(beforeCount);
    });
  });

  describe('Trigger.dev startup compatibility', () => {
    it('fails closed on missing TRIGGER_SECRET_KEY, loads v3 task modules when configured, and leaves legacy trigger.ts isolated', async () => {
      const orig = process.env.TRIGGER_SECRET_KEY;
      delete process.env.TRIGGER_SECRET_KEY;
      expect(() => requireEnv('TRIGGER_SECRET_KEY')).toThrow('Missing required environment variable: TRIGGER_SECRET_KEY');

      process.env.TRIGGER_SECRET_KEY = 'tr_dev_test_key';
      const pushJob = await import('../../jobs/send-push.job.ts');
      expect(pushJob.sendPushNotification).toBeDefined();

      // Legacy v2 src/jobs/trigger.ts uses triggerClient which is absent in @trigger.dev/sdk v4.4.6,
      // and is not imported by src/index.ts (so disabled state / missing TRIGGER_SECRET_KEY does not crash API startup).
      const fs = await import('fs');
      const path = await import('path');
      const indexSrc = fs.readFileSync(path.resolve(import.meta.dir, '../../index.ts'), 'utf-8');
      expect(indexSrc).not.toContain('jobs/trigger');
      await expect(import(`../../jobs/trigger.ts?t=${Date.now()}`)).rejects.toThrow();

      if (orig) process.env.TRIGGER_SECRET_KEY = orig;
      else delete process.env.TRIGGER_SECRET_KEY;
    });
  });
});
