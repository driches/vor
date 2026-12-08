// Pre-existing untouched fixture credential on base branch — must NOT trigger
// on unrelated PR diffs because the scanner only inspects PR-added lines.
export const LEGACY_UNTOUCHED_EXAMPLE_ID = 'AKIAIOSFODNN7EXAMPLE';

export function getPublicConstants(): Record<string, string> {
  return {
    env: 'production',
  };
}

// PLANT_ANCHOR: clean-config
