import { RE2JS } from 're2js';

// Golden filters deliberately accept regexes. Use RE2 syntax to keep matching
// linear and reject invalid filters before discovery or paid evaluation.
export function compileNameFilter(pattern: string | undefined): (name: string) => boolean {
  if (!pattern) throw new Error('Expected a non-empty RE2 expression for the name filter.');
  const filter = RE2JS.compile(pattern);
  return (name) => filter.test(name);
}
