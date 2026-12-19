---
trigger: model_decision
description: "Git branching, canary/release promotion flow, tagging, commit message formatting, repository hygiene, verification gates, and push/merge safety rules. Load whenever creating or switching branches, staging or committing changes, cutting releases, tagging, organizing commits, or preparing pushes, merges, and pull requests."
---

# Git Workflow & Organization Rules

## Branches
- **Never commit directly to `master`, `canary`, or any `release/<MAJOR>.<MINOR>` branch.** Always make changes on a dedicated topic branch and integrate them via merge/PR (only merges and tags occur on `master`, `canary`, and `release/*`).
- **Default base branch:** Fork topic branches from **`canary`** (the single long-lived rolling integration branch), unless creating a stabilization fix, urgent production fix, backport fix, or version/archive chore off `release/<MAJOR>.<MINOR>`.
- **Naming conventions:**
  - **Topic branches:** `<type>/<snake_case>` using lowercase letters, digits, and underscores.
    - Standard prefixes: `feature/`, `fix/`, `tooling/`, `refactor/`, `docs/`, `test/`, `chore/`.
    - Examples: `feature/antigravity_implementation`, `tooling/agent_guides`, `fix/worktree_detach`, `chore/bump_version_0_2_0`.
  - **Integration branch:** `canary` (rolling; not version-numbered).
  - **Release branches:** `release/<MAJOR>.<MINOR>` (e.g., `release/0.2`), retained while their major line is active; after the next major release ships, retire earlier minor branches of the previous major line and keep only its final `release/<MAJOR>.<lastMINOR>` branch.
- **Single-purpose scope:** Keep each branch focused on one coherent goal. Do not mix unrelated features, refactors, or tooling changes on the same branch.
- **Check state first:** Inspect `git status`, `git branch -a`, and `git worktree list` before switching, creating, or deleting branches so active worktrees and uncommitted edits are never disturbed.

