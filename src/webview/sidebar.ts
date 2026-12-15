import type {
  AgentItemView,
  AgentProjectView,
  ExtensionToWebviewMessage,
  GitBranchTreeNode,
  GitCommitDetailsView,
  GitCommitLaneSlotView,
  GitCommitRefView,
  GitCommitRowView,
  GitProjectView,
  GitSubView,
  GitTreeViewState,
  SidebarState,
  WebviewToExtensionMessage,
} from './protocol';

interface VsCodeApi {
  postMessage(msg: WebviewToExtensionMessage): void;
  getState(): PersistedUiState | undefined;
  setState(state: PersistedUiState): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface PersistedUiState {
  collapsed: string[];
}

const vscodeApi = acquireVsCodeApi();
const rootEl = document.getElementById('app') as HTMLElement;

const collapsedIds = new Set<string>(vscodeApi.getState()?.collapsed ?? []);
const expandedCommits = new Set<string>();
const commitDetailsCache = new Map<string, { details?: GitCommitDetailsView; error?: string; loading?: boolean }>();
let currentState: SidebarState | undefined;
let lastRenderedMode: SidebarState['mode'] | undefined;
let lastRenderedGitRoot: string | undefined;
let lastRenderedGitSubView: GitSubView | undefined;
let lastGitTriggerProjectId: string | undefined;
let pendingTabFocus: GitSubView | undefined;

function saveCollapsed(): void {
  vscodeApi.setState({ collapsed: [...collapsedIds] });
}

function toggleCollapsed(id: string): void {
  if (collapsedIds.has(id)) collapsedIds.delete(id);
  else collapsedIds.add(id);
  saveCollapsed();
  if (currentState) render(currentState);
}

function setContext(el: HTMLElement, ctx: Record<string, unknown>): void {
  el.dataset.vscodeContext = JSON.stringify({ ...ctx, preventDefaultContextMenuItems: true });
}

function svgIcon(pathD: string, extraClass = ''): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  if (extraClass) svg.setAttribute('class', extraClass);
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', pathD);
  svg.appendChild(p);
  return svg;
}

// Codicon-inspired crisp 16x16 paths
const CHEVRON_PATH = 'M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z';
const REPO_PATH = 'M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z';
const WORKTREE_PATH = 'M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm6.25.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0ZM4.25 1a2.25 2.25 0 1 0 .75 4.372v.878a2.25 2.25 0 0 0 2.25 2.25h.25v2.128a2.251 2.251 0 1 0 1.5 0V8.5h.25a2.25 2.25 0 0 0 2.25-2.25v-.878a2.25 2.25 0 1 0-1.5 0v.878a.75.75 0 0 1-.75.75h-3a.75.75 0 0 1-.75-.75v-.878A2.25 2.25 0 0 0 4.25 1Z';
const BRANCH_PATH = 'M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z';
const FOLDER_PATH = 'M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z';
const PLUS_PATH = 'M7.75 2a.75.75 0 0 1 .75.75V7h4.25a.75.75 0 0 1 0 1.5H8.5v4.25a.75.75 0 0 1-1.5 0V8.5H2.75a.75.75 0 0 1 0-1.5H7V2.75A.75.75 0 0 1 7.75 2Z';
const ARROW_LEFT_PATH = 'M7.78 12.53a.75.75 0 0 1-1.06 0L2.47 8.28a.75.75 0 0 1 0-1.06l4.25-4.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L4.81 7h8.44a.75.75 0 0 1 0 1.5H4.81l2.97 2.97a.75.75 0 0 1 0 1.06Z';

function createDiffButton(projectId: string, projectName: string, added: number, removed: number, files: number): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'diff-btn';
  const fileWord = files === 1 ? 'file' : 'files';
  const label = `+${added} -${removed} — View uncommitted changes in ${projectName} (${files} ${fileWord})`;
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    vscodeApi.postMessage({ type: 'openDiff', projectId });
  });

  const addSpan = document.createElement('span');
  addSpan.className = 'diff-added';
  addSpan.textContent = `+${added}`;
  const remSpan = document.createElement('span');
  remSpan.className = 'diff-removed';
  remSpan.textContent = `-${removed}`;
  btn.append(addSpan, remSpan);
  return btn;
}

function renderEmpty(): HTMLElement {
  const box = document.createElement('div');
  box.className = 'empty-state';
  const msg = document.createElement('p');
  msg.textContent = 'Add a project to open Claude Code, Codex, or Antigravity agents on any branch or worktree.';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary-btn';
  btn.textContent = 'Add Project…';
  btn.addEventListener('click', () => vscodeApi.postMessage({ type: 'addProject' }));
  box.append(msg, btn);
  return box;
}

