/**
 * Strict environment variable loading with fail-closed behavior.
 *
 * Security requirement (SEC-01/SEC-02): Never fall back to hardcoded secrets.
 * Any missing required env var aborts startup before the app can serve requests.
 */

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function optionalEnv(name: string, fallback?: string): string | undefined {
  return process.env[name] ?? fallback;
}

export const REQUIRED_ENV_VARS = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];

/**
 * Validate all required env vars at startup. Call this once in bootstrap (src/index.ts).
 * Throws if any required secret is absent.
 */
export function validateRequiredEnv(): void {
  for (const name of REQUIRED_ENV_VARS) {
    requireEnv(name);
  }
}
