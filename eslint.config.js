import js from '@eslint/js'
import globals from 'globals'

const noDynamicImport = {
  'no-restricted-syntax': [
    'error',
    { selector: 'ImportExpression', message: 'Dynamic import() is disallowed; use static imports.' },
  ],
}

export default [
  { ignores: ['dist/**', '[.]local/**'] },
  js.configs.recommended,
  {
    files: ['{host,mcp,scripts,test}/**/*.{js,mjs}', 'eslint.config.js'],
    languageOptions: { sourceType: 'module', globals: globals.nodeBuiltin },
  },
  {
    files: ['{host,mcp}/**/*.{js,mjs}'],
    rules: noDynamicImport,
  },
  {
    files: ['extension/*.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.browser, browser: 'readonly' } },
    rules: noDynamicImport,
  },
  {
    files: ['extension/receiver/*.js', 'test/fixtures/addons/*/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, browser: 'readonly' } },
    rules: noDynamicImport,
  },
]
