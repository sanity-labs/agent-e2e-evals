# Contributing

This guide covers the local workflow for adding in new models/harnesses, updating the eval suite, and working with results.
It's primarily intended for Sanity team members, but external contributions are more than welcome!

## Project information

We use the [@vercel/agent-eval framework](https://github.com/vercel-labs/agent-eval) to define & run our evals.

Here's some terminology you'll see used throughout @vercel/agent-eval and this project:

- Model - the LLM that's using the agent harness (ex. Claude Haiku 5.5)
- Harness - the wrapper around the raw model which exposes tools, prompting, etc. for performing tasks (Claude Code for Claude models, Codex for OpenAI models, and OpenCode for other models or cross-model comparisons)
- Agent - the combination of a model and harness (ex. OpenCode + GPT-5.6 Terra)
- Eval - a task we give an agent to measure overall coding capability
  - Each eval includes a prompt, a test suite for grading, and any additional project files to use in the task
  - These live in `./evals/`
- Experiment - the configuration used when we run our eval suite
  - These live in `./experiments/` and include the harness, model, and other parameters for actually running the evals
  - We define a separate experiment for each variant (baseline or skills)
- Results - the raw outputs from @vercel/agent-eval of each experiment which can be used to determine how well each experiment performed on the evals
  - Each batch is stored in `./results/<runId>/` locally
- Results summary - a JSON representation of the eval results, the format itself is defined in `./published/` and `scripts/export-results.ts`

## Dev tools

1. Install [mise](https://mise.jdx.dev/), then clone the repo and run `mise trust` + `mise install` (Node 24, pnpm 11)
2. Run `pnpm install`
3. Before opening a PR, run `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm knip` and `pnpm format` (CI runs the same checks)

## Working with real Sanity projects

Most evals never call Sanity. Graders run separately from the agent. Several use local stand-ins for the Sanity query API and hidden test data, including fixed cases. We audit transcripts and changed files; public graders can be learned, so a task that leaks needs a new version. A few live tasks (the getting-started scaffold) create real projects on the Sanity staging instance, authenticated with the `SANITY_AUTH_TOKEN` staging token.

The runner never deletes projects. Before and after each batch it saves the list of staging projects the token can see, and names the ones first seen during the batch, for someone to review and delete by hand. With a shared token and other work going on, "first seen during the batch" does not prove the batch created them.

Prefer evals that don't need Sanity APIs.

## Running evals

We run native harnesses where available: Claude Code for Claude models and Codex for OpenAI models (via `experiments/lib/native.ts`), and OpenCode (via `experiments/lib/openrouter.ts`) for models without a native lane or for cross-model OpenCode comparisons. Every lane bills the same OpenRouter key. Experiments live in `experiments/`: one file per model, plus variants such as `-skills`, which installs Sanity's agent skills.

Run a batch with `scripts/run.ts`:

```sh
node scripts/run.ts --key-file ~/.openrouter-key --evals sanity-typegen --runs 3 --concurrency 2 --cap 5 experiments/claude-haiku-5.5.ts
```

- `--key-file` is a file holding an OpenRouter key. The key is in the agent's environment, so use a separate key with a spend limit for each batch.
- `--cap` is a spend threshold for the whole batch in USD. The runner checks OpenRouter usage before each attempt starts and starts no new attempts past the cap. Attempts already running finish, so the final total can exceed it. `--attempt-stop` adds a per-attempt threshold, checked the same way.
- Everything for one batch is written to `results/<runId>/`, including a single `manifest.json` that records the experiments, prompt hashes, every attempt and its cost.

Smoke-test on one eval and one cheap model before a larger batch.

### Harness CLI versions

All three harness CLIs (`@anthropic-ai/claude-code`, `@openai/codex`, and `opencode-ai`) are pinned to exact npm versions in `experiments/lib/harness-versions.ts`, so every attempt in a batch runs the same harness build.

To upgrade a harness:

1. Update its version pin in `experiments/lib/harness-versions.ts` at the start of a batch (never mid-batch).
2. Run `pnpm test`.
3. Run a key-leak check on the new version before running a paid batch to confirm the new CLI still does not write the OpenRouter key to disk inside the sandbox.

Each batch's `manifest.json` records the requested `cliPackage` per experiment and the observed `agentCliVersion` per attempt (from `@vercel/agent-eval`'s `provenance.agentCliVersion`), and the summary exporter (`scripts/export-results.ts`) reports the observed CLI versions per row in `report.json` and the summary table.

## Results

Summarise a batch with `node scripts/export-results.ts results/<runId> [report.json]`. It prints one row per model and task: attempts planned, saved and completed, passes, infrastructure failures, CLI versions, cost, tokens and time. There is no ranking.

An attempt passes only if the project's configured scripts and every check in the eval's `EVAL.ts` pass. Infrastructure failures (rate limits, sandbox faults) are never guessed. Mark one by writing the evidence in `results/<runId>/labels.json`. The starter, presentation, live-content and Functions (blueprints) evals give a label-only outcome: it stays unknown until someone labels it. The July results in `published/` were produced by the previous runner and use its scoring.
