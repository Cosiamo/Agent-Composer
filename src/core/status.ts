import type { AgentStatus, AgentUsage } from '../types';

export interface StatusUpdate {
  status?: AgentStatus;
  conversationStarted?: boolean;
  sessionId?: string;
  /** Live conversation title reported by the harness (Antigravity). */
  sessionTitle?: string;
  /** The agent's final reply of the turn that just ended. */
  lastResponse?: string;
  /** Live token/context usage snapshot reported by the harness (Antigravity). */
  usage?: AgentUsage;
}

export const STATUS_LABELS: Record<AgentStatus, string> = {
  starting: 'Starting',
  idle: 'Idle',
  working: 'Working',
  'needs-you': 'Needs you',
  done: 'Done',
  running: 'Running',
  stopped: 'Closed',
};

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * Maps a Claude Code hook payload (hook_event_name + fields) to an agent status change.
 */
export function claudeHookUpdate(payload: any): StatusUpdate {
  const update = claudeStatus(payload);
  if (typeof payload?.session_id === 'string' && payload.session_id) update.sessionId = payload.session_id;
  return update;
}

function claudeStatus(payload: any): StatusUpdate {
  switch (payload?.hook_event_name) {
    case 'SessionStart':
      if (payload.source === 'clear') return { status: 'idle', conversationStarted: false };
      if (payload.source === 'resume') return { status: 'idle', conversationStarted: true };
      return { status: 'idle' };
    case 'UserPromptSubmit':
      return { status: 'working', conversationStarted: true };
    case 'PreToolUse':
    case 'PostToolUse':
      return { status: 'working' };
    case 'Notification': {
      const type = payload.notification_type;
      if (type === 'permission_prompt') return { status: 'needs-you' };
      if (!type && /permission/i.test(String(payload.message ?? ''))) return { status: 'needs-you' };
      return {};
    }
    case 'Stop': {
      const reply = payload.last_assistant_message;
      return typeof reply === 'string' && reply.trim() ? { status: 'done', lastResponse: reply } : { status: 'done' };
    }
    case 'SessionEnd':
      return { status: 'stopped' };
    default:
      return {};
  }
}

/** Maps a Codex `notify` payload to an agent status change. */
export function codexNotifyUpdate(payload: any): StatusUpdate {
  if (payload?.type !== 'agent-turn-complete') return {};
  const update: StatusUpdate = { status: 'done', conversationStarted: true };
  if (typeof payload['thread-id'] === 'string') update.sessionId = payload['thread-id'];
  const reply = payload['last-assistant-message'];
  if (typeof reply === 'string' && reply.trim()) update.lastResponse = reply;
  return update;
}

/** Extracts live token/context usage from an Antigravity `title` / `statusLine` JSON payload, if present. */
export function antigravityUsageFromPayload(payload: any, now = Date.now()): AgentUsage | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const modelObj = payload.model;
  const model =
    typeof modelObj === 'string'
      ? modelObj.trim() || undefined
      : typeof modelObj?.display_name === 'string' && modelObj.display_name.trim()
        ? modelObj.display_name.trim()
        : typeof modelObj?.id === 'string' && modelObj.id.trim()
          ? modelObj.id.trim()
          : undefined;

  const cw = payload.context_window;
  const inputTokens = finiteNum(cw?.total_input_tokens);
  const outputTokens = finiteNum(cw?.total_output_tokens);
  const contextWindowSize = finiteNum(cw?.context_window_size);
  const contextUsedPercent = finiteNum(cw?.used_percentage);
  const currentIn = finiteNum(cw?.current_usage?.input_tokens);
  const currentOut = finiteNum(cw?.current_usage?.output_tokens);
  const contextUsedTokens =
    currentIn !== undefined ? currentIn + (currentOut ?? 0) : undefined;
  const totalTokens =
    inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined;

  if (
    model === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    contextWindowSize === undefined &&
    contextUsedPercent === undefined
  ) {
    return undefined;
  }

  return {
    ...(model ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindowSize && contextWindowSize > 0 ? { contextWindowSize } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextUsedPercent !== undefined ? { contextUsedPercent } : {}),
    source: 'live',
    updatedAt: now,
  };
}

/**
 * Maps an Antigravity CLI `title` / `statusLine` JSON payload to an agent status and usage update.
 */
export function antigravityStatusUpdate(payload: any, previousStatus?: AgentStatus, now = Date.now()): StatusUpdate {
  if (!payload || typeof payload !== 'object') return {};
  const update: StatusUpdate = {};
  const rawId =
    typeof payload.conversation_id === 'string'
      ? payload.conversation_id
      : typeof payload.session_id === 'string'
        ? payload.session_id
        : undefined;
  const convId = rawId?.trim() || undefined;
  if (convId) update.sessionId = convId;

  const rawTitle =
    typeof payload.conversation_title === 'string' ? payload.conversation_title.replace(/\s+/g, ' ').trim() : '';
  if (rawTitle) update.sessionTitle = rawTitle.length <= 100 ? rawTitle : `${rawTitle.slice(0, 99).trimEnd()}…`;

  const usage = antigravityUsageFromPayload(payload, now);
  if (usage) update.usage = usage;

  const state = typeof payload.agent_state === 'string' ? payload.agent_state : undefined;
  const wasActive = previousStatus === 'working' || previousStatus === 'needs-you' || previousStatus === 'done';

  if (payload.tool_confirmation_pending === true || state === 'reviewing' || state === 'authenticating') {
    update.status = 'needs-you';
  } else if (state === 'initializing') {
    update.status = 'starting';
  } else if (state === 'working' || state === 'tool_use') {
    update.status = 'working';
    update.conversationStarted = true;
  } else if (state === 'idle') {
    if (rawId === '' && wasActive) {
      // /clear or /new reset the active conversation inside the tab.
      update.status = 'idle';
      update.conversationStarted = false;
      update.sessionId = undefined;
      update.sessionTitle = undefined;
      update.usage = undefined;
    } else if (wasActive) {
      update.status = 'done';
      if (convId) update.conversationStarted = true;
    } else {
      update.status = 'idle';
      if (convId) update.conversationStarted = true;
    }
  } else if (state === 'error') {
    update.status = wasActive ? 'done' : 'idle';
  }
  return update;
}
