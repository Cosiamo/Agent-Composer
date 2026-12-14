/** Longest text that may be typed into an agent's prompt in one go. */
export const MAX_INSERT_CHARS = 4096;

/**
 * Returns `text` if it is safe to type into an agent tab, otherwise undefined. Control characters are refused
 * outright: a newline or carriage return would submit the prompt, and escape sequences could drive the TUI.
 */
export function insertableText(text: unknown): string | undefined {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_INSERT_CHARS) return undefined;
  return /[\x00-\x1f\x7f]/.test(text) ? undefined : text;
}

/** Wraps text as a bracketed paste, so a TUI treats it as pasted text rather than as keystrokes. */
export function bracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}