function renderAgentRow(agent: AgentItemView, project: AgentProjectView): HTMLLIElement {
  const li = document.createElement('li');
  const btn = document.createElement('button');
  btn.type = 'button';
  const classes = ['agent-row'];
  if (!agent.open) classes.push('is-stopped');
  if (agent.previousBranchNotice) classes.push('has-branch-notice');
  btn.className = classes.join(' ');
  const branchText = agent.branch ?? (agent.detachedHead ? 'Detached HEAD' : '');
  const actionHint = agent.open ? 'Show tab' : 'Resume closed agent';
  const noticePart = agent.previousBranchNotice ? `. ${agent.previousBranchNotice}` : '';
  btn.setAttribute(
    'aria-label',
    `${agent.summary}, ${agent.harnessName}, ${agent.statusLabel}${branchText ? `, ${branchText}` : ''}${noticePart}. ${actionHint}`,
  );
  const tooltipLines = [
    agent.summary,
    `${agent.harnessName} · ${agent.statusLabel} · ${agent.lastActiveLabel}`,
    ...(agent.previousBranchNotice ? [agent.previousBranchNotice] : []),
  ];
  btn.title = tooltipLines.join('\n');
  setContext(btn, {
    webviewSection: agent.open ? 'agent-running' : 'agent-stopped',
    agentId: agent.id,
    projectId: project.id,
    root: agent.cwd,
    mainRoot: project.mainRoot,
  });
  btn.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'activateAgent', agentId: agent.id });
  });

  const img = document.createElement('img');
  img.className = 'agent-logo';
  img.src = agent.iconUri;
  img.width = 16;
  img.height = 16;
  img.alt = '';

  const body = document.createElement('span');
  body.className = 'agent-body';

  const mainLine = document.createElement('span');
  mainLine.className = 'agent-main-line';

  const summary = document.createElement('span');
  summary.className = 'agent-summary';
  summary.textContent = agent.summary;

  const meta = document.createElement('span');
  meta.className = 'agent-meta';

  const statusSpan = document.createElement('span');
  if (agent.status === 'needs-you') statusSpan.className = 'agent-status-needs-you';
  else if (agent.status === 'working') statusSpan.className = 'agent-status-working';
  else if (agent.status === 'done') statusSpan.className = 'agent-status-done';
  statusSpan.textContent = agent.statusLabel;
  meta.appendChild(statusSpan);

  mainLine.append(summary, meta);
  body.appendChild(mainLine);

  if (agent.previousBranchNotice) {
    const notice = document.createElement('span');
    notice.className = 'agent-branch-notice';
    notice.appendChild(svgIcon(BRANCH_PATH, 'branch-notice-icon'));
    const noticeText = document.createElement('span');
    noticeText.className = 'agent-branch-notice-text';
    noticeText.textContent = agent.previousBranchNotice;
    notice.appendChild(noticeText);
    body.appendChild(notice);
  }

  btn.append(img, body);
  li.appendChild(btn);
  return li;
}

function renderAgentProject(project: AgentProjectView): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'project-section';

  const collapseKey = `agent-project:${project.id}`;
  const expanded = !collapsedIds.has(collapseKey);
  const listId = `agents-${project.id}`;

  const header = document.createElement('div');
  header.className = 'project-header';
  setContext(header, {
    webviewSection: project.isWorktree ? 'project-worktree' : 'project',
    projectId: project.id,
    root: project.root,
    mainRoot: project.mainRoot,
    branch: project.branch,
    dirty: !!project.diff?.dirty,
    hasBranch: !!project.branch,
    isGitRepo: project.isGitRepo,
  });

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'project-toggle';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-controls', listId);
  toggle.addEventListener('click', () => toggleCollapsed(collapseKey));

  const chev = document.createElement('span');
  chev.className = `chevron${expanded ? ' expanded' : ''}`;
  chev.appendChild(svgIcon(CHEVRON_PATH));

  const icon = svgIcon(project.isWorktree ? WORKTREE_PATH : REPO_PATH, `row-icon${project.isWorktree ? ' worktree' : ''}`);

  const name = document.createElement('span');
  name.className = 'project-name';
  name.textContent = project.name;

  toggle.append(chev, icon, name);

  if (project.isWorktree) {
    const wtPill = document.createElement('span');
    wtPill.className = 'worktree-pill';
    wtPill.textContent = 'worktree';
    toggle.appendChild(wtPill);
  }

  const branchText = project.branch ?? (project.detachedHead ? 'Detached HEAD' : undefined);
  if (branchText) {
    const br = document.createElement('span');
    br.className = 'branch-tag';
    br.textContent = branchText;
    toggle.appendChild(br);
  }

  header.appendChild(toggle);

  if (project.diff?.dirty) {
    header.appendChild(
      createDiffButton(project.id, project.name, project.diff.added, project.diff.removed, project.diff.files),
    );
  }

  if (project.isGitRepo) {
    const gitBtn = document.createElement('button');
    gitBtn.type = 'button';
    gitBtn.className = 'icon-btn';
    gitBtn.dataset.gitTreeProjectId = project.id;
    const gitLabel =
      project.isWorktree && branchText
        ? `Open Git Branch View for ${project.name} (${branchText} worktree)`
        : `Open Git Branch View for ${project.name}`;
    gitBtn.setAttribute('aria-label', gitLabel);
    gitBtn.title = gitLabel;
    gitBtn.appendChild(svgIcon(BRANCH_PATH));
    gitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      lastGitTriggerProjectId = project.id;
      vscodeApi.postMessage({ type: 'openGitTree', mainRoot: project.mainRoot });
    });
    header.appendChild(gitBtn);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'icon-btn';
  const addLabel = `New agent in ${project.name}${branchText ? ` (${branchText})` : ''}`;
  addBtn.setAttribute('aria-label', addLabel);
  addBtn.title = addLabel;
  addBtn.appendChild(svgIcon(PLUS_PATH));
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    vscodeApi.postMessage({ type: 'newAgent', projectId: project.id });
  });
  header.appendChild(addBtn);

  li.appendChild(header);

  if (expanded) {
    const ul = document.createElement('ul');
    ul.id = listId;
    ul.className = 'agent-list';
    if (project.agents.length === 0 && project.hiddenSessionCount === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'empty-agents-row';
      const label = document.createElement('span');
      label.textContent = 'No agents yet.';
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'inline-link-btn';
      startBtn.textContent = 'New Agent…';
      startBtn.addEventListener('click', () => vscodeApi.postMessage({ type: 'newAgent', projectId: project.id }));
      emptyLi.append(label, startBtn);
      ul.appendChild(emptyLi);
    } else {
      for (const agent of project.agents) {
        ul.appendChild(renderAgentRow(agent, project));
      }
      if (project.hiddenSessionCount > 0) {
        const moreLi = document.createElement('li');
        moreLi.className = 'show-older-row';
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'show-older-btn';
        moreBtn.textContent = `Show older sessions… (${project.hiddenSessionCount} more)`;
        moreBtn.setAttribute(
          'aria-label',
          `Show older sessions for ${project.name} (${project.hiddenSessionCount} more)`,
        );
        moreBtn.addEventListener('click', () => {
          vscodeApi.postMessage({ type: 'showOlderSessions', projectId: project.id });
        });
        moreLi.appendChild(moreBtn);
        ul.appendChild(moreLi);
      }
    }
    li.appendChild(ul);
  }

  return li;
}

