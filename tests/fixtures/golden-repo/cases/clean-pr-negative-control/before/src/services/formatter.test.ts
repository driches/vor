import { formatCents } from './formatter.js';

describe('formatCents', () => {
  it('formats zero cents', () => {
    expect(formatCents(0)).toBe('$0.00');
  });
  // PLANT_ANCHOR: clean-test
});
