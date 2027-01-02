import { describe, expect, it } from 'bun:test';
import path from 'path';
import { runOsvAudit } from '../../.github/scripts/osv-audit.ts';
import { Elysia } from 'elysia';
import { tasks } from '@trigger.dev/sdk';
import admin from 'firebase-admin';

function makeFixtureFs(overrides: { lock?: string; pkg?: string; exc?: string } = {}) {
  const files: Record<string, string> = {
    '/repo/bun.lock':
      overrides.lock ??
      JSON.stringify({
        packages: {
          pkgA: ['pkg-a@1.0.0', '', { dependencies: {} }, 'sha'],
        },
      }),
    '/repo/package.json':
      overrides.pkg ??
      JSON.stringify({
        dependencies: { 'pkg-a': '^1.0.0' },
      }),
  };
  if (overrides.exc !== undefined) {
    files['/repo/osv-exceptions.json'] = overrides.exc;
  }
  return {
    rootDir: '/repo',
    existsFn: (p: string) => p in files,
    readFileFn: (p: string) => files[p]!,
  };
}

describe('SEC-DEP-01 [F51/F52] OSV Scanner Enforcement & SDK Runtime Smoke', () => {
  it('exits 0 on clean advisory results', async () => {
    const res = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async () =>
        new Response(JSON.stringify({ results: [{ vulns: [] }] }), { status: 200 })) as any,
    });
    expect(res.exitCode).toBe(0);
    expect(res.unapprovedBlocking.length).toBe(0);
  });

  it('exits 1 on unapproved critical/high advisory', async () => {
    const res = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async (url: string) => {
        if (url.includes('querybatch')) {
          return new Response(JSON.stringify({ results: [{ vulns: [{ id: 'GHSA-1111' }] }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ id: 'GHSA-1111', aliases: ['CVE-2026-0001'], database_specific: { severity: 'CRITICAL' } }),
          { status: 200 }
        );
      }) as any,
    });
    expect(res.exitCode).toBe(1);
    expect(res.unapprovedBlocking.length).toBe(1);
  });

  it('exits 0 with visible warning for APPROVED unexpired exception, and exits 1 for pending, rejected, missing approvalStatus, expired, or mismatched version', async () => {
    const warnings: string[] = [];
    const mockFetch = (async (url: string) => {
      if (url.includes('querybatch')) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: 'GHSA-2222' }] }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ id: 'GHSA-2222', aliases: [], database_specific: { severity: 'HIGH' } }),
        { status: 200 }
      );
    }) as any;

    // Valid APPROVED + unexpired exception -> exit 0 with warning
    const valid = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '1.0.0', severity: 'HIGH', approvalStatus: 'APPROVED', reason: 'ok', reviewBy: '2027-04-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      warnFn: (m) => warnings.push(m),
      fetchFn: mockFetch,
    });
    expect(valid.exitCode).toBe(0);
    expect(valid.exceptedBlocking.length).toBe(1);
    expect(warnings.some((w) => w.includes('OSV EXCEPTION APPLIED'))).toBe(true);

    // F53: PENDING_OWNER_APPROVAL -> exit 1
    const pending = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '1.0.0', severity: 'HIGH', approvalStatus: 'PENDING_OWNER_APPROVAL', reason: 'ok', reviewBy: '2027-04-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      fetchFn: mockFetch,
    });
    expect(pending.exitCode).toBe(1);

    // F53: REJECTED -> exit 1
    const rejected = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '1.0.0', severity: 'HIGH', approvalStatus: 'REJECTED', reason: 'ok', reviewBy: '2027-04-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      fetchFn: mockFetch,
    });
    expect(rejected.exitCode).toBe(1);

    // F53: Missing approvalStatus -> exit 1
    const missingStatus = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '1.0.0', severity: 'HIGH', reason: 'ok', reviewBy: '2027-04-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      fetchFn: mockFetch,
    });
    expect(missingStatus.exitCode).toBe(1);

    // Expired exception -> exit 1
    const expired = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '1.0.0', severity: 'HIGH', approvalStatus: 'APPROVED', reason: 'ok', reviewBy: '2026-12-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      fetchFn: mockFetch,
    });
    expect(expired.exitCode).toBe(1);

    // Different package/version -> exit 1
    const mismatched = await runOsvAudit({
      ...makeFixtureFs({
        exc: JSON.stringify({
          exceptions: [{ id: 'GHSA-2222', package: 'pkg-a', version: '2.0.0', severity: 'HIGH', approvalStatus: 'APPROVED', reason: 'ok', reviewBy: '2027-04-01' }],
        }),
      }),
      nowFn: () => new Date('2027-01-02T00:00:00Z').getTime(),
      fetchFn: mockFetch,
    });
    expect(mismatched.exitCode).toBe(1);
  });

  it('deduplicates advisory aliases and excludes withdrawn advisories', async () => {
    const res = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async (url: string) => {
        if (url.includes('querybatch')) {
          return new Response(
            JSON.stringify({ results: [{ vulns: [{ id: 'GHSA-A' }, { id: 'GHSA-B' }, { id: 'GHSA-W' }] }] }),
            { status: 200 }
          );
        }
        if (url.endsWith('GHSA-A') || url.endsWith('GHSA-B')) {
          return new Response(
            JSON.stringify({ id: url.split('/').pop(), aliases: ['CVE-2026-9999'], database_specific: { severity: 'MODERATE' } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ id: 'GHSA-W', withdrawn: '2026-11-01T00:00:00Z', database_specific: { severity: 'CRITICAL' } }),
          { status: 200 }
        );
      }) as any,
    });
    expect(res.exitCode).toBe(0);
    expect(res.severityCounts.MODERATE).toBe(1);
    expect(res.severityCounts.CRITICAL).toBe(0);
  });

  it('exits 2 (fail closed) on HTTP rate limit, malformed JSON, partial response, and lockfile parse failure', async () => {
    const rateLimited = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async () => new Response('rate limit', { status: 429 })) as any,
    });
    expect(rateLimited.exitCode).toBe(2);

    const malformedJson = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async () => new Response('{not-json', { status: 200 })) as any,
    });
    expect(malformedJson.exitCode).toBe(2);

    const partialBatch = await runOsvAudit({
      ...makeFixtureFs(),
      fetchFn: (async () => new Response(JSON.stringify({ results: [] }), { status: 200 })) as any,
    });
    expect(partialBatch.exitCode).toBe(2);

    const badLock = await runOsvAudit({
      ...makeFixtureFs({ lock: '{corrupt-lock' }),
      fetchFn: (async () => new Response('{}', { status: 200 })) as any,
    });
    expect(badLock.exitCode).toBe(2);
  });

  it('verifies Elysia, Trigger.dev SDK, and Firebase Admin runtime smoke compatibility after overrides', async () => {
    const app = new Elysia().get('/health', () => ({ ok: true }));
    const res = await app.handle(new Request('http://localhost/health'));
    expect(res.status).toBe(200);
    expect(typeof tasks.trigger).toBe('function');
    expect(typeof admin.initializeApp).toBe('function');
  });
});
