import type { GitPushStatus, WorkingFileChange, WorkingPanelPosition } from '../types';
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
  GitWorkingTreeState,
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
  commitDrafts?: Record<string, string>;
}

const vscodeApi = acquireVsCodeApi();
const rootEl = document.getElementById('app') as HTMLElement;

const initialPersisted = vscodeApi.getState();
const collapsedIds = new Set<string>(initialPersisted?.collapsed ?? []);
const draftCommitMessages = new Map<string, string>(Object.entries(initialPersisted?.commitDrafts ?? {}));
const expandedCommits = new Set<string>();
const commitDetailsCache = new Map<string, { details?: GitCommitDetailsView; error?: string; loading?: boolean }>();
let currentState: SidebarState | undefined;
let lastRenderedMode: SidebarState['mode'] | undefined;
let lastRenderedGitRoot: string | undefined;
let lastRenderedGitCheckoutRoot: string | undefined;
let lastRenderedGitSubView: GitSubView | undefined;
let lastGitTriggerProjectId: string | undefined;
let pendingTabFocus: GitSubView | undefined;
let isResizingPanel = false;

interface GitTreeLiveDom {
  mainRoot: string;
  checkoutRoot: string;
  position: WorkingPanelPosition;
  panelOpen: boolean;
  workspace: HTMLElement;
  commitPane: HTMLElement;
  splitter?: HTMLElement;
  projectHeaderSlot: HTMLElement;
  scopeAllBtn: HTMLButtonElement;
  scopeCurrentBtn: HTMLButtonElement;
  changesToggleBtn: HTMLButtonElement;
  pushBtn: HTMLButtonElement;
  panelCountBadge?: HTMLElement;
  dockTriggerBtn?: HTMLButtonElement;
  dockPopover?: HTMLElement;
  dockOptionBtns?: Map<WorkingPanelPosition, HTMLButtonElement>;
  stageAllCheckbox?: HTMLInputElement;
  stageAllText?: HTMLElement;
  revertBtn?: HTMLButtonElement;
  stashBtn?: HTMLButtonElement;
  stashesWrap?: HTMLElement;
  filesContainer?: HTMLElement;
  commitForm?: HTMLFormElement;
  commitTextarea?: HTMLTextAreaElement;
  commitError?: HTMLElement;
  commitSubmitBtn?: HTMLButtonElement;
}

let gitTreeDom: GitTreeLiveDom | undefined;

function persistUiState(): void {
  const commitDrafts: Record<string, string> = {};
  for (const [k, v] of draftCommitMessages) {
    if (v) commitDrafts[k] = v;
  }
  vscodeApi.setState({ collapsed: [...collapsedIds], commitDrafts });
}

function saveCollapsed(): void {
  persistUiState();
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
const ARROW_UP_PATH = 'M3.47 7.78a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0l4.25 4.25a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018L9 4.81v8.44a.75.75 0 0 1-1.5 0V4.81L4.53 7.78a.75.75 0 0 1-1.06 0Z';
const DISCARD_PATH = 'M3.5 5.25 1.22 7.53a.75.75 0 0 0 0 1.06l2.28 2.28a.75.75 0 1 0 1.06-1.06L3.56 8.81h5.69a2.75 2.75 0 1 1 0 5.5H6.5a.75.75 0 0 0 0 1.5h2.75a4.25 4.25 0 0 0 0-8.5H3.56l1-1a.75.75 0 0 0-1.06-1.06Z';
const STASH_PATH = 'M1.75 2.5A1.75 1.75 0 0 1 3.5.75h9a1.75 1.75 0 0 1 1.75 1.75v11A1.75 1.75 0 0 1 12.5 15.25h-9a1.75 1.75 0 0 1-1.75-1.75Zm1.75-.25a.25.25 0 0 0-.25.25v6h2.6a.75.75 0 0 1 .69.46l.41.98a.75.75 0 0 0 .69.46h.72a.75.75 0 0 0 .69-.46l.41-.98a.75.75 0 0 1 .69-.46h2.6v-6a.25.25 0 0 0-.25-.25Zm9.25 7.75h-2.1l-.22.52a2.25 2.25 0 0 1-2.07 1.38h-.72a2.25 2.25 0 0 1-2.07-1.38l-.22-.52H3.25v3.5c0 .138.112.25.25.25h9a.25.25 0 0 0 .25-.25Z';
const CLOSE_PATH = 'M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z';
const DOCK_PATHS: Record<WorkingPanelPosition, string> = {
  bottom: 'M1.75 2A1.75 1.75 0 0 0 0 3.75v8.5C0 13.216.784 14 1.75 14h12.5A1.75 1.75 0 0 0 16 12.25v-8.5A1.75 1.75 0 0 0 14.25 2ZM1.5 3.75a.25.25 0 0 1 .25-.25h12.5a.25.25 0 0 1 .25.25V9h-13Z',
  top: 'M1.75 2A1.75 1.75 0 0 0 0 3.75v8.5C0 13.216.784 14 1.75 14h12.5A1.75 1.75 0 0 0 16 12.25v-8.5A1.75 1.75 0 0 0 14.25 2ZM1.5 7h13v5.25a.25.25 0 0 1-.25.25H1.75a.25.25 0 0 1-.25-.25Z',
  left: 'M1.75 2A1.75 1.75 0 0 0 0 3.75v8.5C0 13.216.784 14 1.75 14h12.5A1.75 1.75 0 0 0 16 12.25v-8.5A1.75 1.75 0 0 0 14.25 2ZM6 3.5h8.25a.25.25 0 0 1 .25.25v8.5a.25.25 0 0 1-.25.25H6Z',
  right: 'M1.75 2A1.75 1.75 0 0 0 0 3.75v8.5C0 13.216.784 14 1.75 14h12.5A1.75 1.75 0 0 0 16 12.25v-8.5A1.75 1.75 0 0 0 14.25 2ZM1.75 3.5H10v9H1.75a.25.25 0 0 1-.25-.25v-8.5a.25.25 0 0 1 .25-.25Z',
};
const DOCK_LABELS: Record<WorkingPanelPosition, string> = {
  top: 'Top',
  bottom: 'Bottom',
  left: 'Left',
  right: 'Right',
};
const PANEL_POSITIONS: WorkingPanelPosition[] = ['top', 'bottom', 'left', 'right'];
const DEFAULT_PANEL_SIZE_PCT = 42;
const SUPPORTS_POPOVER = typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
const SUPPORTS_ANCHOR_AREA = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area', 'block-end');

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
      vscodeApi.postMessage({ type: 'openGitTree', mainRoot: project.mainRoot, checkoutRoot: project.root });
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

let pendingStateAfterInteraction: SidebarState | undefined;
let popoverIdSeq = 0;

function hasOpenPopover(): boolean {
  if (!SUPPORTS_POPOVER) return false;
  try {
    return rootEl.querySelector('[popover]:popover-open') !== null;
  } catch {
    return false;
  }
}

function hidePopoverEl(panel: HTMLElement): void {
  if (SUPPORTS_POPOVER) {
    try {
      (panel as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
      return;
    } catch {
      // ignore if already closed
    }
  }
  panel.hidden = true;
}

function wireAnchoredPopover(trigger: HTMLButtonElement, panel: HTMLElement): void {
  const id = panel.id || `ac-popover-${++popoverIdSeq}`;
  panel.id = id;
  trigger.setAttribute('aria-expanded', 'false');

  if (SUPPORTS_POPOVER) {
    panel.setAttribute('popover', 'auto');
    trigger.setAttribute('popovertarget', id);
    panel.addEventListener('toggle', (ev: Event) => {
      const state = (ev as Event & { newState?: string }).newState;
      const isOpen = state === 'open';
      trigger.setAttribute('aria-expanded', String(isOpen));
      if (isOpen && !SUPPORTS_ANCHOR_AREA) {
        const t = trigger.getBoundingClientRect();
        const m = panel.getBoundingClientRect();
        const below = t.bottom + m.height + 4 <= window.innerHeight;
        const top = below ? t.bottom + 4 : Math.max(4, t.top - m.height - 4);
        const left = Math.max(4, Math.min(t.right - m.width, window.innerWidth - m.width - 4));
        panel.style.top = `${top}px`;
        panel.style.left = `${left}px`;
      }
      if (!isOpen && !hasOpenPopover() && !isResizingPanel && pendingStateAfterInteraction) {
        const next = pendingStateAfterInteraction;
        pendingStateAfterInteraction = undefined;
        render(next);
      }
    });
    return;
  }

  panel.hidden = true;
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const nextOpen = panel.hidden;
    panel.hidden = !nextOpen;
    trigger.setAttribute('aria-expanded', String(nextOpen));
  });
}

