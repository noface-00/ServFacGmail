module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/*.test.ts'],
  // Pocos workers: cada uno carga su propio runtime y los tipos de googleapis.
  maxWorkers: 2,
  transform: {
    // Solo transpila; la revisión de tipos ya la hace `pnpm run build` (tsc).
    '^.+\\.tsx?$': ['ts-jest', { diagnostics: false, isolatedModules: true }],
  },
  moduleNameMapper: {
    // Map .js imports (required by tsconfig NodeNext) back to .ts files for Jest/ts-jest
    '^(\\..*)\\.js$': '$1',
  },
};
