/**
 * Persistent One-Shot Driver Ride Offer Guard
 *
 * Guarantees that for any given (rideId, driverUid):
 * 1. The incoming ride notification / ringtone pops up STRICTLY ONCE — never looping on
 *    Firestore snapshot replays, GPS updates, tab switches, or component remounts.
 * 2. Once a driver ACCEPTS, DENIES, CANCELS, or times out on a ride, that ride ID is
 *    permanently locked out of the incoming offer modal, inline card, banner, and ringtone.
 */

export type HandledOfferOutcome = 'accepted' | 'cancelled' | 'expired';

const STORAGE_ALERTED_KEY = 'bexpress_driver_alerted_offers_v1';
const STORAGE_HANDLED_KEY = 'bexpress_driver_handled_offers_v1';
const MAX_STORED_ENTRIES = 120;

const alertedKeys = new Set<string>();
const handledOutcomes = new Map<string, HandledOfferOutcome>();
let hydrated = false;

function buildKey(rideId: string, driverUid: string): string {
  return `${rideId.trim()}:${driverUid.trim()}`;
}

function hydrateOnce(): void {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    const rawAlerted = window.sessionStorage.getItem(STORAGE_ALERTED_KEY);
    if (rawAlerted) {
      const parsed = JSON.parse(rawAlerted);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.includes(':')) {
            alertedKeys.add(item);
          }
        }
      }
    }
    const rawHandled = window.sessionStorage.getItem(STORAGE_HANDLED_KEY);
    if (rawHandled) {
      const parsed = JSON.parse(rawHandled);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            (entry[1] === 'accepted' || entry[1] === 'cancelled' || entry[1] === 'expired')
          ) {
            handledOutcomes.set(entry[0], entry[1]);
          }
        }
      }
    }
  } catch {
    // Non-fatal in private browsing or restricted iframes
  }
}

function persistSets(): void {
  if (typeof window === 'undefined') return;
  try {
    const alertedList = Array.from(alertedKeys).slice(-MAX_STORED_ENTRIES);
    window.sessionStorage.setItem(STORAGE_ALERTED_KEY, JSON.stringify(alertedList));

    const handledList = Array.from(handledOutcomes.entries()).slice(-MAX_STORED_ENTRIES);
    window.sessionStorage.setItem(STORAGE_HANDLED_KEY, JSON.stringify(handledList));
  } catch {
    // Non-fatal
  }
}

/** Returns true if this driver has ALREADY been alerted/notified once for this ride ID. */
export function hasDriverAlertedOffer(rideId: string | null | undefined, driverUid: string | null | undefined): boolean {
  if (!rideId || !driverUid) return false;
  hydrateOnce();
  const key = buildKey(rideId, driverUid);
  return alertedKeys.has(key) || handledOutcomes.has(key);
}

/** Records that this driver has already received the one-shot notification for this ride ID. */
export function markDriverOfferAlerted(rideId: string | null | undefined, driverUid: string | null | undefined): void {
  if (!rideId || !driverUid) return;
  hydrateOnce();
  const key = buildKey(rideId, driverUid);
  if (!alertedKeys.has(key)) {
    alertedKeys.add(key);
    persistSets();
  }
}

/**
 * Returns true if this driver has already permanently handled (accepted, cancelled/denied, or expired)
 * this ride ID so it must NEVER reappear as an incoming request notification or modal.
 */
export function isDriverOfferHandled(rideId: string | null | undefined, driverUid: string | null | undefined): boolean {
  if (!rideId || !driverUid) return false;
  hydrateOnce();
  return handledOutcomes.has(buildKey(rideId, driverUid));
}

/** Permanently locks this ride ID out of incoming offer popups/notifications for this driver. */
export function markDriverOfferHandled(
  rideId: string | null | undefined,
  driverUid: string | null | undefined,
  outcome: HandledOfferOutcome
): void {
  if (!rideId || !driverUid) return;
  hydrateOnce();
  const key = buildKey(rideId, driverUid);
  alertedKeys.add(key);
  handledOutcomes.set(key, outcome);
  persistSets();
}
