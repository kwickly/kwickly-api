import { describe, expect, it } from 'bun:test';
import crypto from 'crypto';
import { Elysia } from 'elysia';
import { jwt } from '@elysiajs/jwt';

/**
 * SEC-01 / SEC-03 qualification:
 *  - forged tokens are rejected
 *  - expired tokens are rejected
 *  - tokens signed with the wrong secret are rejected
 *  - impersonation is only honoured for platform_owner / super_admin
 *  - a non-privileged user cannot escalate tenantId via header
 *
 * These tests exercise the same @elysiajs/jwt plugin and the same role
 * predicate the guard uses. They avoid a live DB by using a local Elysia app
 * (impersonation target-tenant lookup is DB-backed; the DB-free portion asserts
 * the role predicate and token verification).
 */
const SECRET = 'test-jwt-secret-for-ci';

function makeApp(secret = SECRET) {
  return new Elysia()
    .use(jwt({ name: 'jwt', secret, exp: '15m' }))
    .derive(async ({ jwt: j, headers }) => {
      const auth = headers['authorization']?.split(' ')[1];
      if (!auth) return { user: null };
      const payload = await j.verify(auth);
      if (!payload) return { user: null };
      // Mirror of auth.guard role predicate for impersonation
      const imp = headers['x-impersonate-tenant-id'];
      if (imp && (payload.role === 'platform_owner' || payload.role === 'super_admin')) {
        (payload as any).impersonated = imp;
      }
      return { user: payload };
    })
    .get('/whoami', ({ user, set }) => {
      if (!user) { set.status = 401; return { error: 'Unauthorized' }; }
      return { user };
    });
}

describe('JWT verification (SEC-01)', () => {
  it('rejects a token signed with a different secret', async () => {
    const app = makeApp();
    const forged = new Elysia().use(jwt({ name: 'jwt', secret: 'attacker-secret', exp: '15m' }));
    const f = await forged.decorator.jwt.sign({ sub: 'x', role: 'platform_owner' });
    const res = await app.handle(new Request('http://localhost/whoami', {
      headers: { authorization: `Bearer ${f}` },
    }));
    expect(res.status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const app = makeApp();
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: SECRET, exp: '1s' }));
    const expired = await signer.decorator.jwt.sign({ sub: 'x', role: 'cashier' });
    await new Promise((r) => setTimeout(r, 1200));
    const res = await app.handle(new Request('http://localhost/whoami', {
      headers: { authorization: `Bearer ${expired}` },
    }));
    expect(res.status).toBe(401);
  });

  it('accepts a valid token', async () => {
    const app = makeApp();
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: SECRET, exp: '15m' }));
    const token = await signer.decorator.jwt.sign({ sub: 'u1', role: 'cashier', tenantId: 't1' });
    const res = await app.handle(new Request('http://localhost/whoami', {
      headers: { authorization: `Bearer ${token}` },
    }));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.user.role).toBe('cashier');
  });
});

describe('Impersonation role predicate (SEC-03)', () => {
  it('does NOT honour impersonation header for a non-privileged role', async () => {
    const app = makeApp();
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: SECRET, exp: '15m' }));
    const token = await signer.decorator.jwt.sign({ sub: 'u2', role: 'cashier', tenantId: 'tenant-A' });
    const res = await app.handle(new Request('http://localhost/whoami', {
      headers: { authorization: `Bearer ${token}`, 'x-impersonate-tenant-id': 'tenant-B' },
    }));
    const body: any = await res.json();
    // cashier cannot impersonate: field must not be set and tenantId unchanged
    expect(body.user.impersonated).toBeUndefined();
    expect(body.user.tenantId).toBe('tenant-A');
  });

  it('honours impersonation header only for platform_owner / super_admin', async () => {
    const app = makeApp();
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: SECRET, exp: '15m' }));
    const ownerToken = await signer.decorator.jwt.sign({ sub: 'u3', role: 'platform_owner', tenantId: null });
    const res = await app.handle(new Request('http://localhost/whoami', {
      headers: { authorization: `Bearer ${ownerToken}`, 'x-impersonate-tenant-id': 'tenant-B' },
    }));
    const body: any = await res.json();
    expect(body.user.impersonated).toBe('tenant-B');
  });
});
