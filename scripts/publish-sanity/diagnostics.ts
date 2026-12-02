import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { assertWithinRoot, check, resolveAttemptRunDir } from './catalog.ts';

interface ManifestAttempt {
  experiment: string;
  eval: string;
  run: number;
  promptSha256?: string;
  invocations: Array<{ status: string; seconds: number; costUsd?: number; error?: string }>;
  outputDir?: string;
  skipped?: string;
  error?: string;
}

export interface Manifest {
  runId: string;
  gitCommit: string;
  gitDirty: boolean;
  skillsRef?: string;
  agentEvalVersion: string;
  evals?: string[];
  runsPerEval?: number;
  experiments: Array<{ name: string; agent: string; model: string; sandbox?: string }>;
  attempts: ManifestAttempt[];
  openRouterUsageAtStart: number | null;
  openRouterUsageAtEnd: number | null;
  stopped: string | null;
  startedAt: string;
  endedAt: string;
  stagingProjectsError?: string;
}

export function loadManifest(runDir: string): { batchDir: string; rootReal: string; manifest: Manifest } {
  const batchDir = resolve(runDir);
  check(existsSync(batchDir), `Run directory does not exist: ${batchDir}`);
  const rootReal = realpathSync(batchDir);
  const manifestPath = join(batchDir, 'manifest.json');
  check(existsSync(manifestPath), `Missing manifest.json in ${batchDir}`);
  assertWithinRoot(rootReal, manifestPath);
  return { batchDir, rootReal, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest };
}

/** Copies allowlisted manifest.json, report.json, and regular-file outputs/eval.txt for public workflow artifacts. */
export function writeSanitizedDiagnostics(runDir: string, outDir: string): { evalTxtCount: number } {
  const { batchDir, rootReal, manifest } = loadManifest(runDir);
  const destDir = resolve(outDir);
  mkdirSync(destDir, { recursive: true });
  const REDACTED = '[redacted in public artifact]';

  const sanitizedManifest = {
    runId: manifest.runId,
    gitCommit: manifest.gitCommit,
    gitDirty: manifest.gitDirty,
    ...(manifest.skillsRef !== undefined ? { skillsRef: manifest.skillsRef } : {}),
    agentEvalVersion: manifest.agentEvalVersion,
    ...(manifest.evals !== undefined ? { evals: manifest.evals } : {}),
    ...(manifest.runsPerEval !== undefined ? { runsPerEval: manifest.runsPerEval } : {}),
    experiments: (manifest.experiments ?? []).map(({ name, agent, model, sandbox }) => ({
      name,
      agent,
      model,
      ...(sandbox !== undefined ? { sandbox } : {}),
    })),
    openRouterUsageAtStart: manifest.openRouterUsageAtStart,
    openRouterUsageAtEnd: manifest.openRouterUsageAtEnd,
    stopped: manifest.stopped !== null && manifest.stopped !== undefined ? REDACTED : null,
    startedAt: manifest.startedAt,
    endedAt: manifest.endedAt,
    ...(manifest.stagingProjectsError !== undefined ? { stagingProjectsError: REDACTED } : {}),
    attempts: (manifest.attempts ?? []).map((att) => ({
      experiment: att.experiment,
      eval: att.eval,
      run: att.run,
      ...(att.promptSha256 !== undefined ? { promptSha256: att.promptSha256 } : {}),
      ...(att.outputDir !== undefined ? { outputDir: att.outputDir } : {}),
      ...(att.skipped !== undefined ? { skipped: REDACTED } : {}),
      ...(att.error !== undefined ? { error: REDACTED } : {}),
      invocations: (att.invocations ?? []).map((inv) => ({
        status: inv.status,
        seconds: inv.seconds,
        ...(inv.costUsd !== undefined ? { costUsd: inv.costUsd } : {}),
        ...(inv.error !== undefined ? { error: REDACTED } : {}),
      })),
    })),
  };
  writeFileSync(join(destDir, 'manifest.json'), `${JSON.stringify(sanitizedManifest, null, 2)}\n`);

  const reportPath = join(batchDir, 'report.json');
  if (existsSync(reportPath) && lstatSync(reportPath).isFile()) {
    assertWithinRoot(rootReal, reportPath);
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    const rawRows = Array.isArray(report.rows) ? (report.rows as Array<Record<string, unknown>>) : [];
    const rawAttempts = Array.isArray(report.attempts) ? (report.attempts as Array<Record<string, unknown>>) : [];
    const sanitizedReport = {
      runId: report.runId,
      gitCommit: report.gitCommit,
      gitDirty: report.gitDirty,
      agentEvalVersion: report.agentEvalVersion,
      experiments: sanitizedManifest.experiments,
      stopped: report.stopped !== null && report.stopped !== undefined ? REDACTED : null,
      skipped: report.skipped,
      incomplete: report.incomplete,
      valid: report.valid,
      openRouterUsageDeltaUsd: report.openRouterUsageDeltaUsd,
      rows: rawRows.map((row) => ({
        group: row.group,
        planned: row.planned,
        saved: row.saved,
        completed: row.completed,
        pass: row.pass,
        graded: row.graded,
        wilson95: row.wilson95,
        agent: row.agent,
        infra: row.infra,
        infraFailures: Array.isArray(row.infraFailures)
          ? (row.infraFailures as Array<{ run?: unknown }>).map(({ run }) => ({ run }))
          : [],
        unknown: row.unknown,
        meanSeconds: row.meanSeconds,
        meanOpenCodeEstUsd: row.meanOpenCodeEstUsd,
        meanTokens: row.meanTokens,
        costUsd: row.costUsd,
        tokens: row.tokens,
        seconds: row.seconds,
        skillsInstalled: row.skillsInstalled,
        skillUsed: row.skillUsed,
        skillUsedKnown: row.skillUsedKnown,
        filesCaptured: row.filesCaptured,
        retriedAttempts: row.retriedAttempts,
      })),
      attempts: rawAttempts.map((att) => ({
        experiment: att.experiment,
        eval: att.eval,
        run: att.run,
        outcome: att.outcome,
        invocations: att.invocations,
        seconds: att.seconds,
        tokens: att.tokens,
        openCodeEstUsd: att.openCodeEstUsd,
        skillUsed: att.skillUsed,
        filesCaptured: att.filesCaptured,
      })),
    };
    writeFileSync(join(destDir, 'report.json'), `${JSON.stringify(sanitizedReport, null, 2)}\n`);
  }

  let evalTxtCount = 0;
  for (const att of manifest.attempts ?? []) {
    if (!att.outputDir) continue;
    try {
      const evalPath = join(
        resolveAttemptRunDir(batchDir, manifest.runId, att.outputDir, att.eval),
        'outputs',
        'eval.txt',
      );
      if (!existsSync(evalPath) || !lstatSync(evalPath).isFile()) continue;
      assertWithinRoot(rootReal, evalPath);
      const target = join(destDir, relative(batchDir, evalPath));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(evalPath, target);
      evalTxtCount++;
    } catch {
      /* skip malformed/escaping paths */
    }
  }
  return { evalTxtCount };
}
