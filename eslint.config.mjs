import tseslint from 'typescript-eslint'

const NEXT_SOURCES = ['packages/solver-next/src/**/*.ts']
const NEXT_TESTS = ['test/next/**/*.ts']
const LEGACY_TABLE_ADAPTERS = ['packages/solver-next/src/infrastructure/db/**/*.ts']
// Functions still over the limits. Split one, then delete its file from this list.
const STILL_TOO_DENSE = [
  'packages/solver-next/src/domain/swap/swap.ts',
  'packages/solver-next/src/infrastructure/legs/to_arkade.ts',
  'packages/solver-next/src/infrastructure/legs/to_lightning.ts',
  'packages/solver-next/src/infrastructure/legs/to_onchain.ts',
]

export default tseslint.config(
  {
    files: [...NEXT_SOURCES, ...NEXT_TESTS],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: './tsconfig.eslint.json', tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      curly: ['error', 'all'],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
    },
  },
  {
    files: NEXT_SOURCES,
    rules: {
      'no-nested-ternary': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      'id-length': ['error', { max: 32, min: 1 }],
      'max-lines-per-function': ['error', { max: 45, skipBlankLines: true, skipComments: true }],
      complexity: ['error', 12],
      '@typescript-eslint/naming-convention': [
        'error',
        {
          selector: ['variable', 'parameter', 'classProperty', 'accessor'],
          types: ['boolean'],
          format: ['PascalCase'],
          prefix: ['is', 'has', 'can', 'was', 'are', 'should', 'does', 'enforces', 'IS_', 'HAS_', 'CAN_'],
          filter: { regex: '^(threw|sent|spent)$', match: false },
        },
      ],
    },
  },
  {
    // Throwaway adapters over the legacy tables: kept correct, not polished.
    files: LEGACY_TABLE_ADAPTERS,
    rules: { 'max-lines-per-function': 'off', complexity: 'off', 'no-nested-ternary': 'off' },
  },
  {
    // Being edited in a separate change; drop this block once that lands.
    files: [
      'packages/solver-next/src/domain/shared/amount.ts',
      'packages/solver-next/src/domain/shared/bps.ts',
      'packages/solver-next/src/domain/swap/hashlock.ts',
    ],
    rules: { curly: 'off' },
  },
  {
    files: STILL_TOO_DENSE,
    rules: { 'max-lines-per-function': 'off', complexity: 'off' },
  },
)
