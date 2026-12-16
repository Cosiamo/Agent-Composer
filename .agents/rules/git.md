---
trigger: model_decision
description: "Git branching, canary/release promotion flow, tagging, commit message formatting, repository hygiene, verification gates, and push/merge safety rules. Load whenever creating or switching branches, staging or committing changes, cutting releases, tagging, organizing commits, or preparing pushes, merges, and pull requests."
---

# Git Workflow & Organization Rules

## Branches
- **Never commit directly to `master`, `canary`, or any `release/<RELEASE_NO>` branch.** Always make changes on a dedicated topic branch and integrate them via merge/PR (only merges and tags occur on `master`, `canary`, and `release/*`).
- **Default base branch:** Fork topic branches from **`canary`** (the single long-lived rolling integration branch), unless creating a stabilization fix / version bump off `release/<RELEASE_NO>` or a `hotfix/` off `master`.
- **Naming conventions:**
  - **Topic branches:** `<type>/<snake_case>` using lowercase letters, digits, and underscores.
    - Standard prefixes: `feature/`, `fix/`, `tooling/`, `refactor/`, `docs/`, `test/`, `chore/`, `hotfix/`.
    - Examples: `feature/antigravity_implementation`, `tooling/agent_guides`, `fix/worktree_detach`, `hotfix/startup_crash`.
  - **Integration branch:** `canary` (rolling; not version-numbered).
  - **Release branches:** `release/<MAJOR>.<MINOR>.<PATCH>` (e.g., `release/0.2.0`).
- **Single-purpose scope:** Keep each branch focused on one coherent goal. Do not mix unrelated features, refactors, or tooling changes on the same branch.
- **Check state first:** Inspect `git status`, `git branch -a`, and `git worktree list` before switching, creating, or deleting branches so active worktrees and uncommitted edits are never disturbed.

## Promotion, Releases & Hotfixes
- **Standard promotion flow:** `<topic>` → `canary` → `release/<RELEASE_NO>` → `master`
- **Cutting a release:**
  1. At feature freeze, branch `release/<RELEASE_NO>` from `canary`.
  2. Immediately branch a short-lived chore branch (e.g., `chore/bump_version_0_2_0`) from `release/<RELEASE_NO>` to update `"version"` in `package.json` (and keep `package-lock.json` in sync if modified) to `<RELEASE_NO>`, then merge it into `release/<RELEASE_NO>` (never commit directly to `release/<RELEASE_NO>`).
- **Shipping a release:**
  1. Merge `release/<RELEASE_NO>` into `master`.
  2. Tag the resulting merge commit on `master` with an annotated SemVer tag using a `v` prefix matching `package.json`'s `"version"` (e.g., `git tag -a v0.2.0 -m "Release v0.2.0"`).
  3. Back-merge `master` (or `release/<RELEASE_NO>`) into `canary` so the version bump and any release fixes stay in sync.
  4. **Retain `release/<RELEASE_NO>` branches** after merging into `master`; do not delete them.
- **Stabilization fixes (during release testing):**
  - Branch `fix/<snake_case>` from `release/<RELEASE_NO>`, merge into `release/<RELEASE_NO>`, and back-merge `release/<RELEASE_NO>` into `canary` so the fix is not lost.
- **Hotfixes (urgent fixes on `master`):**
  - Branch `hotfix/<snake_case>` from `master`, bump the patch version in `package.json`, merge into `master` with an annotated `v<MAJOR>.<MINOR>.<PATCH>` tag, then back-merge `master` into any active `release/<RELEASE_NO>` branch and into `canary`.
- **Merge strategy:**
  - Topic branches into `canary`, or `fix/` / `chore/` branches into `release/<RELEASE_NO>`: either standard merge or squash merge is acceptable.
  - Promotion and back-merge branches (`canary` → `release/<RELEASE_NO>`, `release/<RELEASE_NO>` → `master`, and back-merges into `canary` or active `release/` branches): **always preserve merge commits** (standard merge / `--no-ff`). Never squash-merge between promotion branches so Git preserves shared ancestry and avoids duplicate merge conflicts.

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
  - Deleting branches or discarding local changes (`git restore`, `git checkout --`, `git clean`) — and never delete `release/<RELEASE_NO>` branches after release
- **Never bypass hooks** (`--no-verify`) unless explicitly instructed by the user.
