export type DispatchDecision = 'Confirmed' | 'Reassigning';

/**
 * Automated ride dispatch response controller.
 * Strictly enforces:
 * - input === 'accept' -> 'Confirmed'
 * - input === 'deny'   -> 'Reassigning'
 * - any other input    -> 'Reassigning' (default)
 */
export function evaluateDriverDispatchResponse(input: unknown): DispatchDecision {
  if (typeof input !== 'string') {
    return 'Reassigning';
  }
  const normalized = input.trim().toLowerCase();
  if (normalized === 'accept') {
    return 'Confirmed';
  }
  if (normalized === 'deny') {
    return 'Reassigning';
  }
  return 'Reassigning';
}