function populateGitProjectHeader(slot: HTMLElement, project: GitProjectView): void {
  slot.replaceChildren();
  setContext(slot, {
    webviewSection: 'git-project',
    projectId: project.id,
    root: project.checkoutRoot,
    mainRoot: project.mainRoot,
    dirty: !!project.diff?.dirty,
  });

  const identity = document.createElement('div');
  identity.className = 'git-project-identity';
  identity.appendChild(
    svgIcon(project.isWorktreeCheckout ? WORKTREE_PATH : REPO_PATH, `row-icon${project.isWorktreeCheckout ? ' worktree' : ''}`),
  );

  const title = document.createElement('h1');
  title.className = 'git-project-title';
  title.textContent = project.name;
  title.title = project.checkoutRoot;
  identity.appendChild(title);

  if (project.isWorktreeCheckout) {
    const wtPill = document.createElement('span');
    wtPill.className = 'worktree-pill';
    wtPill.textContent = 'worktree';
    identity.appendChild(wtPill);
  }

  const cur = project.currentBranch ?? (project.detachedHead ? 'Detached HEAD' : undefined);
  if (cur) {
    const br = document.createElement('span');
    br.className = 'branch-tag';
    br.textContent = cur;
    identity.appendChild(br);
  }
  slot.appendChild(identity);

  if (project.diff?.dirty) {
    slot.appendChild(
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
  slot.appendChild(addBtn);
}

function updatePushButton(btn: HTMLButtonElement, status: GitPushStatus): void {
  const ahead = status.aheadCount > 0 ? status.aheadCount : 0;
  const enabled = status.canPush && (ahead > 0 || status.needsPublish);
  btn.disabled = !enabled;
  btn.className = `push-btn${ahead > 0 ? ' has-ahead' : ''}`;

  let description: string;
  if (status.detachedHead) {
    description = 'Cannot push from detached HEAD';
  } else if (!status.hasHeadCommit) {
    description = 'No commits to push yet';
  } else if (status.remotes.length === 0) {
    description = 'No remote repository configured';
  } else if (status.needsPublish) {
    const target = status.remoteName ?? status.remotes[0];
    description =
      ahead > 0
        ? `Publish ${status.branch} to ${target} (${ahead} ${ahead === 1 ? 'commit' : 'commits'})`
        : `Publish ${status.branch} to ${target}`;
  } else if (ahead > 0) {
    const target = status.upstreamRef ?? status.remoteName ?? 'remote';
    const behindPart = status.behindCount > 0 ? ` (${status.behindCount} behind)` : '';
    description = `Push ${ahead} ${ahead === 1 ? 'commit' : 'commits'} to ${target}${behindPart}`;
  } else {
    const target = status.upstreamRef ?? status.remoteName ?? 'remote';
    description = `${status.branch ?? 'Branch'} is up to date with ${target}`;
  }
  btn.title = description;
  btn.setAttribute('aria-label', description);

  btn.replaceChildren();
  btn.appendChild(svgIcon(ARROW_UP_PATH, 'btn-icon'));
  const label = document.createElement('span');
  label.className = 'push-label';
  label.textContent = 'Push';
  btn.appendChild(label);
  if (ahead > 0) {
    const badge = document.createElement('span');
    badge.className = 'push-ahead';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = `↑${ahead}`;
    btn.appendChild(badge);
  }
}

function updateChangesToggleButton(btn: HTMLButtonElement, wt: GitWorkingTreeState): void {
  const count = wt.files.length;
  btn.setAttribute('aria-pressed', String(wt.panel.open));
  const label = count > 0 ? `Working Changes (${count})` : 'Working Changes';
  btn.title = wt.panel.open ? `Hide ${label}` : `Show ${label}`;
  btn.setAttribute('aria-label', btn.title);
  btn.replaceChildren();
  const text = document.createElement('span');
  text.textContent = 'Changes';
  btn.appendChild(text);
  if (count > 0) {
    const pill = document.createElement('span');
    pill.className = 'changes-count-pill';
    pill.setAttribute('aria-hidden', 'true');
    pill.textContent = String(count);
    btn.appendChild(pill);
  }
}

function workingFileStatusTitle(file: WorkingFileChange): string {
  if (file.conflicted) return 'Merge conflict';
  if (file.untracked) return 'Untracked';
  if (file.staged && file.unstaged) return 'Partially staged (staged + unstaged changes)';
  if (file.staged) return 'Staged';
  if (file.status === 'D') return 'Deleted';
  if (file.status === 'R') return 'Renamed';
  if (file.status === 'A') return 'Added';
  return 'Modified';
}

function populateWorkingFiles(container: HTMLElement, wt: GitWorkingTreeState): void {
  const prevScrollTop = container.scrollTop;
  container.replaceChildren();

  if (wt.error) {
    const err = document.createElement('div');
    err.className = 'working-empty-state is-error';
    err.textContent = wt.error;
    container.appendChild(err);
    return;
  }

  if (wt.files.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'working-empty-state';
    empty.textContent = wt.loading ? 'Loading working changes…' : 'Working tree clean.';
    container.appendChild(empty);
    return;
  }

  const ul = document.createElement('ul');
  ul.className = 'working-file-list';

  for (const file of wt.files) {
    const li = document.createElement('li');
    li.className = `working-file-item${file.staged && !file.unstaged ? ' is-staged' : file.staged && file.unstaged ? ' is-partial' : ''}`;

    const fullyStaged = file.staged && !file.unstaged;
    const partialStaged = file.staged && file.unstaged;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'working-checkbox';
    cb.checked = fullyStaged;
    cb.indeterminate = partialStaged;
    cb.disabled = file.conflicted;
    cb.setAttribute(
      'aria-label',
      fullyStaged
        ? `Unstage ${file.path}`
        : partialStaged
          ? `Stage remaining changes in ${file.path}`
          : `Stage ${file.path}`,
    );
    cb.title = fullyStaged
      ? `Staged — click to unstage ${file.path}`
      : partialStaged
        ? `Partially staged — click to stage remaining changes in ${file.path}`
        : `Click to stage ${file.path}`;
    cb.addEventListener('change', () => {
      cb.disabled = true;
      const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
      if (fullyStaged) {
        vscodeApi.postMessage({ type: 'unstageFiles', checkoutRoot: wt.checkoutRoot, paths });
      } else {
        vscodeApi.postMessage({ type: 'stageFiles', checkoutRoot: wt.checkoutRoot, paths });
      }
    });

    const fileBtn = document.createElement('button');
    fileBtn.type = 'button';
    fileBtn.className = 'working-file-btn';
    const slash = file.path.lastIndexOf('/');
    const baseName = slash >= 0 ? file.path.slice(slash + 1) : file.path;
    const dirName = slash >= 0 ? file.path.slice(0, slash) : '';
    const fullLabel = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    const statusDesc = workingFileStatusTitle(file);
    fileBtn.title = `${fullLabel} (${statusDesc}) — Click to view diff`;
    fileBtn.setAttribute('aria-label', `${fullLabel}, ${statusDesc}, view diff`);
    fileBtn.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'openWorkingFileDiff', checkoutRoot: wt.checkoutRoot, file });
    });

    const statusBadge = document.createElement('span');
    statusBadge.className = `commit-file-status status-${file.status.toLowerCase()}`;
    statusBadge.textContent = file.status;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'commit-file-name';
    nameSpan.textContent = baseName;

    fileBtn.append(statusBadge, nameSpan);

    if (dirName) {
      const dirSpan = document.createElement('span');
      dirSpan.className = 'commit-file-dir';
      dirSpan.textContent = dirName;
      fileBtn.appendChild(dirSpan);
    }

    if (partialStaged) {
      const partialTag = document.createElement('span');
      partialTag.className = 'working-partial-tag';
      partialTag.textContent = 'partial';
      fileBtn.appendChild(partialTag);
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
      if (stat.childNodes.length > 0) fileBtn.appendChild(stat);
    }

    const discardBtn = document.createElement('button');
    discardBtn.type = 'button';
    discardBtn.className = 'working-file-discard-btn';
    const discardLabel = file.untracked ? `Delete untracked file ${file.path}` : `Discard changes to ${file.path}`;
    discardBtn.setAttribute('aria-label', discardLabel);
    discardBtn.title = discardLabel;
    discardBtn.appendChild(svgIcon(DISCARD_PATH, 'btn-icon'));
    discardBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      vscodeApi.postMessage({
        type: 'discardWorkingChanges',
        checkoutRoot: wt.checkoutRoot,
        paths: [file.path],
      });
    });

    li.append(cb, fileBtn, discardBtn);
    ul.appendChild(li);
  }

  container.appendChild(ul);
  container.scrollTop = prevScrollTop;
}

