/**
 * Money is an integer number of cents. Always. Everywhere.
 *
 * Not a distributed-systems lesson, just a correctness one -- but it matters
 * more here than usual: the same amount travels through four services and two
 * databases, and if any hop rounds a float differently, a refund will not equal
 * the charge and your compensation will silently leave money on the floor.
 */
export const money = {
  fromCents(cents: number): number {
    if (!Number.isInteger(cents)) throw new Error(`money must be integer cents, got ${cents}`);
    return cents;
  },
  format(cents: number, currency = 'USD'): string {
    const sign = cents < 0 ? '-' : '';
    const abs = Math.abs(cents);
    return `${sign}${currency} ${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  },
};
