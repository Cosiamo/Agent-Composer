# Agent Composer

Manage your projects, Git branches, worktrees, and **Claude Code**, **Codex**, and **Antigravity** agent tabs side by side in VS Code, with read-only context shared across all open VS Code windows.

Agent Composer does not bundle its own model. It launches the CLIs from the installed Claude Code (`anthropic.claude-code`) and Codex (`openai.chatgpt`) extensions and the Antigravity CLI (`agy`) inside editor terminal tabs.

## Features

- **Project-centric Agent View (default):** Associate the projects you want to manage in the **Agent Composer** sidebar (`Add Project…`). From any project, open an LLM agent on any local, remote, or newly created branch.
  - **Checkout by default, optional worktrees:** Selecting a branch checks it out in the project folder by default, or you can open the branch as a linked Git worktree. Each worktree appears as its own separate project in **Agent View** with independent uncommitted diff tracking and agents, while opening its **Git Branch View** displays the shared repository branches.
  - **One-line conversation topic summaries:** Each agent row displays the harness logo (with a live status dot) right beside a one-line summary of the conversation topic.
  - **Graceful close and resume:** Right-clicking a running agent and choosing **Close Agent (/exit)** sends `/exit` cleanly and leaves the agent grayed out in the list so you can click it or choose **Resume Agent** later to pick up right where you left off.
  - **Copy output & view usage:** Right-click any running or closed agent to **Copy Output** (latest assistant reply) or **View Usage** (model, token counts, context window usage, and turn stats).
  - **Uncommitted Git diff pill button:** Whenever a project or worktree has uncommitted changes (staged, unstaged, or untracked), a clickable `+added -removed` diff pill appears right on the project row. Click it to open all uncommitted changes in VS Code's multi-file diff viewer.
- **Per-project Git Branch View & Git Tree:** Click the Git branch button on any Git project in **Agent View** to open that project's **Git Branch View**, showing only that repository's **local and remote branches**, grouped cleanly into collapsible `/` folders, highlighting the active branch in green, branches checked out in worktrees in blue, and out-of-sync pull counts (`↓N`) in orange whenever a matching local branch is behind its remote. Use the **Back** button at the top of the view to return to **Agent View**, or switch to the **Git Tree** tab to inspect the repository's commit graph (commits, merges, branch/worktree/remote/tag refs, with an **All branches** / **Current branch** filter). Click any commit in **Git Tree** to expand its full message and changed files (opening VS Code's diff viewer on click), or right-click a commit to view all commit changes, create a branch from that commit, or copy its hash or message. Click or right-click a local branch to open an agent on it, check it out, open it as a worktree, detach a worktree, or pull changes when behind its remote; right-click **Remote** (or a remote folder) to fetch; click or right-click a remote branch to fetch and pull it.
  - **Dockable Working Changes panel & Push in Git Tree:** Inside **Git Tree**, right-click the **Working Changes** panel to choose its **Panel Position** (**Top**, **Bottom**, **Left**, or **Right**), and drag the divider (or resize via keyboard; position and size persist across reloads). Use file checkboxes (plus **Stage all**) to stage or unstage files (including partially staged files), click any file to view its diff, discard individual files or **Revert** selected/all uncommitted changes with confirmation, **Stash** working changes (and **Pop**, **Apply**, or **Drop** saved stashes), write a commit message (`Ctrl+Enter` / `Cmd+Enter` or **Commit**), and click **Push** in the **Git Tree** toolbar — displaying a green `↑N` badge whenever local commits are ready to push or publish to the remote.
- **Cross-window MCP context & Send Selection:** Agents receive an authenticated read-only MCP server (`agent-composer`) exposing `list_windows`, `get_window_context`, `get_selection`, and `get_diagnostics` across every open VS Code window. Highlight code in any window and press `Ctrl+Alt+A` (`Cmd+Alt+A` on macOS) or choose **Send to Agent Tab…** to paste a file/line pointer into an open agent prompt.

## Requirements

- VS Code 1.95 or newer.
- One or more of:
  - Claude Code extension (`anthropic.claude-code`)
  - Codex extension (`openai.chatgpt`)
  - Antigravity CLI (`agy`)
- `git` on your `PATH` (and `curl` on Windows 10+ for hook status delivery).

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `agentComposer.claudePath` | *(empty)* | Override path to the `claude` executable |
| `agentComposer.codexPath` | *(empty)* | Override path to the `codex` executable |
| `agentComposer.antigravityPath` | *(empty)* | Override path to the `agy` executable |
| `agentComposer.worktreesFolder` | *(empty)* | Custom parent folder for created worktrees (`<folder>/<repo>/<branch>`). When empty, creates `<repo>.worktrees/<branch>` next to the repo |

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run test:integration
npm run vsce
```
