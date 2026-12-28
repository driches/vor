import { describe, expect, it } from 'vitest';
import { compileNameFilter } from './name-filter.js';

describe('golden name filters', () => {
  it('supports substring, prefix and grouped matching across names', () => {
    const names = ['orbit-pr-10', 'my-orbit-pr-12', 'orbit-pr-21', 'other'];
    expect(names.filter(compileNameFilter('orbit'))).toEqual(names.slice(0, 3));
    expect(names.filter(compileNameFilter('^orbit'))).toEqual([names[0], names[2]]);
    expect(names.filter(compileNameFilter('pr-(10|12)$'))).toEqual(names.slice(0, 2));
  });

  it('rejects missing, malformed and unsupported filters before selecting any cases', () => {
    for (const pattern of [undefined, '', '[', '(?=orbit)']) {
      expect(() => compileNameFilter(pattern)).toThrow();
    }
  });
});
