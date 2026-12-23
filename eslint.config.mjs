import babelParser from '@babel/eslint-parser';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';

// Parse TypeScript syntax without coupling lint to the compiler's JavaScript API.
// Type checking stays with tsc. JSX is opt-in so .ts type assertions still parse.
function typescriptSyntax(extension, plugins) {
  return {
    files: [`**/*.${extension}`],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: { babelrc: false, configFile: false, parserOpts: { plugins } },
      },
    },
  };
}

export default defineConfig([
  { ignores: ['dist/**', '.agents/**', '.data/**', 'test-results/**', '**/*.generated.d.ts'] },
  typescriptSyntax('ts', ['typescript']),
  typescriptSyntax('tsx', ['typescript', 'jsx']),
  {
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-async-promise-executor': 'error',
      'no-cond-assign': 'error',
      'no-constant-binary-expression': 'error',
      'no-debugger': 'error',
      'no-dupe-args': 'error',
      'no-dupe-else-if': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-empty-pattern': 'error',
      'no-fallthrough': 'error',
      'no-import-assign': 'error',
      'no-self-assign': 'error',
      'no-unexpected-multiline': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-optional-chaining': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/fixtures/**/*.tsx'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'react-hooks/set-state-in-effect': 'error',
      'react-hooks/set-state-in-render': 'error',
    },
  },
]);
