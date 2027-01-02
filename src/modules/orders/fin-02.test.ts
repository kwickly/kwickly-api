import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import crypto from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  kots,
  orderItems,
  orders,
  payments,
  restaurantTables,
  tableSessions,
  tenantBillingMeters,
} from '../../db/schema/index.ts';
import { eventBus, EVENTS } from '../../shared/events.ts';
import { createIsolatedMultiTenantFixtures, type MultiTenantFixtures } from '../../test/fixtures.ts';
import { IdempotencyConflictError, OrdersService } from './orders.service.ts';
import { PaymentsService } from '../payments/payments.service.ts';
import { BillingService } from '../billing/billing.service.ts';

describe('S002 [FIN-02] Atomic Order & KOT Transactions, Idempotency & Concurrency', () => {
  let fx: MultiTenantFixtures;
  const ordersService = new OrdersService();
  const paymentsService = new PaymentsService();
  const billingService = new BillingService();

  beforeAll(async () => {
    fx = await createIsolatedMultiTenantFixtures('fin02');
  });

  afterAll(async () => {
    if (fx) await fx.cleanup();
  });

  it('TX-01/TX-08: commits order, items, table_session, and tenant-consistent KOT atomically with FIN-01 totals', async () => {
    let emitted = 0;
    const listener = () => {
      emitted += 1;
    };
    eventBus.on(EVENTS.NEW_KOT, listener);

    try {
      const res = await ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'dine_in',
        qrToken: fx.qrA,
        items: [{ menuItemId: fx.menuItemAId, quantity: 3 }],
      }, { idempotencyKey: `tx01-${fx.runId}` });

      expect(res.order).toBeDefined();
      expect(res.kot).toBeDefined();
      expect(res.order!.total).toBe('750.00');
      expect(res.kot!.tenantId).toBe(fx.tenantAId);
      expect(res.kot!.orderId).toBe(res.order!.id);
      expect(emitted).toBe(1);

      const persistedItems = await db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, res.order!.id));
      expect(persistedItems.length).toBe(1);
      expect(persistedItems[0]!.total).toBe('750.00');
    } finally {
      eventBus.off(EVENTS.NEW_KOT, listener);
      // Reset table A session so subsequent tests can use qrA cleanly if needed
      await db.update(restaurantTables).set({ currentSessionId: null, status: 'available' }).where(eq(restaurantTables.id, fx.tableAId));
    }
  });

  it('TX-02/TX-03: rolls back order, items, session, and KOT on mid-transaction failure after order/items insert', async () => {
    const beforeOrders = await db.select().from(orders).where(eq(orders.tenantId, fx.tenantAId));
    const beforeKots = await db.select().from(kots).where(eq(kots.tenantId, fx.tenantAId));

    let emitted = 0;
    const listener = () => {
      emitted += 1;
    };
    eventBus.on(EVENTS.NEW_KOT, listener);

    try {
      // TX-02: fail right after orders insert
      await expect(
        ordersService.placeOrder(
          fx.tenantAId,
          {
            branchId: fx.branchAId,
            type: 'paid',
            mode: 'takeaway',
            items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
          },
          {
            idempotencyKey: `tx02-${fx.runId}`,
            txHooks: {
              afterOrderInsert: () => {
                throw new Error('Simulated failure after order insert');
              },
            },
          }
        )
      ).rejects.toThrow('Simulated failure after order insert');

      // TX-03: fail right after order_items insert (before KOT insert)
      await expect(
        ordersService.placeOrder(
          fx.tenantAId,
          {
            branchId: fx.branchAId,
            type: 'paid',
            mode: 'dine_in',
            qrToken: fx.qrA,
            items: [{ menuItemId: fx.menuItemAId, quantity: 2 }],
          },
          {
            idempotencyKey: `tx03-${fx.runId}`,
            txHooks: {
              afterItemsInsert: () => {
                throw new Error('Simulated failure before KOT insert');
              },
            },
          }
        )
      ).rejects.toThrow('Simulated failure before KOT insert');

      const afterOrders = await db.select().from(orders).where(eq(orders.tenantId, fx.tenantAId));
      const afterKots = await db.select().from(kots).where(eq(kots.tenantId, fx.tenantAId));
      const [tableA] = await db.select().from(restaurantTables).where(eq(restaurantTables.id, fx.tableAId));

      expect(afterOrders.length).toBe(beforeOrders.length);
      expect(afterKots.length).toBe(beforeKots.length);
      expect(tableA!.currentSessionId).toBeNull();
      expect(emitted).toBe(0);
    } finally {
      eventBus.off(EVENTS.NEW_KOT, listener);
    }
  });

  it('TX-04/TX-05/TX-09: enforces idempotency replay and rejects same key with different payload (409)', async () => {
    const key = `idem-${fx.runId}`;
    const payload = {
      branchId: fx.branchAId,
      type: 'paid' as const,
      mode: 'takeaway' as const,
      items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
    };

    const first = await ordersService.placeOrder(fx.tenantAId, payload, { idempotencyKey: key });
    const replay = await ordersService.placeOrder(fx.tenantAId, payload, { idempotencyKey: key });

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.order!.id).toBe(first.order!.id);
    expect(replay.kot!.id).toBe(first.kot!.id);

    // Same key, different quantity -> IdempotencyConflictError (409)
    await expect(
      ordersService.placeOrder(
        fx.tenantAId,
        { ...payload, items: [{ menuItemId: fx.menuItemAId, quantity: 2 }] },
        { idempotencyKey: key }
      )
    ).rejects.toThrow(IdempotencyConflictError);

    const matchingOrders = await db
      .select()
      .from(orders)
      .where(and(eq(orders.tenantId, fx.tenantAId), eq(orders.idempotencyKey, key)));
    expect(matchingOrders.length).toBe(1);
  });

  it('TX-06: serializes 5 concurrent duplicate requests with the same idempotencyKey to exactly 1 order and 1 KOT', async () => {
    const key = `conc-${fx.runId}`;
    const payload = {
      branchId: fx.branchAId,
      type: 'paid' as const,
      mode: 'takeaway' as const,
      items: [{ menuItemId: fx.menuItemAId, quantity: 2 }],
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        ordersService.placeOrder(fx.tenantAId, payload, { idempotencyKey: key })
      )
    );

    const uniqueOrderIds = new Set(results.map((r) => r.order!.id));
    expect(uniqueOrderIds.size).toBe(1);

    const persistedOrders = await db
      .select()
      .from(orders)
      .where(and(eq(orders.tenantId, fx.tenantAId), eq(orders.idempotencyKey, key)));
    expect(persistedOrders.length).toBe(1);

    const persistedKots = await db
      .select()
      .from(kots)
      .where(eq(kots.orderId, persistedOrders[0]!.id));
    expect(persistedKots.length).toBe(1);
  });

  it('TX-07/TX-11: rejects cross-tenant branch/QR and rolls back FK constraint violations', async () => {
    const beforeOrdersB = await db.select().from(orders).where(eq(orders.tenantId, fx.tenantBId));

    // Cross-tenant branchId
    await expect(
      ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchBId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      })
    ).rejects.toThrow('Branch not found or does not belong to this tenant');

    // Cross-tenant qrToken
    await expect(
      ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'dine_in',
        qrToken: fx.qrB,
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      })
    ).rejects.toThrow('Invalid QR Token');

    // DB FK violation (nonexistent customerId)
    await expect(
      ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        customerId: '99999999-9999-4999-8999-999999999999',
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      })
    ).rejects.toThrow();

    const afterOrdersB = await db.select().from(orders).where(eq(orders.tenantId, fx.tenantBId));
    expect(afterOrdersB.length).toBe(beforeOrdersB.length);
  });

  it('TX-10: preserves committed order/KOT when post-commit event listener throws', async () => {
    const failingListener = () => {
      throw new Error('Simulated post-commit WS broadcast error');
    };
    eventBus.on(EVENTS.NEW_KOT, failingListener);

    try {
      const key = `postcommit-${fx.runId}`;
      const res = await ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      }, { idempotencyKey: key });

      const [persisted] = await db.select().from(orders).where(eq(orders.id, res.order!.id));
      expect(persisted).toBeDefined();
      expect(persisted!.idempotencyKey).toBe(key);
    } finally {
      eventBus.off(EVENTS.NEW_KOT, failingListener);
    }
  });

  it('Webhook idempotency: handleWebhook locks payment row and treats duplicate payment.captured as idempotent replay', async () => {
    const placed = await ordersService.placeOrder(fx.tenantAId, {
      branchId: fx.branchAId,
      type: 'paid',
      mode: 'takeaway',
      items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
    });

    const rzpOrderUuid = crypto.randomUUID();
    const rzpPaymentUuid = crypto.randomUUID();
    await db.insert(payments).values({
      orderId: placed.order!.id,
      razorpayOrderId: rzpOrderUuid,
      method: 'razorpay',
      amount: '250.00',
      currency: 'INR',
      status: 'pending',
    });

    const bodyObj = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentUuid,
            order_id: rzpOrderUuid,
          },
        },
      },
    };
    const bodyText = JSON.stringify(bodyObj);
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET!)
      .update(bodyText)
      .digest('hex');

    const r1 = await paymentsService.handleWebhook(sig, bodyText, bodyObj);
    const r2 = await paymentsService.handleWebhook(sig, bodyText, bodyObj);

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect((r2 as any).idempotentReplay).toBe(true);

    const [paidOrder] = await db.select().from(orders).where(eq(orders.id, placed.order!.id));
    expect(paidOrder!.status).toBe('accepted');
  });

  it('F43: commits billing meter atomically with order, recovers on failure, and scopes idempotency per tenant', async () => {
    const key = `f43-${fx.runId}`;
    const meterBefore = await billingService.getOrCreateActiveMeter(fx.tenantAId);

    // 1. Simulated billing meter failure inside tx rolls back order & KOT
    await expect(
      ordersService.placeOrder(
        fx.tenantAId,
        {
          branchId: fx.branchAId,
          type: 'paid',
          mode: 'takeaway',
          items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
        },
        {
          idempotencyKey: key,
          onOrderCreatedInTx: () => {
            throw new Error('Simulated billing meter failure');
          },
        }
      )
    ).rejects.toThrow('Simulated billing meter failure');

    const meterAfterFail = await billingService.getOrCreateActiveMeter(fx.tenantAId);
    expect(meterAfterFail.orderCount).toBe(meterBefore.orderCount);

    // 2. Retry with same key succeeds and increments meter by exactly 1
    await ordersService.placeOrder(
      fx.tenantAId,
      {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      },
      {
        idempotencyKey: key,
        onOrderCreatedInTx: async (tx) => {
          await billingService.incrementOrderCount(fx.tenantAId, tx);
        },
      }
    );

    // 3. Idempotent replay does not double-increment meter
    const replay = await ordersService.placeOrder(
      fx.tenantAId,
      {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemAId, quantity: 1 }],
      },
      {
        idempotencyKey: key,
        onOrderCreatedInTx: async (tx) => {
          await billingService.incrementOrderCount(fx.tenantAId, tx);
        },
      }
    );
    expect(replay.idempotentReplay).toBe(true);

    const meterAfterSuccess = await billingService.getOrCreateActiveMeter(fx.tenantAId);
    expect(meterAfterSuccess.orderCount).toBe(meterBefore.orderCount + 1);

    // 4. Same idempotencyKey in Tenant B is permitted (tenant-scoped)
    const tenantBOrder = await ordersService.placeOrder(
      fx.tenantBId,
      {
        branchId: fx.branchBId,
        type: 'paid',
        mode: 'takeaway',
        items: [{ menuItemId: fx.menuItemBId, quantity: 1 }],
      },
      { idempotencyKey: key }
    );
    expect(tenantBOrder.order!.tenantId).toBe(fx.tenantBId);

    // Clean up billing meters created for these isolated test tenants
    await db.delete(tenantBillingMeters).where(eq(tenantBillingMeters.tenantId, fx.tenantAId));
  });
});
