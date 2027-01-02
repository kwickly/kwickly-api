import { eq, and, isNull, desc, sql } from 'drizzle-orm';
import { addMinor, formatMinorToMoney, multiplyMinorByQty, parseMoneyToMinor } from '../../shared/money.ts';
import { db } from '../../db/index.ts';
import { tenants, tenantBillingMeters, users, devices } from '../../db/schema/index.ts';

export interface PlanLimits {
  includedStaff: number;
  includedDevices: number;
  includedOrders: number;
}

export const PLAN_LIMITS: Record<string, PlanLimits> = {
  BASIC: { includedStaff: 3, includedDevices: 1, includedOrders: 100 },
  STARTER: { includedStaff: 5, includedDevices: 2, includedOrders: 500 },
  GROWTH: { includedStaff: 15, includedDevices: 5, includedOrders: 2000 },
  ENTERPRISE: { includedStaff: Infinity, includedDevices: Infinity, includedOrders: Infinity },
};

export class BillingService {
  /**
   * Get or create the active billing meter for the current month
   */
  async getOrCreateActiveMeter(tenantId: string, dbConn: any = db): Promise<any> {
    const now = new Date();
    const billingPeriodStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const billingPeriodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    // Look for an existing meter for this period
    const [existingMeter] = await dbConn
      .select()
      .from(tenantBillingMeters)
      .where(
        and(
          eq(tenantBillingMeters.tenantId, tenantId),
          eq(tenantBillingMeters.billingPeriodStart, billingPeriodStart),
          isNull(tenantBillingMeters.deletedAt)
        )
      )
      .limit(1);

    if (existingMeter) {
      return existingMeter;
    }

    // Retrieve active staff count
    const [staffCountRes] = await dbConn
      .select({ count: sql<number>`count(*)` })
      .from(users)
      .where(
        and(
          eq(users.tenantId, tenantId),
          sql`${users.role} != 'customer'`,
          eq(users.status, 'ACTIVE'),
          isNull(users.deletedAt)
        )
      );
    const activeStaffCount = Number(staffCountRes?.count || 0);

    // Retrieve active device count
    const [deviceCountRes] = await dbConn
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(
        and(
          eq(devices.tenantId, tenantId),
          eq(devices.status, 'active'),
          isNull(devices.deletedAt)
        )
      );
    const activeDeviceCount = Number(deviceCountRes?.count || 0);

    // Create a new billing meter record
    const [newMeter] = await dbConn
      .insert(tenantBillingMeters)
      .values({
        tenantId,
        billingPeriodStart,
        billingPeriodEnd,
        orderCount: 0,
        smsCount: 0,
        activeStaffCount,
        activeDeviceCount,
        amountDue: '0.00',
        status: 'PENDING',
      })
      .returning();

    return newMeter;
  }

  /**
   * Increment the order count in the active billing meter (atomic SQL increment, transaction-safe)
   */
  async incrementOrderCount(tenantId: string, dbConn: any = db): Promise<void> {
    const meter = await this.getOrCreateActiveMeter(tenantId, dbConn);
    await dbConn
      .update(tenantBillingMeters)
      .set({
        orderCount: sql`${tenantBillingMeters.orderCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(tenantBillingMeters.id, meter.id));
  }

  /**
   * Increment the SMS count in the active billing meter
   */
  async incrementSmsCount(tenantId: string): Promise<void> {
    const meter = await this.getOrCreateActiveMeter(tenantId);
    await db
      .update(tenantBillingMeters)
      .set({
        smsCount: meter.smsCount + 1,
        updatedAt: new Date(),
      })
      .where(eq(tenantBillingMeters.id, meter.id));
  }

  /**
   * Calculate the monthly amount due for a billing period
   */
  async calculateMonthlyDue(tenantId: string): Promise<any> {
    const meter = await this.getOrCreateActiveMeter(tenantId);
    
    // Fetch tenant configuration
    const [tenant] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);

    if (!tenant) throw new Error('Tenant not found');

    const plan = tenant.plan;
    const limits = PLAN_LIMITS[plan] || { includedStaff: 0, includedDevices: 0, includedOrders: 0 };
    
    // 1. Calculate Base Fee (FIN-01: integer minor units)
    let baseMinor = parseMoneyToMinor(tenant.baseFee, { fieldName: 'tenant.baseFee' });
    
    // Minimum Active Tenant Fee override for PAYG/Metered models if baseFee is set to 0.
    if (tenant.billingModel === 'METERED' && baseMinor === 0) {
      baseMinor = 29900;
    }

    // 2. Calculate Order Transaction Fees
    let orderFeeMinor = 0;
    const orders = meter.orderCount;
    
    if (tenant.billingModel === 'METERED') {
      if (tenant.customOrderRate) {
        if (orders > 0) {
          orderFeeMinor = multiplyMinorByQty(parseMoneyToMinor(tenant.customOrderRate, { fieldName: 'customOrderRate' }), orders);
        }
      } else {
        if (orders <= 1500) {
          orderFeeMinor = orders * 400;
        } else if (orders <= 3000) {
          orderFeeMinor = (1500 * 400) + ((orders - 1500) * 300);
        } else if (orders <= 10000) {
          orderFeeMinor = (1500 * 400) + (1500 * 300) + ((orders - 3000) * 200);
        } else {
          orderFeeMinor = (1500 * 400) + (1500 * 300) + (7000 * 200) + ((orders - 10000) * 150);
        }
      }
    } else {
      if (orders > limits.includedOrders) {
        orderFeeMinor = (orders - limits.includedOrders) * 250;
      }
    }

    // 3. Calculate Extra Staff Fees
    const staffFeeMinor = meter.activeStaffCount > limits.includedStaff
      ? (meter.activeStaffCount - limits.includedStaff) * 10000
      : 0;

    // 4. Calculate Extra Device Fees
    const deviceFeeMinor = meter.activeDeviceCount > limits.includedDevices
      ? (meter.activeDeviceCount - limits.includedDevices) * 49900
      : 0;

    // 5. Calculate Extra SMS Fees (beyond 200 free messages)
    const smsFeeMinor = meter.smsCount > 200
      ? (meter.smsCount - 200) * 150
      : 0;

    const totalDueMinor = [baseMinor, orderFeeMinor, staffFeeMinor, deviceFeeMinor, smsFeeMinor]
      .reduce((acc, v) => addMinor(acc, v), 0);

    // Update the record with calculated amount
    const [updatedMeter] = await db
      .update(tenantBillingMeters)
      .set({
        amountDue: formatMinorToMoney(totalDueMinor),
        updatedAt: new Date(),
      })
      .where(eq(tenantBillingMeters.id, meter.id))
      .returning();

    return {
      meter: updatedMeter,
      breakdown: {
        baseFee: formatMinorToMoney(baseMinor),
        orderFee: formatMinorToMoney(orderFeeMinor),
        staffFee: formatMinorToMoney(staffFeeMinor),
        deviceFee: formatMinorToMoney(deviceFeeMinor),
        smsFee: formatMinorToMoney(smsFeeMinor),
        total: formatMinorToMoney(totalDueMinor),
      }
    };
  }
}
