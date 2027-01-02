/**
 * S002 [FIN-01] Exact Monetary Arithmetic & Serialization Utilities.
 *
 * All calculations operate on integer minor units (e.g., paise / cents)
 * to eliminate IEEE-754 binary floating-point drift, while PostgreSQL
 * persists numeric(10, 2) fixed-decimal strings.
 */

const MONEY_PATTERN = /^-?\d+(?:\.\d{1,2})?$/;
const MAX_SAFE_MINOR = 99_999_999_99; // fits numeric(10,2) safely

export function parseMoneyToMinor(
  value: string | number,
  options: { allowNegative?: boolean; fieldName?: string } = {}
): number {
  const { allowNegative = false, fieldName = 'amount' } = options;
  const raw = typeof value === 'number' ? value.toString() : value.trim();

  if (!raw || !MONEY_PATTERN.test(raw)) {
    throw new Error(`Invalid monetary ${fieldName}: "${value}". Expected up to 2 decimal places.`);
  }

  const negative = raw.startsWith('-');
  if (negative && !allowNegative) {
    throw new Error(`Negative monetary ${fieldName} is not permitted: "${value}".`);
  }

  const unsigned = negative ? raw.slice(1) : raw;
  const [wholePart = '0', fracPart = ''] = unsigned.split('.');
  const minor = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  const signed = negative ? -minor : minor;

  if (!Number.isSafeInteger(signed) || Math.abs(signed) > MAX_SAFE_MINOR) {
    throw new Error(`Monetary ${fieldName} out of supported range: "${value}".`);
  }

  return signed;
}

export function formatMinorToMoney(minor: number): string {
  if (!Number.isSafeInteger(minor)) {
    throw new Error(`Non-integer minor unit amount: ${minor}`);
  }
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function multiplyMinorByQty(unitMinor: number, quantity: number): number {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error(`Invalid quantity: ${quantity}. Must be a positive integer.`);
  }
  const total = unitMinor * quantity;
  if (!Number.isSafeInteger(total)) {
    throw new Error(`Monetary overflow multiplying ${unitMinor} by ${quantity}`);
  }
  return total;
}

export function addMinor(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error(`Monetary addition overflow: ${a} + ${b}`);
  }
  return sum;
}

export function subtractMinor(a: number, b: number, allowNegative = false): number {
  const diff = a - b;
  if (!Number.isSafeInteger(diff)) {
    throw new Error(`Monetary subtraction overflow: ${a} - ${b}`);
  }
  if (diff < 0 && !allowNegative) {
    throw new Error(`Monetary result cannot be negative: ${a} - ${b}`);
  }
  return diff;
}

/**
 * Computes percentage (e.g. tax or percentage discount) with deterministic
 * half-up rounding in integer arithmetic (basis points: 1% = 100 bps).
 */
export function calculatePercentageHalfUp(amountMinor: number, percent: string | number): number {
  const bps = parseMoneyToMinor(percent, { allowNegative: false, fieldName: 'percentage' });
  const numerator = amountMinor * bps;
  return Math.floor((numerator + 5000) / 10000);
}
