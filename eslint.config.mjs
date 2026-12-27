import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      '.claude/**',
      // The docs site is a self-contained subproject with its own toolchain
      // (own package.json/tsconfig, Astro's own checks). Don't lint it from root.
      'site/**',
      // The dashboard SPA is likewise self-contained (Svelte + Vite, browser
      // globals, its own build). Linted/typechecked by Vite, not the root.
      'dashboard/**',
      '**/*.config.ts',
      '**/*.config.mjs',
      // Synthetic-bug eval fixtures. `before/` files intentionally declare
      // variables/imports that become used only after a plant template
      // mutates the file at test time, so ESLint's no-unused-vars rule
      // fires on perfectly correct fixture authoring.
      'tests/fixtures/golden-repo/cases/**/before/**',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-console': 'off',
    },
  },
  // src/eval is a one-way leaf: the action bundle (entry src/index.ts) must
  // never reach eval code, or it ships in dist/index.js. Only the eval scripts
  // (scripts/golden/*) and src/eval itself may import from src/eval.
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/eval/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/eval/**', '../eval/*', './eval/*'],
              message:
                'src/ (outside src/eval) may not import src/eval/* — eval is leaf-only and must not ship in dist/index.js.',
            },
          ],
        },
      ],
    },
  },
];
