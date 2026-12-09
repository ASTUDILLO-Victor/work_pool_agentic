/** Converts an amount in dollars to whole cents, rounding half away from zero. */
export function toCents(amount) {
  return Math.sign(amount) * Math.round(Math.abs(amount) * 100);
}

/** Formats cents as US dollars, for example 123456 as "$1,234.56". */
export function formatUsd(cents) {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  const dollars = Math.floor(absolute / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(absolute % 100).padStart(2, '0')}`;
}

/** Splits cents into `parts` amounts that differ by at most one cent and add up to the total. */
export function splitEvenly(cents, parts) {
  if (!Number.isInteger(parts) || parts <= 0) throw new RangeError('parts must be a positive integer');
  const base = Math.floor(cents / parts);
  const remainder = cents - base * parts;
  return Array.from({ length: parts }, (_, i) => (i < remainder ? base + 1 : base));
}
