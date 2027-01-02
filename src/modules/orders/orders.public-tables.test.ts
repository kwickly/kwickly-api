import { describe, expect, it, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import jwt from 'jsonwebtoken';

/**
 * SEC-04 qualification: qrToken must NOT appear on the unauthenticated
 * GET /v1/orders/public/:slug/tables response.
 *
 * We mock db.select for the 3 sequential lookups (tenant, branch, tables) and
 * call the real ordersController through Elysia.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-ci';

import { ordersController } from './orders.controller';
import { db } from '../../db';

describe('public tables endpoint (SEC-04)', () => {
  const app = new Elysia().use(ordersController);

  it('does not return qrToken for the public tables endpoint', async () => {
    let call = 0;
    const selectSpy = spyOn(db, 'select').mockImplementation(() => {
      call += 1;
      const rows =
        call === 1 ? [{ id: 'tenant-1' }] :
        call === 2 ? [{ id: 'branch-1' }] :
        [{ id: 't1', name: 'Table 1', status: 'available', qrToken: 'SECRET_QR_TOKEN' }];
      return {
        from: () => ({
          where: () => ({
            limit: async () => rows,
            orderBy: async () => rows,
          }),
        }),
      } as any;
    });

    try {
      const res = await app.handle(new Request('http://localhost/v1/orders/public/punjabi-chaska/tables'));
      const body: any = await res.json();
      expect(body.success).toBe(true);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('SECRET_QR_TOKEN');
      expect(body.tables[0].qrToken).toBeUndefined();
      // positive: name/id/status still present
      expect(body.tables[0].name).toBe('Table 1');
    } finally {
      selectSpy.mockRestore();
    }
  });
});