function populateStashesControl(wrap: HTMLElement, wt: GitWorkingTreeState): void {
  wrap.replaceChildren();
  if (wt.stashes.length === 0) return;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'working-action-btn stashes-trigger-btn';
  trigger.setAttribute('aria-label', `Saved stashes (${wt.stashes.length})`);
  trigger.title = `Pop, apply, or drop saved stashes (${wt.stashes.length})`;
  trigger.textContent = `Stashes (${wt.stashes.length})`;

  const popover = document.createElement('div');
  popover.className = 'ac-popover stashes-popover';
  popover.setAttribute('aria-label', 'Saved stashes');

  const heading = document.createElement('div');
  heading.className = 'popover-heading';
  heading.textContent = `Saved Stashes (${wt.stashes.length})`;
  popover.appendChild(heading);

  const list = document.createElement('ul');
  list.className = 'stash-list';
  for (const stash of wt.stashes) {
    const li = document.createElement('li');
    li.className = 'stash-item';

    const info = document.createElement('div');
    info.className = 'stash-item-info';
    const msg = document.createElement('div');
    msg.className = 'stash-item-msg';
    msg.textContent = stash.message;
    msg.title = `${stash.ref}: ${stash.message}`;
    const meta = document.createElement('div');
    meta.className = 'stash-item-meta';
    meta.textContent = stash.relativeTime ? `${stash.ref} · ${stash.relativeTime}` : stash.ref;
    info.append(msg, meta);

    const actions = document.createElement('div');
    actions.className = 'stash-item-actions';

    const makeStashAction = (
      label: string,
      type: 'popStash' | 'applyStash' | 'dropStash',
      extraClass = '',
    ): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `commit-action-btn${extraClass ? ` ${extraClass}` : ''}`;
      btn.textContent = label;
      btn.setAttribute('aria-label', `${label} ${stash.ref}`);
      btn.addEventListener('click', () => {
        hidePopoverEl(popover);
        vscodeApi.postMessage({ type, checkoutRoot: wt.checkoutRoot, ref: stash.ref });
      });
      return btn;
    };

    actions.append(
      makeStashAction('Pop', 'popStash'),
      makeStashAction('Apply', 'applyStash'),
      makeStashAction('Drop', 'dropStash', 'is-danger'),
    );

    li.append(info, actions);
    list.appendChild(li);
  }
  popover.appendChild(list);

  wireAnchoredPopover(trigger, popover);
  wrap.append(trigger, popover);
}

