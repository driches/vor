import { formatCents } from './formatter.js';
// PLANT_ANCHOR: clean-import

describe('formatCents', () => {
  it('formats zero cents', () => {
    expect(formatCents(0)).toBe('$0.00');
  });
  // PLANT_ANCHOR: clean-test
});
