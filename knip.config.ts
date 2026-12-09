import type { KnipConfig } from 'knip';

const config: KnipConfig = {
  entry: [
    // Experiment configs loaded by agent-eval
    'experiments/*.ts',

    // Eval test files discovered by agent-eval
    'evals/*/EVAL.ts',

    // Shared eval helpers uploaded into the verifier alongside EVAL.ts
    'evals/_helpers/*.ts',
    'evals/_helpers/*.mjs',
  ],
  // Make sure eval fixtures and the standalone app/ package aren't considered part of the root project
  project: [
    'experiments/**/*.ts',
    'scripts/**/*.ts',
    'evals/_helpers/**/*.ts',
    'evals/_helpers/**/*.mjs',
    'evals/*/EVAL.ts',
    '*.ts',
  ],
  ignore: ['app/**'],
};

export default config;