function updateWorkingPanelDynamic(dom: GitTreeLiveDom, wt: GitWorkingTreeState): void {
  const total = wt.files.length;
  const fullyStagedCount = wt.files.filter((f) => f.staged && !f.unstaged).length;
  const anyStagedCount = wt.stagedCount;

  if (dom.panelCountBadge) {
    dom.panelCountBadge.textContent =
      total === 0 ? '0' : anyStagedCount > 0 ? `${anyStagedCount}/${total}` : String(total);
    dom.panelCountBadge.title =
      total === 0
        ? 'No uncommitted changes'
        : `${anyStagedCount} staged of ${total} changed ${total === 1 ? 'file' : 'files'}`;
  }

  if (dom.dockTriggerBtn) {
    dom.dockTriggerBtn.replaceChildren(svgIcon(DOCK_PATHS[wt.panel.position], 'btn-icon'));
    const label = `Panel position: ${DOCK_LABELS[wt.panel.position]}`;
    dom.dockTriggerBtn.title = label;
    dom.dockTriggerBtn.setAttribute('aria-label', label);
  }

  if (dom.dockOptionBtns) {
    for (const [pos, btn] of dom.dockOptionBtns) {
      btn.setAttribute('aria-pressed', String(pos === wt.panel.position));
    }
  }

  if (dom.stageAllCheckbox) {
    const allStaged = total > 0 && fullyStagedCount === total;
    const someStaged = total > 0 && anyStagedCount > 0 && !allStaged;
    dom.stageAllCheckbox.disabled = total === 0;
    dom.stageAllCheckbox.checked = allStaged;
    dom.stageAllCheckbox.indeterminate = someStaged;
    dom.stageAllCheckbox.setAttribute('aria-label', allStaged ? 'Unstage all files' : 'Stage all files');
  }

  if (dom.stageAllText) {
    dom.stageAllText.textContent =
      total > 0 && fullyStagedCount === total ? 'Unstage all' : 'Stage all';
  }

  if (dom.revertBtn) {
    dom.revertBtn.disabled = total === 0;
    const revertTitle =
      total === 0
        ? 'No uncommitted changes to revert'
        : anyStagedCount > 0
          ? `Discard ${anyStagedCount} checked/staged ${anyStagedCount === 1 ? 'file' : 'files'} back to HEAD`
          : `Discard all ${total} uncommitted ${total === 1 ? 'change' : 'changes'}`;
    dom.revertBtn.title = revertTitle;
    dom.revertBtn.setAttribute('aria-label', revertTitle);
  }

  if (dom.stashBtn) {
    const canStash = total > 0 && wt.pushStatus.hasHeadCommit;
    dom.stashBtn.disabled = !canStash;
    dom.stashBtn.title = !wt.pushStatus.hasHeadCommit
      ? 'Make an initial commit before stashing changes'
      : total === 0
        ? 'No uncommitted changes to stash'
        : 'Stash all uncommitted changes (including untracked files)';
  }

  if (dom.stashesWrap) {
    populateStashesControl(dom.stashesWrap, wt);
  }

  if (dom.filesContainer) {
    populateWorkingFiles(dom.filesContainer, wt);
  }

  if (dom.commitSubmitBtn) {
    dom.commitSubmitBtn.disabled = total === 0;
    dom.commitSubmitBtn.textContent = anyStagedCount > 0 ? `Commit (${anyStagedCount})` : 'Commit';
    dom.commitSubmitBtn.title =
      total === 0
        ? 'No uncommitted changes to commit'
        : anyStagedCount > 0
          ? `Commit ${anyStagedCount} staged ${anyStagedCount === 1 ? 'file' : 'files'} (Ctrl+Enter)`
          : 'Commit changes (will prompt to stage all files, Ctrl+Enter)';
  }
}

