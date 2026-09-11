import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const NODE_GLOBALS = ['process', 'Buffer', 'require', 'module', '__dirname', '__filename', 'global'];
const NODE_MODULES = ['fs', 'path', 'os', 'crypto', 'util', 'url', 'child_process', 'worker_threads', 'node:*'];

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'python/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'eqeqeq': ['error', 'always'],
      'prefer-const': 'error',
    },
  },
  {
    // Ядро обязано работать в браузере/Web Worker: никаких Node API (ТЗ §15, §13).
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error', ...NODE_GLOBALS],
      'no-restricted-imports': ['error', { patterns: NODE_MODULES }],
    },
  },
);