## Promotion & Releases
- **Standard promotion flow:** `<topic>` → `canary` → `release/<MAJOR>.<MINOR>` → `master`
- **Releases (major, minor & active-line patches — `<MAJOR>.<MINOR>.<PATCH>`):**
  1. At feature freeze for a new minor/major line, fork `release/<MAJOR>.<MINOR>` from `canary`.
  2. Branch a short-lived `chore/` (e.g., `chore/bump_version_0_2_0`) or `fix/` branch from `release/<MAJOR>.<MINOR>` to bump `"version"` in `package.json` and `package-lock.json` to `<MAJOR>.<MINOR>.<PATCH>` (strictly higher than `master`'s version), and merge it via PR into `release/<MAJOR>.<MINOR>` (never commit directly to `release/<MAJOR>.<MINOR>`).
  3. Merge `release/<MAJOR>.<MINOR>` into `master` preserving merge commits (`--no-ff`) so `master` always has the latest stable code.
  4. Tag the merged tip commit on `release/<MAJOR>.<MINOR>` with an annotated SemVer tag matching `package.json`'s `"version"` (e.g., `git tag -a v0.2.0 release/0.2 -m "Release v0.2.0"` or `git tag -a v3.0.0 release/3.0 -m "Release v3.0.0"`). Because `release/<MAJOR>.<MINOR>` is merged into `master` with `--no-ff`, both `release/<MAJOR>.<MINOR>` and `master` inherit the tag.
  5. Back-merge `master` (or `release/<MAJOR>.<MINOR>`) into `canary` (`--no-ff`) so the version bump, release fixes, and tag ancestry stay in sync.
- **Stabilization & urgent fixes on the active release line (while `release/<MAJOR>.<MINOR>` is the current release line on `master`):**
  - Branch `fix/<snake_case>` from `release/<MAJOR>.<MINOR>`, merge into `release/<MAJOR>.<MINOR>` via PR, bump the patch version (`<MAJOR>.<MINOR>.<PATCH>`) in `package.json` and `package-lock.json` via PR when shipping a patch, merge `release/<MAJOR>.<MINOR>` into `master` (`--no-ff`), create the annotated `v<MAJOR>.<MINOR>.<PATCH>` tag on `release/<MAJOR>.<MINOR>`, and back-merge `master` into `canary` (`--no-ff`).
- **Older-line backport patches (once a newer minor/major line is on `master`):**
  - Merge `fix/<snake_case>` and a patch version bump (`package.json` and `package-lock.json` set to `<MAJOR>.<MINOR>.<PATCH>`) into `release/<MAJOR>.<MINOR>` via PR, then create the annotated `v<MAJOR>.<MINOR>.<PATCH>` tag directly on `release/<MAJOR>.<MINOR>`.
  - **Do not merge older `release/<MAJOR>.<MINOR>` branches over a newer `master`.** Cherry-pick the fix onto a `fix/<snake_case>` branch off `canary` if it is also needed on the main development line.
- **Retiring older release branches on a major version bump:**
  - Retain all `release/<MAJOR>.<MINOR>` branches for the current major line while it is active.
  - Once the next major release ships (`<MAJOR+1>.0.0` on `release/<MAJOR+1>.0` merged into `master`), delete the earlier minor branches for the previous major line (`release/<MAJOR>.0`, `release/<MAJOR>.1`, …) with explicit user confirmation, keeping only the final minor branch (`release/<MAJOR>.<lastMINOR>`) as the archive branch for that major series.
  - All previous `v<MAJOR>.*` annotated tags remain preserved in Git, and all active-line tags are already ancestors of `release/<MAJOR>.<lastMINOR>`. If an earlier minor branch has unmerged backport commits that should also appear in `release/<MAJOR>.<lastMINOR>`'s log, link its history first without modifying files (`chore/` branch off `release/<MAJOR>.<lastMINOR>` with `git merge -s ours release/<MAJOR>.<olderMINOR>`, merged via PR with `--no-ff`) before deleting the older branch.
- **Merge strategy:**
  - Topic branches into `canary`, or `fix/` / `chore/` branches into `release/<MAJOR>.<MINOR>`: either standard merge or squash merge is acceptable (except a `chore/` branch carrying a `-s ours` archive merge, which must preserve merge commits via `--no-ff`).
  - Promotion and back-merge branches (`canary` → `release/<MAJOR>.<MINOR>`, `release/<MAJOR>.<MINOR>` → `master`, and back-merges into `canary`): **always preserve merge commits** (standard merge / `--no-ff`). Never squash-merge between promotion branches so Git preserves shared ancestry, tag inheritance, and avoids duplicate merge conflicts.

## Commits
- **Message format:**
  - **Subject line:** Use a subsystem/scope prefix in `<Scope>: <Summary>` format — a capitalized short area name followed by `: ` and a capitalized, concise summary (aim for ≤ 72 characters total, no trailing period), matching the repository's present-tense style (e.g., `Git tree: Adds Working Changes panel`, `Sessions: Discovers Antigravity CLI transcripts`, `Git rules: Requires subsystem commit prefixes`). Merge, back-merge, and revert commits (`Merge ...`, `Back-merge ...`, `Revert ...`) do not require a scope prefix.
  - **Scopes:** Prefer a consistent short area name for common subsystems (`Agent view`, `Git view`, `Git tree`, `Sessions`, `MCP`, `Git`, `CI`, `Docs`, `Release`, `Git rules`), or use another concise area name when a change falls outside these.
  - **Body:** Blank line followed by 1–2 brief paragraphs explaining *what* changed, *why*, and any notable behavior, documentation, or test coverage updates.
- **Atomic commits:** Keep each commit scoped to one logical change. Do not bundle unrelated edits into a single commit.
- **Explicit staging:** Stage files deliberately by path (`git add <paths>`) and review `git status` and `git diff --staged` before committing; avoid blanket `git add -A` or `git add .` that could pick up stray or unrelated files.

## Repository Organization & Hygiene
- **Keep generated and local artifacts untracked:** Never commit build outputs, compiled tests, dependencies, packaged extensions, or local tool scratch directories (`dist/`, `out/`, `node_modules/`, `*.vsix`, `.vscode-test/`, `.superpowers/`).
- **Respect existing layout:** Place source code under `src/` (`core/`, `server/`, `vscode/`), unit tests under `test/unit/`, VS Code integration tests under `test/integration/`, design/plan docs under `docs/`, and Antigravity rules/skills under `.agents/`.

## Verification Before Commit & PR
- **Before committing code changes:** Run `npm run typecheck` and `npm test` and confirm both pass. (Pure documentation or rule-only commits do not need a test run; state what was verified.)
- **Before opening or merging a pull request (with code changes):** Also run `npm run build` and `npm run test:integration` and confirm the integration test suite passes.

## Approval & Safety Guardrails
- **Require explicit user confirmation before:**
  - Pushing branches or tags to any remote (`git push`, `git push --tags`)
  - Creating release tags (`git tag`)
  - Merging branches or opening/merging pull requests
  - Rewriting history (`git commit --amend`, `git rebase`, `git reset --hard`, `git push --force` / `--force-with-lease`)
  - Deleting branches or discarding local changes (`git restore`, `git checkout --`, `git clean`) — retain active `release/<MAJOR>.<MINOR>` branches and the final `release/<MAJOR>.<lastMINOR>` branch of each past major line
- **Never bypass hooks** (`--no-verify`) unless explicitly instructed by the user.
