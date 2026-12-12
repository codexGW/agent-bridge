import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['dist/**', '[.]local/**'] },
  js.configs.recommended,
  {
    files: ['{host,mcp,scripts,test}/**/*.{js,mjs}', 'eslint.config.js'],
    languageOptions: { sourceType: 'module', globals: globals.nodeBuiltin },
  },
  {
    files: ['extension/*.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.browser, browser: 'readonly' } },
  },
  {
    files: ['extension/receiver/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, browser: 'readonly' } },
  },
]
