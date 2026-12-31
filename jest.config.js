module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.test.js'],
  // Keep the project root as Jest's root: the node-module mocks in <rootDir>/__mocks__ only apply
  // when that folder is under a root (so don't run with `--roots test`). Ignore the worktree copies
  // under .claude/ instead, or their package.json and __mocks__ collide in the haste map.
  modulePathIgnorePatterns: ['<rootDir>/.claude/'],
  globalSetup: '<rootDir>/test/globalSetup.js',
  globalTeardown: '<rootDir>/test/globalTeardown.js',
  setupFilesAfterEnv: ['<rootDir>/test/jest.setup.js'],
  testTimeout: 15000
};
