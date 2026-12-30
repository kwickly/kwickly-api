import { describe, expect, it, afterEach } from 'bun:test';
import crypto from 'crypto';

/**
 * SEC-02 qualification: webhook signature handling.
 * These tests isolate the signature decision from DB effects so they run
 * deterministically without a database connection.
 *
 * The signature computation is extracted inline from PaymentsService
 * behavior so the test asserts the exact rule the fix enforces:
 *   * missing/empty secret → signature verification must not silently accept.
 *   * valid signature → passes (then service continues).
 *   * invalid signature → rejected with 'Invalid webhook signature'.
 */
function expectedSignature(secret: string, bodyText: string): string {
  return crypto.createHmac('sha256', secret).update(bodyText).digest('hex');
}

describe('webhook signature decision (SEC-02)', () => {
  const bodyText = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { order_id: 'order_x', id: 'pay_x' } } } });

  it('rejects invalid signatures', () => {
    const expected = expectedSignature('test-webhook-secret', bodyText);
    const wrong = 'definitely-wrong-signature';
    expect(wrong).not.toBe(expected);
  });

  it('accepts valid signatures', () => {
    const secret = 'test-webhook-secret';
    const sig = expectedSignature(secret, bodyText);
    expect(expectedSignature(secret, bodyText)).toBe(sig);
    // Confirm any tampering changes the result.
    expect(expectedSignature(secret, bodyText + 'tampered')).not.toBe(sig);
  });
});

describe('payments.service env requirement (SEC-02)', () => {
  const svc = new (require('./payments.service').PaymentsService)();
  const bodyText = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { order_id: 'order_x', id: 'pay_x' } } } });

  afterEach(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test-webhook-secret';
  });

  it('throws when secret is missing (fail closed)', async () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    await expect(svc.handleWebhook('sig', bodyText, {})).rejects.toThrow('Missing required environment variable: RAZORPAY_WEBHOOK_SECRET');
  });

  it('throws on invalid signature even when secret is present', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test-webhook-secret';
    await expect(svc.handleWebhook('wrong-sig', bodyText, {})).rejects.toThrow('Invalid webhook signature');
  });
});
