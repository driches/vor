// ESLint's parser and ts-api-utils need the TypeScript 6 compiler API.
// When regenerating the lock from scratch, use --install-strategy=shallow
// to keep ts-api-utils here instead of hoisting it next to the root tsc 7.
export { default as tseslint } from '@typescript-eslint/eslint-plugin';
export { default as tsparser } from '@typescript-eslint/parser';