function buildResizeSplitter(
  workspace: HTMLElement,
  position: WorkingPanelPosition,
  initialSizePct: number,
): HTMLElement {
  const isVerticalAxis = position === 'top' || position === 'bottom';
  const splitter = document.createElement('div');
  splitter.className = `split-handle ${isVerticalAxis ? 'is-horizontal' : 'is-vertical'}`;
  splitter.setAttribute('role', 'separator');
  splitter.setAttribute('tabindex', '0');
  splitter.setAttribute('aria-orientation', isVerticalAxis ? 'horizontal' : 'vertical');
  splitter.setAttribute('aria-label', 'Resize working changes panel');
  splitter.setAttribute('aria-valuemin', '15');
  splitter.setAttribute('aria-valuemax', '75');
  splitter.setAttribute('aria-valuenow', String(initialSizePct));
  splitter.title = 'Drag to resize (double-click to reset)';

  let currentPct = initialSizePct;
  const applyPct = (pct: number) => {
    currentPct = Math.round(Math.max(15, Math.min(75, pct)));
    workspace.style.setProperty('--working-panel-size', `${currentPct}%`);
    splitter.setAttribute('aria-valuenow', String(currentPct));
  };

  const commitPct = (pct: number) => {
    applyPct(pct);
    vscodeApi.postMessage({ type: 'setWorkingPanelPrefs', sizePct: currentPct });
  };

  splitter.addEventListener('dblclick', () => {
    commitPct(DEFAULT_PANEL_SIZE_PCT);
  });

  splitter.addEventListener('keydown', (e: KeyboardEvent) => {
    const step = 5;
    let next: number | undefined;
    if (e.key === 'Home') next = 15;
    else if (e.key === 'End') next = 75;
    else if (position === 'bottom') {
      if (e.key === 'ArrowUp') next = currentPct + step;
      else if (e.key === 'ArrowDown') next = currentPct - step;
    } else if (position === 'top') {
      if (e.key === 'ArrowDown') next = currentPct + step;
      else if (e.key === 'ArrowUp') next = currentPct - step;
    } else if (position === 'right') {
      if (e.key === 'ArrowLeft') next = currentPct + step;
      else if (e.key === 'ArrowRight') next = currentPct - step;
    } else if (position === 'left') {
      if (e.key === 'ArrowRight') next = currentPct + step;
      else if (e.key === 'ArrowLeft') next = currentPct - step;
    }
    if (next !== undefined) {
      e.preventDefault();
      commitPct(next);
    }
  });

  splitter.addEventListener('pointerdown', (startEvent: PointerEvent) => {
    if (startEvent.button !== 0) return;
    startEvent.preventDefault();
    isResizingPanel = true;
    splitter.classList.add('is-dragging');
    try {
      splitter.setPointerCapture(startEvent.pointerId);
    } catch {
      // ignore
    }

    const updateFromPointer = (ev: PointerEvent) => {
      const rect = workspace.getBoundingClientRect();
      if (isVerticalAxis) {
        if (rect.height <= 0) return;
        const raw =
          position === 'top'
            ? ((ev.clientY - rect.top) / rect.height) * 100
            : ((rect.bottom - ev.clientY) / rect.height) * 100;
        applyPct(raw);
      } else {
        if (rect.width <= 0) return;
        const raw =
          position === 'left'
            ? ((ev.clientX - rect.left) / rect.width) * 100
            : ((rect.right - ev.clientX) / rect.width) * 100;
        applyPct(raw);
      }
    };

    const finishDrag = (ev: PointerEvent) => {
      splitter.removeEventListener('pointermove', updateFromPointer);
      splitter.removeEventListener('pointerup', finishDrag);
      splitter.removeEventListener('pointercancel', finishDrag);
      try {
        splitter.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      splitter.classList.remove('is-dragging');
      isResizingPanel = false;
      commitPct(currentPct);
      if (!hasOpenPopover() && pendingStateAfterInteraction) {
        const next = pendingStateAfterInteraction;
        pendingStateAfterInteraction = undefined;
        render(next);
      }
    };

    splitter.addEventListener('pointermove', updateFromPointer);
    splitter.addEventListener('pointerup', finishDrag);
    splitter.addEventListener('pointercancel', finishDrag);
  });

  return splitter;
}

function buildWorkingChangesPanel(wt: GitWorkingTreeState): {
  panel: HTMLElement;
  panelCountBadge: HTMLElement;
  dockTriggerBtn: HTMLButtonElement;
  dockPopover: HTMLElement;
  dockOptionBtns: Map<WorkingPanelPosition, HTMLButtonElement>;
  stageAllCheckbox: HTMLInputElement;
  stageAllText: HTMLElement;
  revertBtn: HTMLButtonElement;
  stashBtn: HTMLButtonElement;
  stashesWrap: HTMLElement;
  filesContainer: HTMLElement;
  commitForm: HTMLFormElement;
  commitTextarea: HTMLTextAreaElement;
  commitError: HTMLElement;
  commitSubmitBtn: HTMLButtonElement;
} {
  const panel = document.createElement('section');
  panel.className = 'working-panel';
  panel.setAttribute('aria-label', 'Working Changes');

  // --- Panel header: title, count, dock position picker, hide button ---
  const panelHeader = document.createElement('div');
  panelHeader.className = 'working-panel-header';

  const headingWrap = document.createElement('div');
  headingWrap.className = 'working-panel-heading';
  const heading = document.createElement('h2');
  heading.className = 'working-panel-title';
  heading.textContent = 'Working Changes';
  const panelCountBadge = document.createElement('span');
  panelCountBadge.className = 'working-panel-count';
  headingWrap.append(heading, panelCountBadge);

  const headerControls = document.createElement('div');
  headerControls.className = 'working-panel-controls';

  const dockTriggerBtn = document.createElement('button');
  dockTriggerBtn.type = 'button';
  dockTriggerBtn.className = 'icon-btn';

  const dockPopover = document.createElement('div');
  dockPopover.className = 'ac-popover dock-popover';
  dockPopover.setAttribute('aria-label', 'Panel position');

  const dockTitle = document.createElement('div');
  dockTitle.className = 'popover-heading';
  dockTitle.textContent = 'Panel Position';
  dockPopover.appendChild(dockTitle);

  const dockGrid = document.createElement('div');
  dockGrid.className = 'dock-option-grid';
  dockGrid.setAttribute('role', 'group');
  dockGrid.setAttribute('aria-label', 'Choose working changes panel position');

  const dockOptionBtns = new Map<WorkingPanelPosition, HTMLButtonElement>();
  for (const pos of PANEL_POSITIONS) {
    const optBtn = document.createElement('button');
    optBtn.type = 'button';
    optBtn.className = 'dock-option-btn';
    optBtn.setAttribute('aria-pressed', String(pos === wt.panel.position));
    optBtn.appendChild(svgIcon(DOCK_PATHS[pos], 'btn-icon'));
    const optText = document.createElement('span');
    optText.textContent = DOCK_LABELS[pos];
    optBtn.appendChild(optText);
    optBtn.addEventListener('click', () => {
      hidePopoverEl(dockPopover);
      vscodeApi.postMessage({ type: 'setWorkingPanelPrefs', position: pos });
    });
    dockOptionBtns.set(pos, optBtn);
    dockGrid.appendChild(optBtn);
  }
  dockPopover.appendChild(dockGrid);
  wireAnchoredPopover(dockTriggerBtn, dockPopover);

  const hideBtn = document.createElement('button');
  hideBtn.type = 'button';
  hideBtn.className = 'icon-btn';
  hideBtn.setAttribute('aria-label', 'Hide working changes panel');
  hideBtn.title = 'Hide working changes panel';
  hideBtn.appendChild(svgIcon(CLOSE_PATH, 'btn-icon'));
  hideBtn.addEventListener('click', () => {
    vscodeApi.postMessage({ type: 'setWorkingPanelPrefs', open: false });
  });

  headerControls.append(dockTriggerBtn, dockPopover, hideBtn);
  panelHeader.append(headingWrap, headerControls);

  // --- Action bar: Stage all checkbox, Revert, Stash, Stashes ---
  const actionBar = document.createElement('div');
  actionBar.className = 'working-panel-actions';

  const stageAllLabel = document.createElement('label');
  stageAllLabel.className = 'stage-all-label';
  const stageAllCheckbox = document.createElement('input');
  stageAllCheckbox.type = 'checkbox';
  stageAllCheckbox.className = 'working-checkbox';
  stageAllCheckbox.addEventListener('change', () => {
    const liveWt = currentState?.gitProject?.commitGraph?.workingTree;
    if (!liveWt || liveWt.files.length === 0) return;
    const allStaged = liveWt.files.every((f) => f.staged && !f.unstaged);
    stageAllCheckbox.disabled = true;
    if (allStaged) {
      vscodeApi.postMessage({ type: 'unstageAll', checkoutRoot: liveWt.checkoutRoot });
    } else {
      vscodeApi.postMessage({ type: 'stageAll', checkoutRoot: liveWt.checkoutRoot });
    }
  });
  const stageAllText = document.createElement('span');
  stageAllText.textContent = 'Stage all';
  stageAllLabel.append(stageAllCheckbox, stageAllText);

  const actionBtns = document.createElement('div');
  actionBtns.className = 'working-action-btns';

  const revertBtn = document.createElement('button');
  revertBtn.type = 'button';
  revertBtn.className = 'working-action-btn';
  revertBtn.appendChild(svgIcon(DISCARD_PATH, 'btn-icon'));
  const revertLabel = document.createElement('span');
  revertLabel.textContent = 'Revert';
  revertBtn.appendChild(revertLabel);
  revertBtn.addEventListener('click', () => {
    const liveWt = currentState?.gitProject?.commitGraph?.workingTree;
    if (!liveWt || liveWt.files.length === 0) return;
    const stagedPaths = liveWt.files.filter((f) => f.staged).map((f) => f.path);
    vscodeApi.postMessage({
      type: 'discardWorkingChanges',
      checkoutRoot: liveWt.checkoutRoot,
      ...(stagedPaths.length > 0 ? { paths: stagedPaths } : {}),
    });
  });

  const stashBtn = document.createElement('button');
  stashBtn.type = 'button';
  stashBtn.className = 'working-action-btn';
  stashBtn.appendChild(svgIcon(STASH_PATH, 'btn-icon'));
  const stashLabel = document.createElement('span');
  stashLabel.textContent = 'Stash';
  stashBtn.appendChild(stashLabel);
  stashBtn.addEventListener('click', () => {
    const liveWt = currentState?.gitProject?.commitGraph?.workingTree;
    if (!liveWt) return;
    vscodeApi.postMessage({ type: 'stashChanges', checkoutRoot: liveWt.checkoutRoot });
  });

  const stashesWrap = document.createElement('div');
  stashesWrap.className = 'stashes-wrap';

  actionBtns.append(revertBtn, stashBtn, stashesWrap);
  actionBar.append(stageAllLabel, actionBtns);

  // --- Scrollable file list ---
  const filesContainer = document.createElement('div');
  filesContainer.className = 'working-files-container';

  // --- Commit form ---
  const commitForm = document.createElement('form');
  commitForm.className = 'working-commit-form';
  commitForm.noValidate = true;

  const msgId = 'working-commit-message';
  const msgLabel = document.createElement('label');
  msgLabel.htmlFor = msgId;
  msgLabel.className = 'visually-hidden';
  msgLabel.textContent = 'Commit message';

  const commitTextarea = document.createElement('textarea');
  commitTextarea.id = msgId;
  commitTextarea.name = 'message';
  commitTextarea.className = 'working-commit-input';
  commitTextarea.rows = 2;
  commitTextarea.placeholder = 'Commit message (Ctrl+Enter to commit)';
  commitTextarea.value = draftCommitMessages.get(wt.checkoutRoot) ?? '';

  const commitError = document.createElement('div');
  commitError.className = 'working-commit-error';
  commitError.setAttribute('role', 'status');
  commitError.setAttribute('aria-live', 'polite');

  commitTextarea.addEventListener('input', () => {
    const liveRoot = currentState?.gitProject?.commitGraph?.workingTree?.checkoutRoot ?? wt.checkoutRoot;
    draftCommitMessages.set(liveRoot, commitTextarea.value);
    persistUiState();
    if (commitError.textContent) {
      commitError.textContent = '';
      commitTextarea.removeAttribute('aria-invalid');
    }
  });

  commitTextarea.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) return;
      commitForm.requestSubmit();
    }
  });

  const commitFooter = document.createElement('div');
  commitFooter.className = 'working-commit-footer';

  const commitSubmitBtn = document.createElement('button');
  commitSubmitBtn.type = 'submit';
  commitSubmitBtn.className = 'primary-btn working-commit-btn';
  commitSubmitBtn.textContent = 'Commit';

  commitFooter.append(commitSubmitBtn);
  commitForm.append(msgLabel, commitTextarea, commitError, commitFooter);

  commitForm.addEventListener('submit', (e: SubmitEvent) => {
    e.preventDefault();
    const liveWt = currentState?.gitProject?.commitGraph?.workingTree;
    if (!liveWt) return;
    const trimmed = commitTextarea.value.trim();
    if (!trimmed) {
      commitError.textContent = 'Enter a commit message.';
      commitTextarea.setAttribute('aria-invalid', 'true');
      commitTextarea.focus();
      return;
    }
    commitError.textContent = '';
    commitTextarea.removeAttribute('aria-invalid');
    vscodeApi.postMessage({
      type: 'commitChanges',
      checkoutRoot: liveWt.checkoutRoot,
      message: commitTextarea.value,
    });
  });

  panel.append(panelHeader, actionBar, filesContainer, commitForm);

  return {
    panel,
    panelCountBadge,
    dockTriggerBtn,
    dockPopover,
    dockOptionBtns,
    stageAllCheckbox,
    stageAllText,
    revertBtn,
    stashBtn,
    stashesWrap,
    filesContainer,
    commitForm,
    commitTextarea,
    commitError,
    commitSubmitBtn,
  };
}