function renderBranchNodes(
  nodes: GitBranchTreeNode[],
  mainRoot: string,
  depth: number,
  isRemoteGroup: boolean,
): HTMLUListElement {
  const ul = document.createElement('ul');
  ul.className = 'branch-list';

  for (const node of nodes) {
    const li = document.createElement('li');
    if (node.kind === 'folder') {
      const collapseKey = `branch-folder:${node.id}`;
      const expanded = !collapsedIds.has(collapseKey);
      const childListId = `folder-${node.id}`;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'branch-folder-toggle';
      btn.style.setProperty('--depth', String(depth));
      btn.setAttribute('aria-expanded', String(expanded));
      btn.setAttribute('aria-controls', childListId);
      if (isRemoteGroup && depth === 0) {
        setContext(btn, {
          webviewSection: 'remote-group',
          mainRoot,
          remoteName: node.label,
        });
      }
      btn.addEventListener('click', () => toggleCollapsed(collapseKey));

      const chev = document.createElement('span');
      chev.className = `chevron${expanded ? ' expanded' : ''}`;
      chev.appendChild(svgIcon(CHEVRON_PATH));
      const folderIcon = svgIcon(FOLDER_PATH, 'row-icon');
      const label = document.createElement('span');
      label.className = 'branch-name';
      label.textContent = node.label;

      btn.append(chev, folderIcon, label);
      li.appendChild(btn);

      if (expanded) {
        const sub = renderBranchNodes(node.children, mainRoot, depth + 1, isRemoteGroup);
        sub.id = childListId;
        li.appendChild(sub);
      }
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `branch-row${node.isCurrent ? ' is-current' : node.checkedOutInWorktree ? ' is-worktree' : ''}`;
      btn.style.setProperty('--depth', String(depth));
      const displayName = node.remote ? (node.remoteRef ?? node.fullName) : node.fullName;
      const behindCount = node.behindCount && node.behindCount > 0 ? node.behindCount : 0;
      const behindText =
        behindCount > 0 ? `${behindCount} ${behindCount === 1 ? 'commit' : 'commits'} to pull` : '';
      const suffix = node.remote
        ? `${behindText ? `, ${behindText}` : ''}, pull remote branch`
        : `${
            node.isCurrent ? ', active branch' : node.checkedOutInWorktree ? ', checked out in worktree' : ''
          }${behindText ? `, ${behindText}` : ''}`;
      btn.setAttribute('aria-label', `${displayName}${suffix}`);
      btn.title = node.remote
        ? behindText
          ? `Fetch and pull ${displayName} (${behindText})`
          : `Fetch and pull ${displayName}`
        : behindText
          ? `${displayName} (${behindText}${node.behindRemoteRef ? ` from ${node.behindRemoteRef}` : ''})`
          : displayName;
      const pullRemoteRef = node.remote ? node.remoteRef : node.behindRemoteRef;
      const pullRemoteName = node.remote ? node.remoteName : node.behindRemoteName;
      setContext(btn, {
        webviewSection: node.remote ? 'branch-remote' : node.checkedOutInWorktree ? 'branch-worktree' : 'branch-local',
        mainRoot,
        branch: node.fullName,
        remote: node.remote,
        remoteRef: pullRemoteRef,
        remoteName: pullRemoteName,
        behind: behindCount > 0 && !!pullRemoteRef,
        current: node.isCurrent,
        worktreePath: node.checkedOutInWorktree ? node.checkedOutAt : undefined,
      });
      btn.addEventListener('click', () => {
        if (node.remote) {
          vscodeApi.postMessage({
            type: 'pullRemoteBranch',
            mainRoot,
            branch: node.fullName,
            remoteRef: node.remoteRef ?? node.fullName,
            remoteName: node.remoteName,
          });
          return;
        }
        vscodeApi.postMessage({
          type: 'openAgentOnBranch',
          mainRoot,
          branch: node.fullName,
          remote: false,
        });
      });

      const icon = svgIcon(node.checkedOutInWorktree ? WORKTREE_PATH : BRANCH_PATH, 'row-icon');
      const label = document.createElement('span');
      label.className = 'branch-name';
      label.textContent = node.label;
      btn.append(icon, label);

      if (behindCount > 0) {
        const behind = document.createElement('span');
        behind.className = 'branch-behind';
        behind.setAttribute('aria-hidden', 'true');
        behind.textContent = `↓${behindCount}`;
        btn.appendChild(behind);
      }

      if (node.isCurrent) {
        const badge = document.createElement('span');
        badge.className = 'branch-badge';
        badge.textContent = 'current';
        btn.appendChild(badge);
      } else if (node.checkedOutInWorktree) {
        const badge = document.createElement('span');
        badge.className = 'branch-badge';
        badge.textContent = 'worktree';
        btn.appendChild(badge);
      }

      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  return ul;
}

function renderBranchGroup(
  label: string,
  count: number,
  nodes: GitBranchTreeNode[],
  mainRoot: string,
  groupKey: string,
  isRemote: boolean,
): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.className = 'branch-group';
  const expanded = !collapsedIds.has(groupKey);
  const listId = `group-${groupKey}`;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'group-toggle';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-controls', listId);
  if (isRemote) {
    setContext(toggle, {
      webviewSection: 'remote-group',
      mainRoot,
    });
  }
  toggle.addEventListener('click', () => toggleCollapsed(groupKey));

  const chev = document.createElement('span');
  chev.className = `chevron${expanded ? ' expanded' : ''}`;
  chev.appendChild(svgIcon(CHEVRON_PATH));
  const title = document.createElement('span');
  title.textContent = `${label} (${count})`;
  toggle.append(chev, title);
  wrap.appendChild(toggle);

  if (expanded) {
    if (nodes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-agents-row';
      empty.textContent = `No ${label.toLowerCase()} branches.`;
      if (isRemote) {
        setContext(empty, {
          webviewSection: 'remote-group',
          mainRoot,
        });
      }
      wrap.appendChild(empty);
    } else {
      const list = renderBranchNodes(nodes, mainRoot, 0, isRemote);
      list.id = listId;
      wrap.appendChild(list);
    }
  }
  return wrap;
}

const GRAPH_COL_W = 12;
const GRAPH_PAD_X = 8;
const GRAPH_ROW_H = 28;
const GRAPH_MID_Y = 14;
const SVG_NS = 'http://www.w3.org/2000/svg';
const LANE_COLORS = [
  'var(--graph-lane-0)',
  'var(--graph-lane-1)',
  'var(--graph-lane-2)',
  'var(--graph-lane-3)',
  'var(--graph-lane-4)',
  'var(--graph-lane-5)',
];

function laneColor(idx: number): string {
  return LANE_COLORS[((idx % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];
}

function laneX(col: number): number {
  return GRAPH_PAD_X + col * GRAPH_COL_W;
}

function graphColumnWidth(columns: number): number {
  return GRAPH_PAD_X * 2 + Math.max(0, columns - 1) * GRAPH_COL_W;
}

function createRefPill(ref: GitCommitRefView): HTMLSpanElement {
  const pill = document.createElement('span');
  const classes = ['commit-ref'];
  if (ref.isHead) classes.push('is-head');
  else if (ref.isWorktree) classes.push('is-worktree');
  else if (ref.kind === 'local') classes.push('is-local');
  else if (ref.kind === 'remote') classes.push('is-remote');
  else if (ref.kind === 'tag') classes.push('is-tag');
  pill.className = classes.join(' ');
  pill.textContent = ref.kind === 'tag' ? `#${ref.name}` : ref.name;
  pill.title = ref.isHead
    ? `HEAD -> ${ref.name}`
    : ref.isWorktree
      ? `${ref.name} (worktree)`
      : ref.kind === 'tag'
        ? `tag: ${ref.name}`
        : ref.name;
  return pill;
}

function buildCommitGraphSvg(row: GitCommitRowView, baseCols: number): SVGSVGElement {
  let rowCols = Math.max(baseCols, row.col + 1);
  for (const s of row.passThrough) rowCols = Math.max(rowCols, s.col + 1);
  for (const e of row.topMerges) rowCols = Math.max(rowCols, e.fromCol + 1, e.toCol + 1);
  for (const e of row.bottomEdges) rowCols = Math.max(rowCols, e.fromCol + 1, e.toCol + 1);
  const width = graphColumnWidth(rowCols);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'commit-graph-svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${GRAPH_ROW_H}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(GRAPH_ROW_H));
  svg.setAttribute('aria-hidden', 'true');

  const addPath = (d: string, color: string) => {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', color);
    p.setAttribute('stroke-width', '1.75');
    p.setAttribute('stroke-linecap', 'round');
    svg.appendChild(p);
  };

  for (const slot of row.passThrough) {
    const x = laneX(slot.col);
    addPath(`M ${x} 0 L ${x} ${GRAPH_ROW_H}`, laneColor(slot.color));
  }

  const nodeX = laneX(row.col);
  const nodeColor = laneColor(row.color);

  if (row.hasIncomingLine) {
    addPath(`M ${nodeX} 0 L ${nodeX} ${GRAPH_MID_Y}`, nodeColor);
  }

  for (const edge of row.topMerges) {
    const x1 = laneX(edge.fromCol);
    const x2 = laneX(edge.toCol);
    if (x1 === x2) {
      addPath(`M ${x1} 0 L ${x2} ${GRAPH_MID_Y}`, laneColor(edge.color));
    } else {
      addPath(`M ${x1} 0 C ${x1} 10, ${x2} 4, ${x2} ${GRAPH_MID_Y}`, laneColor(edge.color));
    }
  }

  for (const edge of row.bottomEdges) {
    const x1 = laneX(edge.fromCol);
    const x2 = laneX(edge.toCol);
    if (x1 === x2) {
      addPath(`M ${x1} ${GRAPH_MID_Y} L ${x2} ${GRAPH_ROW_H}`, laneColor(edge.color));
    } else {
      addPath(
        `M ${x1} ${GRAPH_MID_Y} C ${x1} ${GRAPH_MID_Y + 10}, ${x2} ${GRAPH_MID_Y + 4}, ${x2} ${GRAPH_ROW_H}`,
        laneColor(edge.color),
      );
    }
  }

  if (row.isHead) {
    const halo = document.createElementNS(SVG_NS, 'circle');
    halo.setAttribute('cx', String(nodeX));
    halo.setAttribute('cy', String(GRAPH_MID_Y));
    halo.setAttribute('r', '5.5');
    halo.setAttribute('class', 'graph-head-ring');
    halo.setAttribute('stroke', nodeColor);
    svg.appendChild(halo);
  }

  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('cx', String(nodeX));
  dot.setAttribute('cy', String(GRAPH_MID_Y));
  if (row.isMerge) {
    dot.setAttribute('r', '3.75');
    dot.setAttribute('class', 'graph-node-merge');
    dot.setAttribute('stroke', nodeColor);
  } else {
    dot.setAttribute('r', '3.25');
    dot.setAttribute('fill', nodeColor);
  }
  svg.appendChild(dot);

  return svg;
}

function buildContinuationRails(outLanes: GitCommitLaneSlotView[], baseCols: number): HTMLSpanElement {
  let cols = baseCols;
  for (const slot of outLanes) cols = Math.max(cols, slot.col + 1);
  const width = graphColumnWidth(cols);

  const gutter = document.createElement('span');
  gutter.className = 'commit-rails-gutter';
  gutter.style.width = `${width}px`;
  gutter.setAttribute('aria-hidden', 'true');

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'commit-rails-svg');
  svg.setAttribute('viewBox', `0 0 ${width} 100`);
  svg.setAttribute('preserveAspectRatio', 'none');

  for (const slot of outLanes) {
    const x = laneX(slot.col);
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', String(x));
    line.setAttribute('y1', '0');
    line.setAttribute('x2', String(x));
    line.setAttribute('y2', '100');
    line.setAttribute('stroke', laneColor(slot.color));
    line.setAttribute('stroke-width', '1.75');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.appendChild(line);
  }

  gutter.appendChild(svg);
  return gutter;
}

function populateCommitDetailsSlot(
  slot: HTMLElement,
  mainRoot: string,
  row: GitCommitRowView,
  baseCols: number,
): void {
  slot.replaceChildren();
  const key = `${mainRoot}:${row.hash}`;
  const entry = commitDetailsCache.get(key);

  const wrap = document.createElement('div');
  wrap.className = 'commit-details';
  wrap.appendChild(buildContinuationRails(row.outLanes, baseCols));

  const card = document.createElement('div');
  card.className = 'commit-details-card';

  const subject = document.createElement('div');
  subject.className = 'commit-details-subject';
  subject.textContent = entry?.details?.subject ?? row.subject;
  card.appendChild(subject);

  if (row.refs.length > 0) {
    const refsRow = document.createElement('div');
    refsRow.className = 'commit-details-refs';
    for (const ref of row.refs) refsRow.appendChild(createRefPill(ref));
    card.appendChild(refsRow);
  }

  const meta = document.createElement('div');
  meta.className = 'commit-details-meta';
  const authorText = entry?.details?.author ?? row.author;
  const dateText = entry?.details?.dateLabel ?? row.dateLabel;
  const hashCode = document.createElement('code');
  hashCode.className = 'commit-hash';
  hashCode.textContent = row.shortHash;
  hashCode.title = row.hash;
  meta.append(document.createTextNode(`${authorText}${dateText ? ` · ${dateText}` : ''} · `), hashCode);
  if (row.isMerge) {
    const mergeTag = document.createElement('span');
    mergeTag.className = 'commit-merge-tag';
    mergeTag.textContent = `merge (${row.parents.length} parents)`;
    meta.appendChild(mergeTag);
  }
  card.appendChild(meta);

  if (entry?.details?.body) {
    const body = document.createElement('pre');
    body.className = 'commit-details-body';
    body.textContent = entry.details.body;
    card.appendChild(body);
  }

  const actions = document.createElement('div');
  actions.className = 'commit-details-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'commit-action-btn';
  copyBtn.textContent = 'Copy Hash';
  copyBtn.setAttribute('aria-label', `Copy commit hash ${row.shortHash}`);
  copyBtn.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'copyCommitHash', hash: row.hash });
  });
  actions.appendChild(copyBtn);

  const branchBtn = document.createElement('button');
  branchBtn.type = 'button';
  branchBtn.className = 'commit-action-btn';
  branchBtn.textContent = 'New Branch…';
  branchBtn.setAttribute('aria-label', `Create branch from commit ${row.shortHash}`);
  branchBtn.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'createBranchFromCommit', mainRoot, hash: row.hash });
  });
  actions.appendChild(branchBtn);

  if (entry?.details && entry.details.files.length > 0) {
    const allDiffBtn = document.createElement('button');
    allDiffBtn.type = 'button';
    allDiffBtn.className = 'commit-action-btn';
    allDiffBtn.textContent = 'All Diffs';
    allDiffBtn.setAttribute('aria-label', `Open all changed files for commit ${row.shortHash}`);
    allDiffBtn.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'openCommitChanges', mainRoot, hash: row.hash });
    });
    actions.appendChild(allDiffBtn);
  }
  card.appendChild(actions);

  if (!entry || entry.loading) {
    const loading = document.createElement('div');
    loading.className = 'commit-details-status';
    loading.textContent = 'Loading changed files…';
    card.appendChild(loading);
  } else if (entry.error) {
    const errEl = document.createElement('div');
    errEl.className = 'commit-details-status is-error';
    errEl.textContent = entry.error;
    card.appendChild(errEl);
  } else if (entry.details) {
    const files = entry.details.files;
    const filesHeader = document.createElement('div');
    filesHeader.className = 'commit-files-heading';
    filesHeader.textContent =
      files.length === 0
        ? 'No file changes'
        : `${files.length} ${files.length === 1 ? 'file' : 'files'} changed`;
    card.appendChild(filesHeader);

    if (files.length > 0) {
      const parentHash = entry.details.parents[0];
      const ul = document.createElement('ul');
      ul.className = 'commit-file-list';
      for (const file of files) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'commit-file-row';
        const slash = file.path.lastIndexOf('/');
        const baseName = slash >= 0 ? file.path.slice(slash + 1) : file.path;
        const dirName = slash >= 0 ? file.path.slice(0, slash) : '';
        const fullLabel = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
        btn.title = `${fullLabel} — Click to view diff`;
        btn.setAttribute('aria-label', `${fullLabel}, ${file.status}, view diff`);
        btn.addEventListener('click', () => {
          vscodeApi.postMessage({
            type: 'openCommitFileDiff',
            mainRoot,
            hash: row.hash,
            parentHash,
            status: file.status,
            path: file.path,
            oldPath: file.oldPath,
          });
        });

        const status = document.createElement('span');
        status.className = `commit-file-status status-${file.status.toLowerCase()}`;
        status.textContent = file.status;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'commit-file-name';
        nameSpan.textContent = baseName;

        btn.append(status, nameSpan);

        if (dirName) {
          const dirSpan = document.createElement('span');
          dirSpan.className = 'commit-file-dir';
          dirSpan.textContent = dirName;
          btn.appendChild(dirSpan);
        }

        if (file.added !== undefined || file.removed !== undefined) {
          const stat = document.createElement('span');
          stat.className = 'commit-file-stat';
          if (file.added && file.added > 0) {
            const a = document.createElement('span');
            a.className = 'diff-added';
            a.textContent = `+${file.added}`;
            stat.appendChild(a);
          }
          if (file.removed && file.removed > 0) {
            const r = document.createElement('span');
            r.className = 'diff-removed';
            r.textContent = `-${file.removed}`;
            stat.appendChild(r);
          }
          if (stat.childNodes.length > 0) btn.appendChild(stat);
        }

        li.appendChild(btn);
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }
  }

  wrap.appendChild(card);
  slot.appendChild(wrap);
}

