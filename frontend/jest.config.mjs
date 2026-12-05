// jest.config.mjs
import nextJest from 'next/jest.js';

const createJestConfig = nextJest({
  // Provide the path to your Next.js app to load next.config.js and .env files in your test environment
  dir: './',
});

// Add any custom config to be passed to Jest
/** @type {import('jest').Config} */
const config = {
  // Add more setup options before each test is run
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  testEnvironment: 'jest-environment-jsdom',
  // Handle ES modules in dependencies
  extensionsToTreatAsEsm: ['.ts', '.tsx'],
  transformIgnorePatterns: [
    'node_modules/(?!(react-markdown|remark-gfm|rehype-highlight|unified|bail|is-plain-obj|trough|vfile|unist-util-stringify-position|mdast-util-from-markdown|micromark|decode-named-character-reference|character-entities|mdast-util-to-string|unist-util-generated|unist-util-position|unist-util-visit|unist-util-is|unist-util-visit-parents|mdast-util-gfm|mdast-util-gfm-table|mdast-util-gfm-strikethrough|mdast-util-gfm-task-list-item|mdast-util-gfm-autolink-literal|mdast-util-gfm-footnote|hast-util-highlight|lowlight|highlight.js)/)',
  ],
};

// createJestConfig is exported this way to ensure that next/jest can load the Next.js config which is async
// next/jest prepends its own node_modules ignore patterns, so a package that ships ESM only
// (@qduc/agent-wire) has to be let through after the config is resolved.
const resolveConfig = async () => {
  const resolved = await createJestConfig(config)();
  resolved.transformIgnorePatterns = [
    ...resolved.transformIgnorePatterns.filter((pattern) => !pattern.includes('node_modules')),
    '/node_modules/(?!(@qduc/agent-wire)/)',
  ];
  return resolved;
};

export default resolveConfig;