function patchGitTreeLive(project: GitProjectView): boolean {
  const dom = gitTreeDom;
  const tree = project.commitGraph;
  const wt = tree?.workingTree;
  if (!dom || !tree || !wt) return false;
  if (
    dom.mainRoot !== project.mainRoot ||
    dom.checkoutRoot !== project.checkoutRoot ||
    dom.position !== wt.panel.position ||
    dom.panelOpen !== wt.panel.open
  ) {
    return false;
  }

  populateGitProjectHeader(dom.projectHeaderSlot, project);
  dom.scopeAllBtn.setAttribute('aria-pressed', String(tree.scope === 'all'));
  dom.scopeCurrentBtn.setAttribute('aria-pressed', String(tree.scope === 'current'));
  updateChangesToggleButton(dom.changesToggleBtn, wt);
  updatePushButton(dom.pushBtn, wt.pushStatus);

  if (!isResizingPanel) {
    dom.workspace.style.setProperty('--working-panel-size', `${wt.panel.sizePct}%`);
    dom.splitter?.setAttribute('aria-valuenow', String(wt.panel.sizePct));
  }

  const prevCommitScroll = dom.commitPane.scrollTop;
  dom.commitPane.replaceChildren(renderCommitGraph(tree, project.mainRoot));
  dom.commitPane.scrollTop = prevCommitScroll;

  if (wt.panel.open) {
    updateWorkingPanelDynamic(dom, wt);
  }
  return true;
}

