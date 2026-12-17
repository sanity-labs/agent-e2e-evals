# Sanity Agent End-to-End Evals

This repository benchmarks AI coding agents on realistic end-to-end Sanity tasks. It compares baseline model setups against [Sanity agent skills](https://github.com/sanity-io/agent-toolkit#readme) so Sanity engineers and external developers can see what agents solve reliably and where skills help.

The suite is built on [@vercel/agent-eval](https://github.com/vercel-labs/agent-eval). Weekly results publish to the [Sanity Dashboard App](https://osyh1iet5.sanity.run/applications/agent-e2e-evals-app) and [Sanity Studio](https://agent-e2e-evals.sanity.studio).

## Weekly runs and results

Every Monday at 06:00 UTC, an automated workflow (`.github/workflows/weekly-evals.yml`) runs the 8 offline-graded tasks in `weekly-v1` across four lanes:

- Claude Haiku 5.5 + Claude Code
- Claude Sonnet 5.5 + Claude Code
- GPT-6.1 Terra + Codex
- Gemini 4 Hydrogen + OpenCode

Validated results publish to [Sanity Studio](https://agent-e2e-evals.sanity.studio) and the [Sanity Dashboard App](https://osyh1iet5.sanity.run/applications/agent-e2e-evals-app).

How results are reported:

- **Multiple fresh attempts:** Each model and task runs multiple times in fresh sandboxes.
- **Raw pass counts:** We publish raw pass counts instead of a single blended score or ranking.
- **Separate infrastructure tracking:** Infrastructure failures are tracked separately and never scored as agent failures.
- **Observed run data:** Reports include observed OpenRouter cost, token usage, wall time, and harness command-line interface (CLI) versions.

### Caveats

- Four older structural or live-project tasks (`sanity-nextjs-starter`, `sanity-presentation`, `sanity-live-content`, `sanity-blueprints`) are label-only. Their results stay `unknown` until a human labels them.
- Archived July 2026 baseline results in `published/` ([published/README.md](published/README.md)) used an earlier runner and assertion-ratio scoring. Do not compare them with current pass counts.

## How runs work

### Harnesses and routing

- **Native harnesses first:** Anthropic Claude models run on Claude Code, OpenAI models run on Codex, and other models or cross-model comparisons run on OpenCode.
- **Pinned harness versions:** Exact harness CLI versions are pinned in `experiments/lib/harness-versions.ts` for reproducibility and recorded per attempt.
- **Capped OpenRouter routing:** All lanes route through OpenRouter with budget caps (`--cap` and `--attempt-stop`).
- **Baseline vs. skills:** Experiments compare baseline setups against Sanity agent skills variants (`-skills`).

### Outcome-first grading and isolation

- **Separate verifier sandbox:** Grading runs in a fresh Docker container after the agent finishes. The agent never sees `EVAL.ts`, `evals/_helpers/`, or `docs/evals/`.
- **Offline verifier network isolation:** After installing dependencies, the verifier disconnects its external Docker network while keeping `127.0.0.1` loopback active for local Sanity HTTP stand-ins. Tasks opt out only when live network access is required, such as `sanity-nextjs-starter`.
- **Shared grader helpers:** Small, unit-tested helpers (`process.ts` and `sanity-standin.ts`) in `evals/_helpers/` upload outside the agent workspace so graders stay concise and readable.
- **Real verification:** Graders run project builds, typechecks, Sanity Studio validation, offline GROQ execution, or local HTTP stand-ins against fresh test data.
- **Strict pass bar and protected files:** An attempt passes only when required project scripts and every check in `EVAL.ts` pass. Protected fixture and config files are verified, and tampering is flagged as `unknown` rather than passed.

## Eval suites

The repository contains 17 benchmark tasks.

- **`weekly-v1` (8 offline-graded tasks run weekly):** `sanity-schema`, `sanity-singletons`, `sanity-portable-text`, `sanity-draft-preview`, `sanity-webhook`, `sanity-astro`, `sanity-appsdk-read`, `sanity-groq-cursor`.
- **Additional evals (9 tasks):** `sanity-typegen`, `sanity-groq`, `sanity-migration`, `sanity-studio-upgrade`, `sanity-blueprints`, `sanity-presentation`, `sanity-live-content`, `sanity-nextjs-starter`, `sanity-sdk-app`.

## Designing good evals

- **Outcome-focused prompts:** Describe the real developer or editor goal in `PROMPT.md` (~80–200 words) without prescribing internal Sanity APIs or grading details.
- **Behavior over syntax:** Grade real outcomes in `EVAL.ts` using builds, typechecks, Studio validation, offline GROQ, or local HTTP stand-ins. Reuse `evals/_helpers/` where helpful, keep `EVAL.ts` readable, and keep grader docs in `docs/evals/`.
- **Offline-first fixtures:** Use self-contained fixtures with pinned dependencies so grading stays repeatable without live external projects.

## Repository layout

- `evals/` — 17 benchmark tasks (each with `PROMPT.md`, a project fixture, and `EVAL.ts`) plus `evals/_helpers/` for shared verifier helpers.
- `docs/evals/` — Grader documentation kept outside `evals/` so sandboxes never copy it to the agent.
- `experiments/` — Model, harness, and `-skills` variant configs, plus pinned harness versions (`experiments/lib/harness-versions.ts`).
- `scripts/` — Batch runner (`run.ts`), summary exporter (`export-results.ts`), and Sanity publisher (`publish-sanity.ts`).
- `studio/` — [Sanity Studio](https://agent-e2e-evals.sanity.studio) schema and configuration storing weekly eval runs and results.
- `app/` — [Sanity Dashboard App](https://osyh1iet5.sanity.run/applications/agent-e2e-evals-app) built with Sanity App SDK for browsing weekly results.
- `published/` — Archived July 2026 baseline results from an earlier runner ([published/README.md](published/README.md)).
- `.github/workflows/weekly-evals.yml` — Scheduled Monday 06:00 UTC workflow that runs `weekly-v1` and publishes validated results to Sanity.

## Contributing and local development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, running batches, and upgrading pinned harness versions.

## Further reading

- [Senior SWE-bench: Task Design](https://senior-swe-bench.snorkel.ai/blog/2026-06-16-how-it-works#task-design)
- [DeepSWE: Task Construction](https://deepswe.datacurve.ai/blog/deepswe#task-construction)
