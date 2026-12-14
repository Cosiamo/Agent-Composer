import type { AgentRecord } from '../types';

/**
 * When a harness exits with an error right after launch, the stored session state was probably wrong.
 * Returns the change that makes one retry succeed, or undefined when there's nothing else to try.
 */
export function fallbackAfterFailedStart(
  r: Pick<AgentRecord, 'harness' | 'sessionId' | 'conversationStarted'>,
  newId: () => string,
): Partial<AgentRecord> | undefined {
  if (r.harness === 'claude') {
    return r.conversationStarted ? { conversationStarted: false, sessionId: newId() } : { conversationStarted: true };
  }
  return r.conversationStarted && r.sessionId ? { conversationStarted: false, sessionId: undefined } : undefined;
}