function renderGitView(project: GitProjectView): {
  header: HTMLElement;
  body: HTMLElement;
  backBtn: HTMLButtonElement;
  branchesTab: HTMLButtonElement;
  treeTab: HTMLButtonElement;
  liveDom?: GitTreeLiveDom;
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
  populateGitProjectHeader(projectHeader, project);
  header.appendChild(projectHeader);

  if (project.subView === 'tree' && project.commitGraph && project.commitGraph.workingTree) {
    const tree = project.commitGraph;
    const wt = project.commitGraph.workingTree;

    const toolbar = document.createElement('div');
    toolbar.className = 'git-tree-toolbar';

    const scopeGroup = document.createElement('div');
    scopeGroup.className = 'git-tree-toolbar-group';
    scopeGroup.setAttribute('role', 'group');
    scopeGroup.setAttribute('aria-label', 'Commit history scope');

    const makeScopeBtn = (labelText: string, scope: 'all' | 'current'): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scope-btn';
      btn.setAttribute('aria-pressed', String(tree.scope === scope));
      btn.textContent = labelText;
      btn.addEventListener('click', () => {
        const curScope = currentState?.gitProject?.commitGraph?.scope;
        if (curScope !== scope) {
          vscodeApi.postMessage({ type: 'setGitTreeScope', scope });
        }
      });
      return btn;
    };

    const scopeAllBtn = makeScopeBtn('All branches', 'all');
    const scopeCurrentBtn = makeScopeBtn('Current branch', 'current');
    scopeGroup.append(scopeAllBtn, scopeCurrentBtn);

    const rightGroup = document.createElement('div');
    rightGroup.className = 'git-tree-toolbar-actions';
    rightGroup.setAttribute('role', 'group');
    rightGroup.setAttribute('aria-label', 'Working changes and push');

    const changesToggleBtn = document.createElement('button');
    changesToggleBtn.type = 'button';
    changesToggleBtn.className = 'scope-btn changes-toggle-btn';
    updateChangesToggleButton(changesToggleBtn, wt);
    changesToggleBtn.addEventListener('click', () => {
      const openNow = currentState?.gitProject?.commitGraph?.workingTree?.panel.open ?? wt.panel.open;
      vscodeApi.postMessage({ type: 'setWorkingPanelPrefs', open: !openNow });
    });

    const pushBtn = document.createElement('button');
    pushBtn.type = 'button';
    updatePushButton(pushBtn, wt.pushStatus);
    pushBtn.addEventListener('click', () => {
      const liveRoot = currentState?.gitProject?.commitGraph?.workingTree?.checkoutRoot ?? wt.checkoutRoot;
      vscodeApi.postMessage({ type: 'pushBranch', checkoutRoot: liveRoot });
    });

    rightGroup.append(changesToggleBtn, pushBtn);
    toolbar.append(scopeGroup, rightGroup);
    header.appendChild(toolbar);

    const workspace = document.createElement('main');
    workspace.className = `git-tree-workspace dock-${wt.panel.position}${wt.panel.open ? ' has-working-panel' : ''}`;
    workspace.style.setProperty('--working-panel-size', `${wt.panel.sizePct}%`);
    workspace.setAttribute('role', 'tabpanel');
    workspace.setAttribute('aria-labelledby', 'git-tab-tree');

    const commitPane = document.createElement('div');
    commitPane.className = 'commit-graph-pane';
    commitPane.appendChild(renderCommitGraph(tree, project.mainRoot));

    const liveDom: GitTreeLiveDom = {
      mainRoot: project.mainRoot,
      checkoutRoot: project.checkoutRoot,
      position: wt.panel.position,
      panelOpen: wt.panel.open,
      workspace,
      commitPane,
      projectHeaderSlot: projectHeader,
      scopeAllBtn,
      scopeCurrentBtn,
      changesToggleBtn,
      pushBtn,
    };

    if (wt.panel.open) {
      const splitter = buildResizeSplitter(workspace, wt.panel.position, wt.panel.sizePct);
      const built = buildWorkingChangesPanel(wt);
      liveDom.splitter = splitter;
      liveDom.panelCountBadge = built.panelCountBadge;
      liveDom.dockTriggerBtn = built.dockTriggerBtn;
      liveDom.dockPopover = built.dockPopover;
      liveDom.dockOptionBtns = built.dockOptionBtns;
      liveDom.stageAllCheckbox = built.stageAllCheckbox;
      liveDom.stageAllText = built.stageAllText;
      liveDom.revertBtn = built.revertBtn;
      liveDom.stashBtn = built.stashBtn;
      liveDom.stashesWrap = built.stashesWrap;
      liveDom.filesContainer = built.filesContainer;
      liveDom.commitForm = built.commitForm;
      liveDom.commitTextarea = built.commitTextarea;
      liveDom.commitError = built.commitError;
      liveDom.commitSubmitBtn = built.commitSubmitBtn;
      updateWorkingPanelDynamic(liveDom, wt);

      // Keep DOM order aligned with visual order so keyboard Tab flow matches layout.
      if (wt.panel.position === 'top' || wt.panel.position === 'left') {
        workspace.append(built.panel, splitter, commitPane);
      } else {
        workspace.append(commitPane, splitter, built.panel);
      }
    } else {
      workspace.append(commitPane);
    }

    return { header, body: workspace, backBtn, branchesTab, treeTab, liveDom };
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
  if (isResizingPanel || hasOpenPopover()) {
    pendingStateAfterInteraction = state;
    return;
  }

  const modeChanged = lastRenderedMode !== undefined && lastRenderedMode !== state.mode;
  const gitRootChanged =
    state.mode === 'git' &&
    (lastRenderedGitRoot !== state.gitProject?.mainRoot ||
      lastRenderedGitCheckoutRoot !== state.gitProject?.checkoutRoot);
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
  lastRenderedGitCheckoutRoot = state.gitProject?.checkoutRoot;
  lastRenderedGitSubView = state.gitProject?.subView;

  // In-place patch when already in Git Tree for the same repo/dock/open state to keep commit input focus & scroll intact.
  if (
    state.mode === 'git' &&
    state.gitProject &&
    state.gitProject.subView === 'tree' &&
    !transitionedToGit &&
    !subViewChanged &&
    patchGitTreeLive(state.gitProject)
  ) {
    return;
  }

  gitTreeDom = undefined;
  rootEl.classList.toggle('app-git-tree-layout', state.mode === 'git' && state.gitProject?.subView === 'tree');
  rootEl.replaceChildren();

  if (state.mode === 'git' && state.gitProject) {
    const viewLabel = state.gitProject.subView === 'tree' ? 'Git Tree' : 'Git Branch View';
    document.title = `${state.gitProject.name} ${viewLabel} — Agent Composer`;
    const { header, body, backBtn, branchesTab, treeTab, liveDom } = renderGitView(state.gitProject);
    gitTreeDom = liveDom;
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
  } else if (msg?.type === 'commitSucceeded' && msg.checkoutRoot) {
    draftCommitMessages.delete(msg.checkoutRoot);
    persistUiState();
    if (gitTreeDom && gitTreeDom.checkoutRoot === msg.checkoutRoot && gitTreeDom.commitTextarea) {
      gitTreeDom.commitTextarea.value = '';
      if (gitTreeDom.commitError) gitTreeDom.commitError.textContent = '';
      gitTreeDom.commitTextarea.removeAttribute('aria-invalid');
    }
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
