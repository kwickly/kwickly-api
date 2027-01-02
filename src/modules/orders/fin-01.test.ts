import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { menuItems } from '../../db/schema/index.ts';
import {
  addMinor,
  calculatePercentageHalfUp,
  formatMinorToMoney,
  multiplyMinorByQty,
  parseMoneyToMinor,
  subtractMinor,
} from '../../shared/money.ts';
import { createIsolatedMultiTenantFixtures } from '../../test/fixtures.ts';
import { OrdersService } from './orders.service.ts';

describe('S002 [FIN-01] Exact Monetary Arithmetic & Serialization', () => {
  it('eliminates IEEE-754 floating-point drift on fractional sums and multiplications', () => {
    // ₹0.10 + ₹0.20 === ₹0.30
    const sum = addMinor(parseMoneyToMinor('0.10'), parseMoneyToMinor('0.20'));
    expect(formatMinorToMoney(sum)).toBe('0.30');

    // ₹19.99 × 3 === ₹59.97
    const mult = multiplyMinorByQty(parseMoneyToMinor('19.99'), 3);
    expect(formatMinorToMoney(mult)).toBe('59.97');

    // ₹999.99 × 100 === ₹99999.00
    const large = multiplyMinorByQty(parseMoneyToMinor('999.99'), 100);
    expect(formatMinorToMoney(large)).toBe('99999.00');

    // Zero discount leaves total unchanged
    expect(formatMinorToMoney(subtractMinor(mult, 0))).toBe('59.97');
  });

  it('applies deterministic half-up rounding on fractional tax/percentage amounts', () => {
    // 5% of ₹19.99 (1999 paise) = 99.95 paise -> rounds half-up to 100 paise (₹1.00)
    expect(formatMinorToMoney(calculatePercentageHalfUp(1999, '5.00'))).toBe('1.00');
    // 5% of ₹10.10 (1010 paise) = 50.50 paise -> rounds half-up to 51 paise (₹0.51)
    expect(formatMinorToMoney(calculatePercentageHalfUp(1010, '5.00'))).toBe('0.51');
  });

  it('rejects negative, malformed, >2 decimal places, and out-of-range amounts', () => {
    expect(() => parseMoneyToMinor('-10.00')).toThrow('Negative monetary');
    expect(() => parseMoneyToMinor('12.345')).toThrow('Invalid monetary');
    expect(() => parseMoneyToMinor('abc')).toThrow('Invalid monetary');
    expect(() => parseMoneyToMinor('999999999.00')).toThrow('out of supported range');
    expect(() => multiplyMinorByQty(100, 0)).toThrow('Invalid quantity');
  });

  it('persists exact decimal totals across placeOrder and addItemsToSession DB round-trips', async () => {
    const fx = await createIsolatedMultiTenantFixtures('fin01');
    const ordersService = new OrdersService();

    try {
      const item10cId = randomUUID();
      const item20cId = randomUUID();
      await db.insert(menuItems).values([
        { id: item10cId, tenantId: fx.tenantAId, categoryId: fx.menuCatAId, name: 'Mint Chutney', price: '0.10' },
        { id: item20cId, tenantId: fx.tenantAId, categoryId: fx.menuCatAId, name: 'Extra Dip', price: '0.20' },
      ]);

      // 0.10 + (0.20 * 2) = 0.50; then add 19.99 * 3 = 59.97 -> total 60.47
      const item1999Id = randomUUID();
      await db.insert(menuItems).values({
        id: item1999Id,
        tenantId: fx.tenantAId,
        categoryId: fx.menuCatAId,
        name: 'Special Thali',
        price: '19.99',
      });

      const placed = await ordersService.placeOrder(fx.tenantAId, {
        branchId: fx.branchAId,
        type: 'paid',
        mode: 'dine_in',
        qrToken: fx.qrA,
        items: [
          { menuItemId: item10cId, quantity: 1 },
          { menuItemId: item20cId, quantity: 2 },
        ],
      });
      expect(placed.order!.subtotal).toBe('0.50');
      expect(placed.order!.total).toBe('0.50');

      const appended = await ordersService.addItemsToSession(fx.tenantAId, placed.kot!.tableSessionId!, {
        items: [{ menuItemId: item1999Id, quantity: 3 }],
      });
      expect(appended.order!.subtotal).toBe('60.47');
      expect(appended.order!.total).toBe('60.47');
    } finally {
      await fx.cleanup();
    }
  });
});
