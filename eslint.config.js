import tseslint from 'typescript-eslint'
import layerBoundaries from './eslint/layer-boundaries.js'

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/.turbo/**', 'coverage/**'],
  },
  {
    files: ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        sourceType: 'module',
        ecmaVersion: 'latest',
      },
    },
    plugins: {
      omnis: {
        rules: {
          'layer-boundaries': layerBoundaries,
        },
      },
    },
    rules: {
      'omnis/layer-boundaries': 'error',
    },
  },
)
