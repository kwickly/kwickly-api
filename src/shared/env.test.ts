import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { requireEnv, optionalEnv, validateRequiredEnv, REQUIRED_ENV_VARS } from './env';

/**
 * SEC-01 / SEC-02 qualification: fail-closed environment handling.
 * These tests exercise the negative paths (missing, empty) and the positive path.
 */
describe('env.requireEnv (SEC-01/SEC-02 fail-closed)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const k of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'RAZORPAY_WEBHOOK_SECRET']) {
      saved[k] = process.env[k];
    }
  });

  afterAll(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('throws when a required variable is missing', () => {
    delete process.env.JWT_SECRET;
    expect(() => requireEnv('JWT_SECRET')).toThrow('Missing required environment variable: JWT_SECRET');
  });

  it('throws when a required variable is empty string', () => {
    process.env.JWT_SECRET = '';
    expect(() => requireEnv('JWT_SECRET')).toThrow('Missing required environment variable');
  });

  it('returns the value when present', () => {
    process.env.JWT_SECRET = 'a-valid-secret';
    expect(requireEnv('JWT_SECRET')).toBe('a-valid-secret');
  });

  it('validateRequiredEnv throws if any required variable is missing', () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    expect(() => validateRequiredEnv()).toThrow('RAZORPAY_WEBHOOK_SECRET');
  });

  it('validateRequiredEnv passes when all required variables are set', () => {
    for (const k of REQUIRED_ENV_VARS) process.env[k] = 'test-value';
    expect(() => validateRequiredEnv()).not.toThrow();
  });

  it('optionalEnv returns fallback when variable is absent', () => {
    delete process.env.LOG_LEVEL;
    expect(optionalEnv('LOG_LEVEL', 'info')).toBe('info');
  });
});
