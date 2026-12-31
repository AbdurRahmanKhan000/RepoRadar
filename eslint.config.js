import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['.output', '.wxt', 'dist', 'node_modules', 'tests/browser'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      // Batch 10: no `any` escapes (audit found none; keep it so).
      // eslint-plugin-react-hooks is not installed; adding a
      // dependency for it is deferred rather than churned here.
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
