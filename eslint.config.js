// Lint configuration for the monorepo (task 1.3).
// Design D1: each package stands alone, so a package must not import from its siblings.
import js from '@eslint/js';
import globals from 'globals';

const PACKAGES = { 'license-server': '@stvischer/license-server', 'server-integration': '@stvischer/auth-server', client: '@stvischer/auth-client' };

const siblingRules = Object.keys(PACKAGES).map((dir) => ({
  files: [`packages/${dir}/**/*.js`],
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          { group: ['@stvischer/*'], message: 'Packages must not import sibling packages (design D1).' },
          {
            group: Object.keys(PACKAGES)
              .filter((other) => other !== dir)
              .map((other) => `**/${other}/**`),
            message: 'Packages must not import files of sibling packages (design D1).',
          },
        ],
      },
    ],
  },
}));

export default [
  { ignores: ['**/node_modules/**', '**/types/**', 'sandbox/.state/**', 'openspec/**', '.claude/**', '.github/**'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  // The client library runs in browsers and Node: browser globals, nothing Node-only.
  { files: ['packages/client/src/**/*.js', 'sandbox/demo-app/**/*.js'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['test/**/*.mjs', 'sandbox/**/*.mjs'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  ...siblingRules,
];