function renderCommitGraph(tree: GitTreeViewState, mainRoot: string): HTMLElement {
  const container = document.createElement('div');
  container.className = 'git-tree-container';

  if (tree.error) {
    const err = document.createElement('div');
    err.className = 'empty-agents-row';
    err.textContent = tree.error;
    container.appendChild(err);
    return container;
  }

  if (tree.rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-agents-row';
    empty.textContent = tree.loading ? 'Loading commit history…' : 'No commits yet.';
    container.appendChild(empty);
    return container;
  }

  const baseCols = Math.min(Math.max(tree.maxColumns, 1), 8);
  const ul = document.createElement('ul');
  ul.className = 'commit-list';

  for (const row of tree.rows) {
    const li = document.createElement('li');
    li.className = 'commit-item';

    const expanded = expandedCommits.has(row.hash);
    const detailsId = `commit-details-${row.shortHash}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `commit-row${row.isHead ? ' is-head' : ''}${expanded ? ' is-expanded' : ''}`;
    btn.setAttribute('aria-expanded', String(expanded));
    btn.setAttribute('aria-controls', detailsId);
    const refNames = row.refs.map((r) => r.name).join(', ');
    btn.setAttribute(
      'aria-label',
      `${row.subject}, ${row.shortHash}, ${row.author}${row.relativeTime ? `, ${row.relativeTime}` : ''}${refNames ? `, refs: ${refNames}` : ''}`,
    );
    const tooltipParts = [
      row.subject,
      `${row.shortHash} · ${row.author}${row.dateLabel ? ` · ${row.dateLabel}` : ''}`,
      ...(refNames ? [`Refs: ${refNames}`] : []),
    ];
    btn.title = tooltipParts.join('\n');
    setContext(btn, {
      webviewSection: 'git-commit',
      mainRoot,
      hash: row.hash,
      shortHash: row.shortHash,
      subject: row.subject,
    });

    btn.appendChild(buildCommitGraphSvg(row, baseCols));

    const content = document.createElement('span');
    content.className = 'commit-row-content';

    if (row.refs.length > 0) {
      const refsWrap = document.createElement('span');
      refsWrap.className = 'commit-refs';
      const visibleRefs = row.refs.slice(0, 2);
      for (const ref of visibleRefs) {
        refsWrap.appendChild(createRefPill(ref));
      }
      if (row.refs.length > 2) {
        const extra = document.createElement('span');
        extra.className = 'commit-ref is-more';
        extra.textContent = `+${row.refs.length - 2}`;
        extra.title = row.refs
          .slice(2)
          .map((r) => r.name)
          .join(', ');
        refsWrap.appendChild(extra);
      }
      content.appendChild(refsWrap);
    }

    const subj = document.createElement('span');
    subj.className = 'commit-subject';
    subj.textContent = row.subject;
    content.appendChild(subj);

    if (row.relativeTime) {
      const time = document.createElement('span');
      time.className = 'commit-time';
      time.textContent = row.relativeTime;
      content.appendChild(time);
    }

    btn.appendChild(content);

    const detailsSlot = document.createElement('div');
    detailsSlot.id = detailsId;
    detailsSlot.className = 'commit-details-slot';
    detailsSlot.dataset.commitHash = row.hash;
    detailsSlot.dataset.commitRoot = mainRoot;

    if (expanded) {
      const key = `${mainRoot}:${row.hash}`;
      if (!commitDetailsCache.has(key)) {
        commitDetailsCache.set(key, { loading: true });
        vscodeApi.postMessage({ type: 'requestCommitDetails', mainRoot, hash: row.hash });
      }
      populateCommitDetailsSlot(detailsSlot, mainRoot, row, baseCols);
    }

    btn.addEventListener('click', () => {
      const isNowExpanded = !expandedCommits.has(row.hash);
      if (isNowExpanded) {
        expandedCommits.add(row.hash);
        btn.classList.add('is-expanded');
        btn.setAttribute('aria-expanded', 'true');
        const key = `${mainRoot}:${row.hash}`;
        if (!commitDetailsCache.has(key)) {
          commitDetailsCache.set(key, { loading: true });
          vscodeApi.postMessage({ type: 'requestCommitDetails', mainRoot, hash: row.hash });
        }
        populateCommitDetailsSlot(detailsSlot, mainRoot, row, baseCols);
      } else {
        expandedCommits.delete(row.hash);
        btn.classList.remove('is-expanded');
        btn.setAttribute('aria-expanded', 'false');
        detailsSlot.replaceChildren();
      }
    });

    li.append(btn, detailsSlot);
    ul.appendChild(li);
  }

  container.appendChild(ul);

  if (tree.hasMore) {
    const moreWrap = document.createElement('div');
    moreWrap.className = 'load-more-commits-row';
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'load-more-commits-btn';
    moreBtn.disabled = !!tree.loading;
    moreBtn.textContent = tree.loading ? 'Loading more commits…' : 'Load more commits…';
    moreBtn.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'loadMoreCommits' });
    });
    moreWrap.appendChild(moreBtn);
    container.appendChild(moreWrap);
  }

  return container;
}

function renderGitView(project: GitProjectView): {
  header: HTMLElement;
  body: HTMLElement;
  backBtn: HTMLButtonElement;
  branchesTab: HTMLButtonElement;
  treeTab: HTMLButtonElement;
} {
  const header = document.createElement('header');
  header.className = 'git-view-header';

  const nav = document.createElement('nav');
  nav.className = 'git-view-nav';
  nav.setAttribute('aria-label', 'Git Branch View');

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'back-btn';
  backBtn.setAttribute('aria-label', 'Back to Agent View');
  backBtn.title = 'Back to Agent View';
  backBtn.appendChild(svgIcon(ARROW_LEFT_PATH, 'back-icon'));
  const backLabel = document.createElement('span');
  backLabel.textContent = 'Back';
  backBtn.appendChild(backLabel);
  backBtn.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'showAgentView' });
  });
  nav.appendChild(backBtn);

  const tablist = document.createElement('div');
  tablist.className = 'git-view-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Git view mode');

  const makeTab = (id: string, labelText: string, target: GitSubView): HTMLButtonElement => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = id;
    tab.className = 'git-view-tab';
    tab.setAttribute('role', 'tab');
    const selected = project.subView === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    tab.textContent = labelText;
    tab.addEventListener('click', () => {
      if (project.subView === target) return;
      pendingTabFocus = target;
      vscodeApi.postMessage({ type: 'setGitSubView', subView: target });
    });
    return tab;
  };

  const branchesTab = makeTab('git-tab-branches', 'Branches', 'branches');
  const treeTab = makeTab('git-tab-tree', 'Git Tree', 'tree');
  const tabButtons = [branchesTab, treeTab];
  tablist.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const curIdx = tabButtons.indexOf(document.activeElement as HTMLButtonElement);
    let nextIdx = curIdx < 0 ? 0 : curIdx;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabButtons.length - 1;
    else if (e.key === 'ArrowRight') nextIdx = (nextIdx + 1) % tabButtons.length;
    else if (e.key === 'ArrowLeft') nextIdx = (nextIdx - 1 + tabButtons.length) % tabButtons.length;
    tabButtons[nextIdx].focus();
  });

  tablist.append(branchesTab, treeTab);
  nav.appendChild(tablist);
  header.appendChild(nav);

  const projectHeader = document.createElement('div');
  projectHeader.className = 'git-project-header';
  setContext(projectHeader, {
    webviewSection: 'git-project',
    projectId: project.id,
    root: project.mainRoot,
    mainRoot: project.mainRoot,
    dirty: !!project.diff?.dirty,
  });

  const identity = document.createElement('div');
  identity.className = 'git-project-identity';
  identity.appendChild(svgIcon(REPO_PATH, 'row-icon'));

  const title = document.createElement('h1');
  title.className = 'git-project-title';
  title.textContent = project.name;
  title.title = project.mainRoot;
  identity.appendChild(title);

  const cur = project.currentBranch ?? (project.detachedHead ? 'Detached HEAD' : undefined);
  if (cur) {
    const br = document.createElement('span');
    br.className = 'branch-tag';
    br.textContent = cur;
    identity.appendChild(br);
  }
  projectHeader.appendChild(identity);

  if (project.diff?.dirty) {
    projectHeader.appendChild(
      createDiffButton(project.id, project.name, project.diff.added, project.diff.removed, project.diff.files),
    );
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'icon-btn';
  const addLabel = `New agent in ${project.name}${cur ? ` (${cur})` : ''}`;
  addBtn.setAttribute('aria-label', addLabel);
  addBtn.title = addLabel;
  addBtn.appendChild(svgIcon(PLUS_PATH));
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    vscodeApi.postMessage({ type: 'newAgent', projectId: project.id });
  });
  projectHeader.appendChild(addBtn);

  header.appendChild(projectHeader);

  if (project.subView === 'tree' && project.commitGraph) {
    const toolbar = document.createElement('div');
    toolbar.className = 'git-tree-toolbar';
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Commit history scope');

    const activeScope = project.commitGraph.scope;
    const makeScopeBtn = (labelText: string, scope: 'all' | 'current'): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scope-btn';
      btn.setAttribute('aria-pressed', String(activeScope === scope));
      btn.textContent = labelText;
      btn.addEventListener('click', () => {
        if (activeScope !== scope) {
          vscodeApi.postMessage({ type: 'setGitTreeScope', scope });
        }
      });
      return btn;
    };
    toolbar.append(makeScopeBtn('All branches', 'all'), makeScopeBtn('Current branch', 'current'));
    header.appendChild(toolbar);
  }

  const body = document.createElement('main');
  body.className = 'git-view-body';
  body.setAttribute('role', 'tabpanel');
  body.setAttribute('aria-labelledby', project.subView === 'tree' ? 'git-tab-tree' : 'git-tab-branches');

  if (!project.isGitRepo) {
    const note = document.createElement('div');
    note.className = 'empty-agents-row';
    note.textContent = 'Not a Git repository.';
    body.appendChild(note);
  } else if (project.subView === 'tree' && project.commitGraph) {
    body.appendChild(renderCommitGraph(project.commitGraph, project.mainRoot));
  } else {
    body.appendChild(
      renderBranchGroup(
        'Local',
        project.localCount,
        project.localBranches,
        project.mainRoot,
        `local:${project.mainRoot}`,
        false,
      ),
    );
    body.appendChild(
      renderBranchGroup(
        'Remote',
        project.remoteCount,
        project.remoteBranches,
        project.mainRoot,
        `remote:${project.mainRoot}`,
        true,
      ),
    );
  }

  return { header, body, backBtn, branchesTab, treeTab };
}

function render(state: SidebarState): void {
  const modeChanged = lastRenderedMode !== undefined && lastRenderedMode !== state.mode;
  const gitRootChanged = state.mode === 'git' && lastRenderedGitRoot !== state.gitProject?.mainRoot;
  const subViewChanged = state.mode === 'git' && lastRenderedGitSubView !== state.gitProject?.subView;
  const transitionedToGit = state.mode === 'git' && (modeChanged || gitRootChanged);
  const transitionedToAgent = state.mode === 'agent' && modeChanged;
  const focusWasInWebview = document.activeElement instanceof HTMLElement && document.activeElement !== document.body;

  if (gitRootChanged || state.mode !== 'git') {
    expandedCommits.clear();
    commitDetailsCache.clear();
  }

  currentState = state;
  lastRenderedMode = state.mode;
  lastRenderedGitRoot = state.gitProject?.mainRoot;
  lastRenderedGitSubView = state.gitProject?.subView;
  rootEl.replaceChildren();

  if (state.mode === 'git' && state.gitProject) {
    const viewLabel = state.gitProject.subView === 'tree' ? 'Git Tree' : 'Git Branch View';
    document.title = `${state.gitProject.name} ${viewLabel} — Agent Composer`;
    const { header, body, backBtn, branchesTab, treeTab } = renderGitView(state.gitProject);
    rootEl.append(header, body);
    if (transitionedToGit) {
      pendingTabFocus = undefined;
      window.scrollTo(0, 0);
      backBtn.focus({ preventScroll: true });
    } else if (subViewChanged && pendingTabFocus) {
      const targetTab = pendingTabFocus === 'tree' ? treeTab : branchesTab;
      pendingTabFocus = undefined;
      window.scrollTo(0, 0);
      targetTab.focus({ preventScroll: true });
    }
    return;
  }

  document.title = 'Agent View — Agent Composer';
  const main = document.createElement('main');
  if (state.agentProjects.length === 0) {
    main.appendChild(renderEmpty());
  } else {
    const ul = document.createElement('ul');
    ul.className = 'project-list';
    for (const project of state.agentProjects) {
      ul.appendChild(renderAgentProject(project));
    }
    main.appendChild(ul);
  }
  rootEl.appendChild(main);

  if (transitionedToAgent && lastGitTriggerProjectId) {
    const triggerId = lastGitTriggerProjectId;
    lastGitTriggerProjectId = undefined;
    if (focusWasInWebview) {
      const buttons = rootEl.querySelectorAll<HTMLButtonElement>('button[data-git-tree-project-id]');
      for (const btn of buttons) {
        if (btn.dataset.gitTreeProjectId === triggerId) {
          btn.focus({ preventScroll: true });
          break;
        }
      }
    }
  }
}

window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = event.data;
  if (msg?.type === 'state' && msg.state) {
    render(msg.state);
  } else if (msg?.type === 'commitDetails' && msg.hash && msg.mainRoot) {
    const key = `${msg.mainRoot}:${msg.hash}`;
    commitDetailsCache.set(key, { details: msg.details, error: msg.error, loading: false });
    const gitProject = currentState?.gitProject;
    if (!gitProject || gitProject.subView !== 'tree' || !gitProject.commitGraph) return;
    const row = gitProject.commitGraph.rows.find((r) => r.hash === msg.hash);
    if (!row || !expandedCommits.has(msg.hash)) return;
    const baseCols = Math.min(Math.max(gitProject.commitGraph.maxColumns, 1), 8);
    const slots = rootEl.querySelectorAll<HTMLElement>('.commit-details-slot');
    for (const slot of slots) {
      if (slot.dataset.commitHash === msg.hash && slot.dataset.commitRoot === msg.mainRoot) {
        populateCommitDetailsSlot(slot, msg.mainRoot, row, baseCols);
        break;
      }
    }
  }
});

vscodeApi.postMessage({ type: 'ready' });
