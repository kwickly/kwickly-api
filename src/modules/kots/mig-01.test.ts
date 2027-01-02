import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { kots } from '../../db/schema/index.ts';
import { createIsolatedMultiTenantFixtures } from '../../test/fixtures.ts';
import { OrdersService } from '../orders/orders.service.ts';
import { KOTsService } from './kots.service.ts';

describe('S002 [MIG-01] KOT Tenant Integrity & Cross-Tenant Enforcement', () => {
  it('enforces kots.tenant_id FK/NOT NULL at DB level and blocks cross-tenant KOT mutations', async () => {
    const fx = await createIsolatedMultiTenantFixtures('mig01');
    const ordersService = new OrdersService();
    const kotsService = new KOTsService();

    try {
      // 1. Place order for Tenant A -> KOT is created with Tenant A's tenantId
      const placed = await ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      });

      const kot = placed.kot!;
      expect(kot.tenantId).toBe(fx.tenantAId);

      // 2. DB-level FK rejection for nonexistent tenantId
      await expect(
        db.insert(kots).values({
          tenantId: randomUUID(),
          orderId: placed.order!.id,
          branchId: fx.branchAId,
          kotRound: 99,
          status: 'pending',
        }).execute()
      ).rejects.toThrow();

      // 3. Cross-tenant KOT mutation rejected by KOTsService
      await expect(
        kotsService.updateKOTStatus(fx.tenantBId, kot.id, 'preparing')
      ).rejects.toThrow('KOT not found');

      const [unchanged] = await db.select().from(kots).where(eq(kots.id, kot.id));
      expect(unchanged!.status).toBe('pending');

      // 4. Same-tenant KOT mutation succeeds
      const updated = await kotsService.updateKOTStatus(fx.tenantAId, kot.id, 'preparing');
      expect(updated.status).toBe('preparing');
      expect(updated.tenantId).toBe(fx.tenantAId);
    } finally {
      await fx.cleanup();
    }
  });
});
