#!/usr/bin/env node
/**
 * Build a verified publish bundle from a scripts/run.ts batch, export sanitized
 * public diagnostics, or publish a bundle atomically into Sanity.
 *
 *   node scripts/publish-sanity.ts prepare --run-dir DIR --out FILE --suite weekly-v1|smoke --trigger schedule|manual [--workflow-url URL]
 *   node scripts/publish-sanity.ts diagnostics --run-dir DIR --out-dir DIR
 *   node scripts/publish-sanity.ts publish --bundle FILE [--project-id ID] [--dataset NAME] [--dry-run]
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readTranscript, totalTokens } from './export-results.ts';
import {
  assertNoSecrets,
  assertWithinRoot,
  byId,
  check,
  DEFAULT_DATASET,
  DEFAULT_PROJECT_ID,
  HARNESS_CATALOG,
  isFiniteNonNeg,
  isNonEmpty,
  makeAttemptDocId,
  makeHarnessId,
  makeModelId,
  makeRunDocId,
  makeTaskId,
  MODEL_CATALOG,
  normalizeModelId,
  OUTCOME_REASONS,
  REPO_URL,
  resolveAttemptRunDir,
  SAFE_DOC_ID_RE,
  SHA256_HEX_RE,
  TASK_CATALOG,
  WEEKLY_V1_EXPERIMENTS,
  WEEKLY_V1_TASK_IDS,
} from './publish-sanity/catalog.ts';
import { classifyAttemptForPublish, type AttemptResultJson } from './publish-sanity/classify.ts';
import { loadManifest, writeSanitizedDiagnostics, type Manifest } from './publish-sanity/diagnostics.ts';
import { buildSanityTransaction, publishBundleToSanity } from './publish-sanity/sanity-client.ts';
import {
  validatePublishBundle,
  type PublishBundle,
  type SuiteName,
  type TriggerName,
} from './publish-sanity/schema.ts';

export {
  assertNoSecrets,
  buildSanityTransaction,
  classifyAttemptForPublish,
  OUTCOME_REASONS,
  publishBundleToSanity,
  SAFE_DOC_ID_RE,
  validatePublishBundle,
  WEEKLY_V1_EXPERIMENTS,
  WEEKLY_V1_TASK_IDS,
  writeSanitizedDiagnostics,
  type PublishBundle,
};

function readAttemptArtifacts(
  batchDir: string,
  rootReal: string,
  runId: string,
  outputDir: string | undefined,
  evalName: string,
) {
  if (!outputDir) {
    return {
      result: undefined,
      evalTxt: undefined,
      transcript: { tokens: null, skillUsed: null },
      transcriptHasBytes: false,
    };
  }
  const runDir = resolveAttemptRunDir(batchDir, runId, outputDir, evalName);
  const readSafe = (filePath: string) => {
    if (!existsSync(filePath)) return undefined;
    assertWithinRoot(rootReal, filePath);
    return readFileSync(filePath, 'utf8');
  };
  const resultRaw = readSafe(join(runDir, 'result.json'));
  const evalTxt = readSafe(join(runDir, 'outputs', 'eval.txt'));
  const transcriptPath = join(runDir, 'transcript-raw.jsonl');
  const transcriptExists = existsSync(transcriptPath);
  if (transcriptExists) assertWithinRoot(rootReal, transcriptPath);
  return {
    result: resultRaw ? (JSON.parse(resultRaw) as AttemptResultJson) : undefined,
    evalTxt,
    transcript: transcriptExists ? readTranscript(runDir) : { tokens: null, skillUsed: null },
    transcriptHasBytes: transcriptExists && statSync(transcriptPath).size > 0,
  };
}

export function preparePublishBundle(options: {
  runDir: string;
  suite: SuiteName;
  trigger: TriggerName;
  workflowRunUrl?: string;
  env?: NodeJS.ProcessEnv;
}): PublishBundle {
  const { runDir, suite, trigger, workflowRunUrl, env = process.env } = options;
  const { batchDir, rootReal, manifest } = loadManifest(runDir);
  check(manifest.gitDirty === false, 'Refusing to publish: manifest.gitDirty is not false');
  check(manifest.stopped === null, `Refusing to publish truncated batch: manifest.stopped = "${manifest.stopped}"`);
  const { openRouterUsageAtStart: usageStart, openRouterUsageAtEnd: usageEnd } = manifest;
  check(
    typeof usageStart === 'number' &&
      Number.isFinite(usageStart) &&
      typeof usageEnd === 'number' &&
      Number.isFinite(usageEnd),
    'Refusing to publish: OpenRouter start/end usage is missing or non-finite',
  );
  const evalNames = manifest.evals ?? [];
  const runsPerEval = manifest.runsPerEval ?? 0;
  check(
    evalNames.length > 0 && manifest.experiments.length > 0 && Number.isInteger(runsPerEval) && runsPerEval >= 1,
    'Manifest missing evals, experiments, or runsPerEval',
  );

  const runDocId = makeRunDocId(manifest.runId);
  const experimentByName = new Map<string, Manifest['experiments'][number]>();
  const expectedCells = new Set<string>();
  for (const exp of manifest.experiments) {
    check(!experimentByName.has(exp.name), `Duplicate experiment "${exp.name}"`);
    check(exp.sandbox === 'docker', `Experiment "${exp.name}" sandbox "${String(exp.sandbox)}" !== "docker"`);
    experimentByName.set(exp.name, exp);
    for (const ev of evalNames) {
      for (let num = 1; num <= runsPerEval; num++) expectedCells.add(`${exp.name}/${ev}/${num}`);
    }
  }

  const taskDocs = new Map<string, PublishBundle['tasks'][number]>();
  const modelDocs = new Map<string, PublishBundle['models'][number]>();
  const harnessDocs = new Map<string, PublishBundle['harnesses'][number]>();
  const attemptDocs: PublishBundle['attempts'] = [];
  const seenCells = new Set<string>();
  const blockingIssues: string[] = [];
  let passCount = 0;
  let agentFailCount = 0;
  let infraFailCount = 0;
  let anySkillsInstalled = false;

  for (const attempt of manifest.attempts) {
    const cellKey = `${attempt.experiment}/${attempt.eval}/${attempt.run}`;
    const invCount = Array.isArray(attempt.invocations) ? attempt.invocations.length : -1;
    const preErr =
      (seenCells.has(cellKey) && 'duplicate attempt') ||
      (!expectedCells.has(cellKey) && 'unexpected attempt') ||
      (attempt.skipped && `skipped (${attempt.skipped})`) ||
      (!(attempt.eval in TASK_CATALOG) && 'eval not allowed') ||
      (invCount > 1 && `expected 1 invocation (no silent retries), got ${invCount}`) ||
      (invCount === 0 && !attempt.error && 'expected 1 invocation, got 0 without attempt error') ||
      (invCount < 0 && 'missing invocations array') ||
      ((!attempt.promptSha256 || !SHA256_HEX_RE.test(attempt.promptSha256)) && 'invalid promptSha256');
    seenCells.add(cellKey);
    if (preErr) {
      blockingIssues.push(`${cellKey}: ${preErr}`);
      continue;
    }

    let artifacts: ReturnType<typeof readAttemptArtifacts>;
    try {
      artifacts = readAttemptArtifacts(batchDir, rootReal, manifest.runId, attempt.outputDir, attempt.eval);
    } catch (error) {
      blockingIssues.push(`${cellKey}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const { result, evalTxt, transcript, transcriptHasBytes } = artifacts;
    const testsRan = evalTxt !== undefined && evalTxt.trim().length > 0;
    const verErr =
      (invCount === 0 && (result !== undefined || testsRan) && '0 invocations but saved artifacts exist') ||
      (invCount === 1 && result === undefined && 'missing result.json') ||
      (result?.verifier !== undefined &&
        result.verifier !== 'separate' &&
        `verifier "${String(result.verifier)}" !== "separate"`) ||
      (result?.provenance?.sandboxBackend !== undefined &&
        result.provenance.sandboxBackend !== 'docker' &&
        `sandboxBackend "${String(result.provenance.sandboxBackend)}" !== "docker"`) ||
      ((result?.status === 'passed' || testsRan) &&
        (result?.verifier !== 'separate' || result?.provenance?.sandboxBackend !== 'docker') &&
        'graded attempt missing verifier="separate" or sandboxBackend="docker"');
    if (verErr) {
      blockingIssues.push(`${cellKey}: ${verErr}`);
      continue;
    }

    const expMeta = experimentByName.get(attempt.experiment)!;
    const invocation = attempt.invocations[0];
    const cls = classifyAttemptForPublish({
      result,
      attemptError: attempt.error,
      invocationError: invocation?.error,
      evalTxt,
      transcriptHasBytes,
    });
    const modelId = normalizeModelId(expMeta.model);
    const modelMeta = MODEL_CATALOG[modelId];
    const harnessMeta = HARNESS_CATALOG[expMeta.agent];
    if (cls.outcome === 'unknown' || !modelMeta || !harnessMeta) {
      blockingIssues.push(
        `${cellKey}: ${cls.outcome === 'unknown' ? `unknown (${cls.reason})` : !modelMeta ? `unknown model "${modelId}"` : `unknown harness "${expMeta.agent}"`}`,
      );
      continue;
    }

    if (cls.outcome === 'pass') passCount++;
    else if (cls.outcome === 'agent') agentFailCount++;
    else infraFailCount++;

    const taskDocId = makeTaskId(attempt.eval);
    const [title, category, description] = TASK_CATALOG[attempt.eval]!;
    if (!taskDocs.has(taskDocId)) {
      taskDocs.set(taskDocId, {
        _id: taskDocId,
        _type: 'evalTask',
        taskId: attempt.eval,
        title,
        description,
        category,
        active: true,
        sourceUrl: `${REPO_URL}/tree/main/evals/${attempt.eval}`,
      });
    }
    const modelDocId = makeModelId(modelId);
    if (!modelDocs.has(modelDocId)) {
      modelDocs.set(modelDocId, {
        _id: modelDocId,
        _type: 'evalModel',
        modelId,
        displayName: modelMeta[0],
        provider: modelMeta[1],
        active: true,
      });
    }
    const harnessDocId = makeHarnessId(expMeta.agent);
    if (!harnessDocs.has(harnessDocId)) {
      harnessDocs.set(harnessDocId, {
        _id: harnessDocId,
        _type: 'evalHarness',
        harnessId: expMeta.agent,
        displayName: harnessMeta[1],
        description: harnessMeta[2],
      });
    }

    const skillsInstalled = attempt.experiment.endsWith('-skills');
    if (skillsInstalled) anySkillsInstalled = true;
    const tokens = totalTokens(result?.usage) ?? transcript.tokens;
    const durationSeconds = isFiniteNonNeg(invocation?.seconds) ? Number(invocation.seconds.toFixed(2)) : undefined;
    const estimatedCostUsd = isFiniteNonNeg(invocation?.costUsd) ? Number(invocation.costUsd.toFixed(6)) : undefined;
    const agentCliVersion = isNonEmpty(result?.provenance?.agentCliVersion)
      ? result.provenance.agentCliVersion.trim()
      : undefined;

    attemptDocs.push({
      _id: makeAttemptDocId(manifest.runId, attempt.experiment, attempt.eval, attempt.run),
      _type: 'evalAttempt',
      run: { _type: 'reference', _ref: runDocId },
      task: { _type: 'reference', _ref: taskDocId },
      model: { _type: 'reference', _ref: modelDocId },
      harness: { _type: 'reference', _ref: harnessDocId },
      experimentName: attempt.experiment,
      attemptNumber: attempt.run,
      outcome: cls.outcome,
      outcomeReason: cls.reason,
      promptSha256: attempt.promptSha256!,
      ...(agentCliVersion !== undefined ? { agentCliVersion } : {}),
      verifier: 'separate',
      skillsInstalled,
      ...(transcript.skillUsed !== null ? { skillUsed: transcript.skillUsed } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(tokens !== null && Number.isFinite(tokens) && tokens >= 0 ? { totalTokens: Math.round(tokens) } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    });
  }

  for (const cell of expectedCells) {
    if (!seenCells.has(cell)) blockingIssues.push(`${cell}: missing planned attempt`);
  }
  check(
    blockingIssues.length === 0,
    `Publish gate blocked (${blockingIssues.length} issue(s)):\n- ${blockingIssues.join('\n- ')}`,
  );

  const bundle: PublishBundle = {
    schemaVersion: 1,
    tasks: [...taskDocs.values()].sort(byId),
    models: [...modelDocs.values()].sort(byId),
    harnesses: [...harnessDocs.values()].sort(byId),
    run: {
      _id: runDocId,
      _type: 'evalRun',
      runId: manifest.runId,
      suite,
      trigger,
      startedAt: manifest.startedAt,
      endedAt: manifest.endedAt,
      gitCommit: manifest.gitCommit,
      agentEvalVersion: manifest.agentEvalVersion,
      ...(anySkillsInstalled && manifest.skillsRef ? { skillsRef: manifest.skillsRef } : {}),
      runsPerTask: runsPerEval,
      ...(workflowRunUrl ? { workflowRunUrl } : {}),
      openRouterUsageDeltaUsd: Number((usageEnd - usageStart).toFixed(6)),
      plannedCount: expectedCells.size,
      completedCount: attemptDocs.length,
      passCount,
      agentFailCount,
      infraFailCount,
      gradedCount: passCount + agentFailCount,
    },
    attempts: attemptDocs.sort(byId),
  };
  validatePublishBundle(bundle, env);
  return bundle;
}

const USAGE =
  'Usage:\n  node scripts/publish-sanity.ts prepare --run-dir DIR --out FILE --suite weekly-v1|smoke --trigger schedule|manual [--workflow-url URL]\n  node scripts/publish-sanity.ts diagnostics --run-dir DIR --out-dir DIR\n  node scripts/publish-sanity.ts publish --bundle FILE [--project-id ID] [--dataset NAME] [--dry-run]';

async function main(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'prepare') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'run-dir': { type: 'string' },
        out: { type: 'string' },
        suite: { type: 'string', default: 'weekly-v1' },
        trigger: { type: 'string', default: 'manual' },
        'workflow-url': { type: 'string' },
      },
    });
    check(values['run-dir'] && values.out, USAGE);
    check(values.suite === 'weekly-v1' || values.suite === 'smoke', `Invalid --suite: ${values.suite}`);
    check(values.trigger === 'schedule' || values.trigger === 'manual', `Invalid --trigger: ${values.trigger}`);
    const bundle = preparePublishBundle({
      runDir: values['run-dir'],
      suite: values.suite,
      trigger: values.trigger,
      ...(values['workflow-url'] ? { workflowRunUrl: values['workflow-url'] } : {}),
    });
    writeFileSync(resolve(values.out), `${JSON.stringify(bundle, null, 2)}\n`);
    console.log(
      `Prepared ${bundle.run._id} (${bundle.run.suite}): ${bundle.run.passCount}/${bundle.run.gradedCount} passed, ${bundle.run.infraFailCount} infra, $${bundle.run.openRouterUsageDeltaUsd.toFixed(4)} -> ${values.out}`,
    );
    return;
  }
  if (subcommand === 'diagnostics') {
    const { values } = parseArgs({
      args: rest,
      options: { 'run-dir': { type: 'string' }, 'out-dir': { type: 'string' } },
    });
    check(values['run-dir'] && values['out-dir'], USAGE);
    const { evalTxtCount } = writeSanitizedDiagnostics(values['run-dir'], values['out-dir']);
    console.log(`Wrote sanitized diagnostics (${evalTxtCount} eval.txt file(s)) -> ${values['out-dir']}`);
    return;
  }
  if (subcommand === 'publish') {
    const { values } = parseArgs({
      args: rest,
      options: {
        bundle: { type: 'string' },
        'project-id': { type: 'string', default: DEFAULT_PROJECT_ID },
        dataset: { type: 'string', default: DEFAULT_DATASET },
        'dry-run': { type: 'boolean', default: false },
      },
    });
    check(values.bundle, USAGE);
    const bundle = JSON.parse(readFileSync(resolve(values.bundle), 'utf8')) as PublishBundle;
    const res = await publishBundleToSanity({
      bundle,
      projectId: values['project-id'],
      dataset: values.dataset,
      ...(process.env.SANITY_EVALS_WRITE_TOKEN ? { token: process.env.SANITY_EVALS_WRITE_TOKEN } : {}),
      dryRun: values['dry-run'],
    });
    console.log(
      `${res.dryRun ? '[DRY RUN] Validated' : res.alreadyCommitted ? 'Already committed' : 'Published'} ${bundle.run._id} (${res.mutationCount} mutations, ${res.payloadBytes} bytes, tx=${res.transactionId}) to ${values['project-id']}/${values.dataset}`,
    );
    return;
  }
  throw new Error(USAGE);
}

if (import.meta.main) await main(process.argv.slice(2));
