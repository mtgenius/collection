import type { ConfigObject } from 'eslint/config';
import type { Plugin } from '@eslint/core';
import globals from 'globals';
import js from '@eslint/js';
import prettier from 'eslint-plugin-prettier';
import prettierConfig from 'eslint-config-prettier';
import security from 'eslint-plugin-security';
import { configs as sonarjsConfigs } from 'eslint-plugin-sonarjs';
import stylistic from '@stylistic/eslint-plugin';
import typescriptEslint from '@typescript-eslint/eslint-plugin';
import typescriptParser from '@typescript-eslint/parser';

const MAX_LINES_PER_FUNCTION = 120;
const MAX_STATEMENTS = 25;

export default [
  { ignores: ['assets/cards.js', 'node_modules/', 'scripts/.cache/', '.eslintcache', 'package-lock.json', '*.csv'] },

  {
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error', reportUnusedInlineConfigs: 'error' },
    plugins: { '@typescript-eslint': typescriptEslint as unknown as Plugin, prettier },
  },

  js.configs.all,
  security.configs.recommended,
  sonarjsConfigs.recommended,
  stylistic.configs.recommended,
  stylistic.configs['disable-legacy'],

  // All files
  {
    rules: {
      ...prettierConfig.rules,
      'capitalized-comments': ['error', 'always', { ignoreConsecutiveComments: true }],
      'func-style': ['error', 'declaration', { allowArrowFunctions: true }],
      'max-lines': 'off',
      'max-lines-per-function': ['error', MAX_LINES_PER_FUNCTION],
      'max-statements': ['error', MAX_STATEMENTS],
      'no-nested-ternary': 'error',
      'one-var': 'off',
      'prettier/prettier': 'error',
    },
  },

  // CommonJS
  {
    files: ['**/*.cjs'],
    languageOptions: { globals: { ...globals.node, ...globals.es2026 }, sourceType: 'commonjs' },
    rules: {
      camelcase: ['error', { properties: 'never' }],
      // Scryfall rate limits require sequential fetching.
      'no-await-in-loop': 'off',
      'no-console': 'off',
      'no-sync': 'off',
    },
  },

  // JavaScript
  {
    files: ['**/*.js'],
    languageOptions: { globals: { ...globals.browser }, sourceType: 'commonjs' },
    rules: {
      camelcase: ['error', { properties: 'never' }],
      'no-underscore-dangle': ['error', { allow: ['_hay', '_types'] }],
    },
  },

  // TypeScript
  {
    files: ['**/*.ts'],
    languageOptions: {
      ecmaVersion: 'latest',
      globals: {},
      parser: typescriptParser,
      parserOptions: { allowReserved: false, ecmaVersion: 'latest', projectService: true, sourceType: 'module' },
      sourceType: 'module',
    },
    rules: { ...prettierConfig.rules },
  },
] satisfies ConfigObject[];
