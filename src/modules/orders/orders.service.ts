import { createHash } from 'crypto';
import { eq, inArray, and, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { orders, orderItems } from '../../db/schema/orders.ts';
import { kots } from '../../db/schema/kots.ts';
import { menuItems } from '../../db/schema/menus.ts';
import { eventBus, EVENTS } from '../../shared/events.ts';
import { branches, restaurantTables, tableSessions } from '../../db/schema/index.ts';
import {
  addMinor,
  formatMinorToMoney,
  multiplyMinorByQty,
  parseMoneyToMinor,
  subtractMinor,
} from '../../shared/money.ts';

export class IdempotencyConflictError extends Error {
  status = 409;
  constructor(message = 'Idempotency key reused with a different payload') {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export type OrderTxHooks = {
  afterOrderInsert?: (tx: any) => Promise<void> | void;
  afterItemsInsert?: (tx: any) => Promise<void> | void;
};

export type PlaceOrderOptions = {
  idempotencyKey?: string;
  txHooks?: OrderTxHooks;
  onOrderCreatedInTx?: (tx: any, order: any) => Promise<void> | void;
};

export type OrderItemPayload = {
  menuItemId: string;
  quantity: number;
  fulfillmentMode?: 'dine_in' | 'takeaway' | 'delivery';
};

export type PlaceOrderPayload = {
  branchId: string;
  customerId?: string;
  type: 'paid' | 'subscription_redemption' | 'combo';
  mode?: 'dine_in' | 'takeaway' | 'delivery';
  paymentStatus?: 'pending' | 'paid' | 'failed' | 'refunded' | 'partially_refunded';
  paymentMethod?: 'razorpay' | 'cash' | 'upi' | 'wallet';
  tableNumber?: string;
  qrToken?: string; // Short token from QR code sticker
  note?: string;
  items: OrderItemPayload[];
};

function computeOrderRequestHash(tenantId: string, payload: PlaceOrderPayload): string {
  const canonical = JSON.stringify({
    tenantId,
    branchId: payload.branchId,
    type: payload.type,
    mode: payload.mode || 'dine_in',
    qrToken: payload.qrToken || null,
    tableNumber: payload.tableNumber || null,
    items: payload.items.map((i) => ({
      menuItemId: i.menuItemId,
      quantity: i.quantity,
      fulfillmentMode: i.fulfillmentMode || null,
    })),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Service handling Order Placement and Transactions.
 * Enforces strict Server-Side Pricing (Trust No Client) and FIN-02 transactional atomicity.
 */
export class OrdersService {
  /**
   * Places an order securely inside a database transaction.
   * Fetches real prices from the DB, calculates totals, and creates the order and KOT.
   */
  async placeOrder(tenantId: string, payload: PlaceOrderPayload, options?: PlaceOrderOptions) {
    if (!payload.items || payload.items.length === 0) {
      throw new Error('Order must contain at least one item');
    }

    const idempotencyKey = options?.idempotencyKey?.trim() || undefined;
    const requestHash = idempotencyKey ? computeOrderRequestHash(tenantId, payload) : undefined;

    const txResult = await db.transaction(async (tx) => {
      // 0. Idempotency claim & replay check (serialized via transaction-scoped advisory lock)
      if (idempotencyKey && requestHash) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`${tenantId}:${idempotencyKey}`}))`
        );
        const [existingOrder] = await tx
          .select()
          .from(orders)
          .where(and(eq(orders.tenantId, tenantId), eq(orders.idempotencyKey, idempotencyKey)))
          .limit(1);

        if (existingOrder) {
          if (existingOrder.idempotencyHash && existingOrder.idempotencyHash !== requestHash) {
            throw new IdempotencyConflictError();
          }
          const [existingKot] = await tx
            .select()
            .from(kots)
            .where(and(eq(kots.orderId, existingOrder.id), eq(kots.tenantId, tenantId)))
            .limit(1);
          return {
            order: existingOrder,
            kot: existingKot,
            items: [] as any[],
            idempotentReplay: true,
          };
        }
      }

      // 1. Verify Branch belongs to Tenant
      const [branch] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.id, payload.branchId), eq(branches.tenantId, tenantId)))
        .limit(1);
      if (!branch) {
        throw new Error('Branch not found or does not belong to this tenant');
      }

      // 2. Fetch the True Prices from the Database (Trust No Client)
      const itemIds = Array.from(new Set(payload.items.map((i) => i.menuItemId)));
      const trueMenuItems = await tx
        .select({ id: menuItems.id, name: menuItems.name, price: menuItems.price })
        .from(menuItems)
        .where(
          and(
            inArray(menuItems.id, itemIds),
            eq(menuItems.tenantId, tenantId)
          )
        );

      if (trueMenuItems.length !== itemIds.length) {
        throw new Error('One or more menu items are invalid or do not belong to this tenant');
      }

      const priceMap = new Map(trueMenuItems.map((item) => [item.id, item]));

      // 3. Calculate Totals (FIN-01: exact integer minor units)
      let subtotalMinor = 0;
      const finalOrderItems = payload.items.map((payloadItem) => {
        const dbItem = priceMap.get(payloadItem.menuItemId)!;
        const unitMinor = parseMoneyToMinor(dbItem.price, { fieldName: 'menuItem.price' });
        const lineTotalMinor = multiplyMinorByQty(unitMinor, payloadItem.quantity);
        subtotalMinor = addMinor(subtotalMinor, lineTotalMinor);

        return {
          menuItemId: dbItem.id,
          name: dbItem.name, // Snapshot the name
          quantity: payloadItem.quantity,
          fulfillmentMode: payloadItem.fulfillmentMode,
          unitPrice: formatMinorToMoney(unitMinor),
          total: formatMinorToMoney(lineTotalMinor),
        };
      });

      const discountMinor = 0;
      const totalMinor = subtractMinor(subtotalMinor, discountMinor);

      // 4. Resolve Table & Session inside transaction with row lock (FOR UPDATE)
      let tableId: string | undefined;
      let sessionId: string | undefined;
      let table: any | undefined;

      if (payload.qrToken) {
        const [foundTable] = await tx
          .select()
          .from(restaurantTables)
          .where(eq(restaurantTables.qrToken, payload.qrToken))
          .for('update');
        if (!foundTable) throw new Error('Invalid QR Token');

        // Enforce tenant ownership of the table's branch
        const [tableBranch] = await tx
          .select({ id: branches.id })
          .from(branches)
          .where(and(eq(branches.id, foundTable.branchId), eq(branches.tenantId, tenantId)))
          .limit(1);
        if (!tableBranch) throw new Error('Invalid QR Token');

        table = foundTable;
        tableId = table.id;

        if (table.currentSessionId) {
          return await this._addItemsToSessionTx(
            tx,
            tenantId,
            table.currentSessionId,
            { items: payload.items },
            options?.txHooks
          );
        }
      }

      // 5a. Insert Master Order
      const [newOrder] = await tx
        .insert(orders)
        .values({
          tenantId,
          branchId: payload.branchId,
          customerId: payload.customerId,
          type: payload.type,
          mode: payload.mode || 'dine_in',
          status: 'pending',
          paymentStatus: payload.paymentStatus || 'pending',
          paymentMethod: payload.paymentMethod || null,
          subtotal: formatMinorToMoney(subtotalMinor),
          discountAmount: formatMinorToMoney(discountMinor),
          total: formatMinorToMoney(totalMinor),
          tableNumber: table ? table.name : payload.tableNumber,
          tableId,
          idempotencyKey: idempotencyKey ?? null,
          idempotencyHash: requestHash ?? null,
          note: payload.note,
        })
        .returning();

      if (!newOrder) throw new Error('Order creation failed');

      if (options?.txHooks?.afterOrderInsert) {
        await options.txHooks.afterOrderInsert(tx);
      }

      let persistedOrder = newOrder;

      // 5b. Create Session if needed
      if (tableId && !sessionId) {
        const [newSession] = await tx.insert(tableSessions).values({
          tableId,
          branchId: payload.branchId,
          orderId: newOrder.id,
          status: 'open',
        }).returning();
        if (!newSession) throw new Error('Session creation failed');
        sessionId = newSession.id;

        await tx.update(restaurantTables)
          .set({ currentSessionId: sessionId, status: 'occupied' })
          .where(eq(restaurantTables.id, tableId));

        const [orderWithSession] = await tx.update(orders)
          .set({ sessionId })
          .where(eq(orders.id, newOrder.id))
          .returning();
        if (orderWithSession) persistedOrder = orderWithSession;
      }

      // 5c. Insert Line Items
      const orderItemsToInsert = finalOrderItems.map((i) => ({
        ...i,
        orderId: persistedOrder.id,
      }));
      await tx.insert(orderItems).values(orderItemsToInsert);

      if (options?.txHooks?.afterItemsInsert) {
        await options.txHooks.afterItemsInsert(tx);
      }

      // 5d. Generate KOT (Kitchen Order Ticket) Round 1
      const [newKot] = await tx
        .insert(kots)
        .values({
          tenantId,
          orderId: persistedOrder.id,
          branchId: payload.branchId,
          tableSessionId: sessionId,
          kotRound: 1,
          status: 'pending',
        })
        .returning();

      if (options?.onOrderCreatedInTx) {
        await options.onOrderCreatedInTx(tx, persistedOrder);
      }

      return {
        order: persistedOrder,
        kot: newKot,
        items: finalOrderItems,
        idempotentReplay: false,
      };
    });

    // Broadcast strictly AFTER transaction commit; post-commit failure does not roll back DB state
    if (!txResult.idempotentReplay && txResult.kot && txResult.order) {
      try {
        eventBus.emit(EVENTS.NEW_KOT, {
          branchId: txResult.order.branchId,
          kot: txResult.kot,
          order: txResult.order,
          items: txResult.items,
        });
      } catch (err) {
        console.error('Post-commit NEW_KOT broadcast failed:', err);
      }
    }

    return {
      order: txResult.order,
      kot: txResult.kot,
      ...(txResult.idempotentReplay ? { idempotentReplay: true } : {}),
    };
  }

  /**
   * Updates an existing order's items (for Dine-in modifications).
   * Recalculates totals, updates the order, replaces items, and resets KOT.
   */
  async updateOrderItems(tenantId: string, orderId: string, payload: { items: OrderItemPayload[] }) {
    if (!payload.items || payload.items.length === 0) {
      throw new Error('Order must contain at least one item');
    }

    const txResult = await db.transaction(async (tx) => {
      // 1. Fetch True Prices
      const itemIds = Array.from(new Set(payload.items.map((i) => i.menuItemId)));
      const trueMenuItems = await tx
        .select({ id: menuItems.id, name: menuItems.name, price: menuItems.price })
        .from(menuItems)
        .where(
          and(
            inArray(menuItems.id, itemIds),
            eq(menuItems.tenantId, tenantId)
          )
        );

      if (trueMenuItems.length !== itemIds.length) {
        throw new Error('One or more menu items are invalid or do not belong to this tenant');
      }

      const priceMap = new Map(trueMenuItems.map((item) => [item.id, item]));

      // 2. Calculate Totals (FIN-01: exact integer minor units)
      let addedSubtotalMinor = 0;
      const finalOrderItems = payload.items.map((payloadItem) => {
        const dbItem = priceMap.get(payloadItem.menuItemId)!;
        const unitMinor = parseMoneyToMinor(dbItem.price, { fieldName: 'menuItem.price' });
        const lineTotalMinor = multiplyMinorByQty(unitMinor, payloadItem.quantity);
        addedSubtotalMinor = addMinor(addedSubtotalMinor, lineTotalMinor);

        return {
          orderId,
          menuItemId: dbItem.id,
          name: dbItem.name,
          quantity: payloadItem.quantity,
          fulfillmentMode: payloadItem.fulfillmentMode,
          unitPrice: formatMinorToMoney(unitMinor),
          total: formatMinorToMoney(lineTotalMinor),
        };
      });

      // 3a. Lock & Verify Order exists
      const [existingOrder] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .for('update');

      if (!existingOrder) throw new Error('Order not found');

      const newSubtotalMinor = addMinor(parseMoneyToMinor(existingOrder.subtotal), addedSubtotalMinor);
      const newTotalMinor = addMinor(parseMoneyToMinor(existingOrder.total), addedSubtotalMinor);

      // 3b. Update Master Order
      const [updatedOrder] = await tx
        .update(orders)
        .set({
          subtotal: formatMinorToMoney(newSubtotalMinor),
          total: formatMinorToMoney(newTotalMinor),
          updatedAt: new Date(),
        })
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
        .returning();

      // 3c. Append New Line Items
      const insertedItems = await tx.insert(orderItems).values(finalOrderItems).returning();

      // 3d. Update KOT to pending (tenant-scoped)
      const [updatedKot] = await tx
        .update(kots)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(and(eq(kots.orderId, orderId), eq(kots.tenantId, tenantId)))
        .returning();

      return { order: updatedOrder, kot: updatedKot, insertedItems };
    });

    if (txResult.kot && txResult.order) {
      try {
        eventBus.emit(EVENTS.KOT_UPDATED, {
          branchId: txResult.order.branchId,
          kot: txResult.kot,
          order: txResult.order,
          items: txResult.insertedItems,
        });
      } catch (err) {
        console.error('Post-commit KOT_UPDATED broadcast failed:', err);
      }
    }

    return { order: txResult.order, kot: txResult.kot };
  }

  /**
   * Transaction-scoped helper for adding items to an open Table Session.
   */
  async _addItemsToSessionTx(
    tx: any,
    tenantId: string,
    sessionId: string,
    payload: { items: OrderItemPayload[] },
    txHooks?: OrderTxHooks
  ) {
    if (!payload.items || payload.items.length === 0) {
      throw new Error('Must provide items to add');
    }

    // 1. Lock Session and Order
    const [session] = await tx
      .select()
      .from(tableSessions)
      .where(eq(tableSessions.id, sessionId))
      .for('update');
    if (!session || session.status !== 'open') throw new Error('Valid open session not found');

    const [existingOrder] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, session.orderId), eq(orders.tenantId, tenantId)))
      .for('update');
    if (!existingOrder) throw new Error('Associated order not found');

    // 2. Fetch True Prices
    const itemIds = Array.from(new Set(payload.items.map((i) => i.menuItemId)));
    const trueMenuItems = await tx
      .select({ id: menuItems.id, name: menuItems.name, price: menuItems.price })
      .from(menuItems)
      .where(and(inArray(menuItems.id, itemIds), eq(menuItems.tenantId, tenantId)));

    if (trueMenuItems.length !== itemIds.length) {
      throw new Error('One or more menu items are invalid');
    }
    const priceMap = new Map(trueMenuItems.map((item: any) => [item.id, item]));

    // 3. Calculate New Additions Totals (FIN-01: exact integer minor units)
    let addedSubtotalMinor = 0;
    const finalOrderItems = payload.items.map((payloadItem) => {
      const dbItem: any = priceMap.get(payloadItem.menuItemId)!;
      const unitMinor = parseMoneyToMinor(dbItem.price, { fieldName: 'menuItem.price' });
      const lineTotalMinor = multiplyMinorByQty(unitMinor, payloadItem.quantity);
      addedSubtotalMinor = addMinor(addedSubtotalMinor, lineTotalMinor);

      return {
        orderId: existingOrder.id,
        menuItemId: dbItem.id,
        name: dbItem.name,
        quantity: payloadItem.quantity,
        fulfillmentMode: payloadItem.fulfillmentMode,
        unitPrice: formatMinorToMoney(unitMinor),
        total: formatMinorToMoney(lineTotalMinor),
      };
    });

    // 4. Update Order Totals
    const currentSubtotalMinor = parseMoneyToMinor(existingOrder.subtotal);
    const updatedSubtotalMinor = addMinor(currentSubtotalMinor, addedSubtotalMinor);
    const updatedTotalMinor = subtractMinor(
      updatedSubtotalMinor,
      parseMoneyToMinor(existingOrder.discountAmount)
    );

    const [updatedOrder] = await tx.update(orders)
      .set({
        subtotal: formatMinorToMoney(updatedSubtotalMinor),
        total: formatMinorToMoney(updatedTotalMinor),
        updatedAt: new Date()
      })
      .where(eq(orders.id, existingOrder.id))
      .returning();

    if (txHooks?.afterOrderInsert) {
      await txHooks.afterOrderInsert(tx);
    }

    // 5. Insert New Line Items
    await tx.insert(orderItems).values(finalOrderItems);

    if (txHooks?.afterItemsInsert) {
      await txHooks.afterItemsInsert(tx);
    }

    // 6. Increment Session KOT Round
    const nextRound = session.kotRound + 1;
    await tx.update(tableSessions)
      .set({ kotRound: nextRound })
      .where(eq(tableSessions.id, session.id));

    // 7. Generate New KOT for this round
    const [newKot] = await tx.insert(kots)
      .values({
        tenantId,
        orderId: existingOrder.id,
        branchId: existingOrder.branchId,
        tableSessionId: session.id,
        kotRound: nextRound,
        status: 'pending',
      })
      .returning();

    return {
      order: updatedOrder,
      kot: newKot,
      items: finalOrderItems,
      idempotentReplay: false,
    };
  }

  /**
   * Adds more items to an existing open Table Session (Order).
   * Used when diners want to order more food. Generates a new KOT round.
   */
  async addItemsToSession(
    tenantId: string,
    sessionId: string,
    payload: { items: OrderItemPayload[] },
    options?: { txHooks?: OrderTxHooks }
  ) {
    const txResult = await db.transaction((tx) =>
      this._addItemsToSessionTx(tx, tenantId, sessionId, payload, options?.txHooks)
    );

    if (txResult.kot && txResult.order) {
      try {
        eventBus.emit(EVENTS.NEW_KOT, {
          branchId: txResult.order.branchId,
          kot: txResult.kot,
          order: txResult.order,
          items: txResult.items,
        });
      } catch (err) {
        console.error('Post-commit NEW_KOT broadcast failed:', err);
      }
    }

    return { order: txResult.order, kot: txResult.kot };
  }

  /**
   * Retrieves order history using Cursor-based Pagination.
   * Utilizes the composite index (tenant_id, branch_id, created_at).
   */
  async getOrderHistory(tenantId: string, branchId: string, limit: number = 20, cursor?: string, paymentStatus?: string) {
    let cursorDate: Date | null = null;
    
    // Decode base64 cursor back to a Date
    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, 'base64').toString('utf-8');
        cursorDate = new Date(decoded);
      } catch (e) {
        // Invalid cursor, ignore it
      }
    }

    // We fetch limit + 1 to determine if there is a 'next page'
    const fetchLimit = limit + 1;

    // Use raw SQL with optional cursor
    const history = await db.execute(sql`
      SELECT 
        o.id,
        o.type,
        o.mode,
        o.payment_status as "paymentStatus",
        o.payment_method as "paymentMethod",
        o.status,
        o.subtotal,
        o.discount_amount,
        o.total,
        o.created_at as "createdAt",
        o.table_number as "tableNumber",
        json_agg(
          json_build_object(
            'menuItemId', oi.menu_item_id,
            'name', oi.name,
            'quantity', oi.quantity,
            'unitPrice', oi.unit_price,
            'total', oi.total
          )
        ) as items
      FROM orders o
      LEFT JOIN order_items oi ON o.id = oi.order_id
      WHERE 
        o.tenant_id = ${tenantId}
        AND o.branch_id = ${branchId}
        ${paymentStatus ? sql`AND o.payment_status = ${paymentStatus}` : sql``}
        ${cursorDate ? sql`AND o.created_at < ${cursorDate}` : sql``}
      GROUP BY o.id
      ORDER BY o.created_at DESC
      LIMIT ${fetchLimit}
    `);

    const rows = (history as any).rows || history;
    return rows;
  }

  /**
   * Retrieves active KOTs for a branch (Pending, Preparing).
   */
  async getActiveKOTs(branchId: string) {
    const activeKots = await db.execute(sql`
      SELECT 
        k.id,
        o.id as "orderId",
        k.status,
        k.created_at as "createdAt",
        k.kot_round as "kotRound",
        o.mode as "orderMode",
        o.table_number as "tableNumber",
        o.note as "orderNote",
        json_agg(
          json_build_object(
            'name', oi.name,
            'quantity', oi.quantity,
            'fulfillmentMode', oi.fulfillment_mode
          )
        ) as items
      FROM kots k
      JOIN orders o ON k.order_id = o.id
      JOIN order_items oi ON o.id = oi.order_id
      WHERE 
        k.branch_id = ${branchId}
        AND k.status IN ('pending', 'preparing', 'ready')
      GROUP BY k.id, o.id
      ORDER BY k.created_at ASC
    `);

    const rows = (activeKots as any).rows || activeKots;
    return rows;
  }

  /**
   * Updates the status of a KOT.
   */
  async updateKOTStatus(kotId: string, status: 'pending' | 'preparing' | 'ready' | 'completed') {
    const [updated] = await db.update(kots)
      .set({ status, updatedAt: new Date() })
      .where(eq(kots.id, kotId))
      .returning();
      
    if (!updated) {
      throw new Error('KOT not found');
    }

    // Sync order status
    await this.syncOrderStatusWithKOTs(updated.orderId);

    // Broadcast the KOT status update
    eventBus.emit(EVENTS.KOT_UPDATED, { branchId: updated.branchId, kot: updated });
    
    return updated;
  }

  /**
   * Updates the payment status and method of an Order (e.g. In-Hand Settlement).
   */
  async updatePaymentStatus(orderId: string, paymentStatus: 'pending' | 'paid' | 'failed' | 'refunded' | 'partially_refunded', paymentMethod?: 'razorpay' | 'cash' | 'upi' | 'wallet') {
    const [updated] = await db.update(orders)
      .set({ 
        paymentStatus, 
        ...(paymentMethod && { paymentMethod }) 
      })
      .where(eq(orders.id, orderId))
      .returning();
      
    if (!updated) {
      throw new Error('Order not found');
    }
    
    // Broadcast if necessary
    eventBus.emit('ORDER_PAYMENT_UPDATED', updated);
    
    return updated;
  }
  /**
   * Retrieves the public status of an order for the customer tracking screen.
   */
  async getPublicOrderStatus(orderId: string) {
    const orderData = await db.execute(sql`
      SELECT 
        o.id,
        o.status as "orderStatus",
        o.payment_status as "paymentStatus",
        o.mode,
        o.table_number as "tableNumber",
        (
          SELECT SUM(so.subtotal) FROM orders so 
          WHERE (o.session_id IS NOT NULL AND so.session_id = o.session_id) OR so.id = o.id
        ) as subtotal,
        (
          SELECT SUM(so.total) FROM orders so 
          WHERE (o.session_id IS NOT NULL AND so.session_id = o.session_id) OR so.id = o.id
        ) as total,
        o.created_at as "createdAt",
        (SELECT status FROM kots k WHERE k.order_id = o.id ORDER BY created_at DESC LIMIT 1) as "kotStatus",
        t.default_preparation_time as "defaultPreparationTime",
        (COALESCE((SELECT MAX(created_at) FROM kots k WHERE k.order_id = o.id), o.created_at) + (t.default_preparation_time * interval '1 minute')) as "estimatedCompletionTime",
        (SELECT json_agg(
          json_build_object(
            'id', oi.id,
            'name', oi.name,
            'quantity', oi.quantity,
            'unitPrice', oi.unit_price,
            'total', oi.total,
            'fulfillmentMode', oi.fulfillment_mode
          )
        ) FROM order_items oi 
          JOIN orders so ON oi.order_id = so.id 
          WHERE (o.session_id IS NOT NULL AND so.session_id = o.session_id) OR so.id = o.id
        ) as items
      FROM orders o
      LEFT JOIN tenants t ON t.id = o.tenant_id
      WHERE o.id = ${orderId}
      LIMIT 1
    `);

    const rows = (orderData as any).rows || orderData;
    if (!rows || rows.length === 0) {
      throw new Error('Order not found');
    }

    return rows[0];
  }

  /**
   * Synchronizes the status of an Order with its constituent KOTs.
   * Runs whenever KOT statuses change to ensure database integrity.
   */
  async syncOrderStatusWithKOTs(orderId: string) {
    // 1. Fetch all non-deleted KOTs for this order
    const orderKots = await db.select().from(kots).where(
      and(
        eq(kots.orderId, orderId),
        sql`${kots.deletedAt} IS NULL`
      )
    );
    if (orderKots.length === 0) return;

    // 2. Fetch the current order status
    const [existingOrder] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!existingOrder || existingOrder.status === 'cancelled') {
      // Do not sync if order is cancelled
      return;
    }

    // 3. Determine the new order status based on KOT statuses
    let newStatus: 'pending' | 'accepted' | 'preparing' | 'ready' | 'delivered' = 'accepted';

    const allCompleted = orderKots.every((k) => k.status === 'completed');
    const anyReady = orderKots.some((k) => k.status === 'ready');
    const anyPreparing = orderKots.some((k) => k.status === 'preparing');
    const anyPending = orderKots.some((k) => k.status === 'pending');

    if (allCompleted) {
      newStatus = 'delivered';
    } else if (anyReady) {
      newStatus = 'ready';
    } else if (anyPreparing) {
      newStatus = 'preparing';
    } else if (anyPending) {
      newStatus = 'accepted';
    }

    if (existingOrder.status !== newStatus) {
      await db.update(orders)
        .set({ status: newStatus, updatedAt: new Date() })
        .where(eq(orders.id, orderId));
      
      // Also emit a KOT_UPDATED event to trigger public status refresh
      eventBus.emit(EVENTS.KOT_UPDATED, { orderId });
    }
  }

  /**
   * Cancel an order by Admin/Tenant
   */
  async cancelOrder(orderId: string, tenantId?: string) {
    const { updatedOrder, updatedKots } = await db.transaction(async (tx) => {
      const orderWhere = tenantId
        ? and(eq(orders.id, orderId), eq(orders.tenantId, tenantId))
        : eq(orders.id, orderId);

      const [orderRow] = await tx.update(orders)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(orderWhere)
        .returning();

      if (!orderRow) {
        throw new Error('Order not found');
      }

      const kotRows = await tx.update(kots)
        .set({ status: 'completed', updatedAt: new Date() })
        .where(
          and(
            eq(kots.orderId, orderId),
            eq(kots.tenantId, orderRow.tenantId),
            inArray(kots.status, ['pending', 'preparing', 'ready'])
          )
        )
        .returning();

      return { updatedOrder: orderRow, updatedKots: kotRows };
    });

    if (updatedKots.length > 0) {
      for (const kot of updatedKots) {
        eventBus.emit(EVENTS.KOT_UPDATED, {
          branchId: kot.branchId,
          kot,
          orderId,
        });
      }
    } else {
      eventBus.emit(EVENTS.KOT_UPDATED, {
        branchId: updatedOrder.branchId,
        orderId,
      });
    }

    return updatedOrder;
  }
}
