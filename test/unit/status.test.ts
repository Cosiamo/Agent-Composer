import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  antigravityStatusUpdate,
  antigravityUsageFromPayload,
  claudeHookUpdate,
  codexNotifyUpdate,
  STATUS_LABELS,
} from '../../src/core/status';

test('claude hooks update status, session id, and last assistant response', () => {
  assert.deepEqual(claudeHookUpdate({ hook_event_name: 'SessionStart', session_id: 'S1' }), {
    status: 'idle',
    sessionId: 'S1',
  });
  assert.deepEqual(claudeHookUpdate({ hook_event_name: 'UserPromptSubmit' }), {
    status: 'working',
    conversationStarted: true,
  });
  assert.deepEqual(claudeHookUpdate({ hook_event_name: 'Notification', notification_type: 'permission_prompt' }), {
    status: 'needs-you',
  });
  assert.deepEqual(claudeHookUpdate({ hook_event_name: 'Stop', session_id: 'S2', last_assistant_message: 'Done!' }), {
    status: 'done',
    sessionId: 'S2',
    lastResponse: 'Done!',
  });
  assert.deepEqual(claudeHookUpdate({ hook_event_name: 'SessionEnd' }), { status: 'stopped' });
});

test('codex notify extracts thread id and final response', () => {
  assert.deepEqual(
    codexNotifyUpdate({ type: 'agent-turn-complete', 'thread-id': 'T1', 'last-assistant-message': 'Updated.' }),
    { status: 'done', conversationStarted: true, sessionId: 'T1', lastResponse: 'Updated.' },
  );
  assert.deepEqual(codexNotifyUpdate({ type: 'other' }), {});
});

test('antigravity status updates extract title, status, and live context_window usage', () => {
  const payload = {
    agent_state: 'working',
    conversation_id: 'C1',
    conversation_title: 'Refactor sidebar layout',
    model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
    context_window: {
      total_input_tokens: 42000,
      total_output_tokens: 8000,
      context_window_size: 1000000,
      used_percentage: 5.0,
      current_usage: { input_tokens: 40000, output_tokens: 500 },
    },
  };
  const update = antigravityStatusUpdate(payload, 'idle', 12345);
  assert.equal(update.status, 'working');
  assert.equal(update.conversationStarted, true);
  assert.equal(update.sessionId, 'C1');
  assert.equal(update.sessionTitle, 'Refactor sidebar layout');
  assert.deepEqual(update.usage, {
    model: 'Gemini 3 Pro',
    inputTokens: 42000,
    outputTokens: 8000,
    totalTokens: 50000,
    contextWindowSize: 1000000,
    contextUsedTokens: 40500,
    contextUsedPercent: 5.0,
    source: 'live',
    updatedAt: 12345,
  });

  // Clearing conversation clears usage and title
  const cleared = antigravityStatusUpdate({ agent_state: 'idle', conversation_id: '' }, 'done', 12346);
  assert.equal(cleared.status, 'idle');
  assert.equal(cleared.conversationStarted, false);
  assert.equal(cleared.usage, undefined);
  assert.equal(antigravityUsageFromPayload({}), undefined);
  assert.equal(STATUS_LABELS.stopped, 'Closed');
});
