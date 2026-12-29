/**
 * Persistent One-Shot Driver Ride Offer Guard
 *
 * Guarantees that for any given (rideId, driverUid):
 * 1. The incoming ride notification / ringtone pops up STRICTLY ONCE — never looping on
 *    Firestore snapshot replays, GPS updates, tab switches, page reloads, or component remounts.
 * 2. Once a driver ACCEPTS, DENIES, CANCELS, or times out on a ride, that ride ID is
 *    permanently locked out of the incoming offer modal, inline card, banner, and ringtone
 *    across localStorage, sessionStorage, memory, and cross-component events.
 */

import { isRidePermanentlyCancelled } from './rideSessionGuard';

export type HandledOfferOutcome = 'accepted' | 'cancelled' | 'expired';

export const DRIVER_OFFER_HANDLED_EVENT = 'bexpress-driver-offer-handled';

const STORAGE_ALERTED_KEY = 'bexpress_driver_alerted_offers_v2';
const STORAGE_HANDLED_KEY = 'bexpress_driver_handled_offers_v2';
const LEGACY_ALERTED_KEY = 'bexpress_driver_alerted_offers_v1';
const LEGACY_HANDLED_KEY = 'bexpress_driver_handled_offers_v1';
const MAX_STORED_ENTRIES = 250;

const alertedKeys = new Set<string>();
const handledOutcomes = new Map<string, HandledOfferOutcome>();
let hydrated = false;

function buildKey(rideId: string, driverUid: string): string {
  return `${rideId.trim()}:${driverUid.trim()}`;
}

function readStorageList(storage: Storage | null, key: string): unknown[] | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function ingestFromStorage(storage: Storage | null): void {
  if (!storage) return;
  for (const key of [STORAGE_ALERTED_KEY, LEGACY_ALERTED_KEY]) {
    const list = readStorageList(storage, key);
    if (!list) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.includes(':')) {
        alertedKeys.add(item);
      }
    }
  }
  for (const key of [STORAGE_HANDLED_KEY, LEGACY_HANDLED_KEY]) {
    const list = readStorageList(storage, key);
    if (!list) continue;
    for (const entry of list) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        (entry[1] === 'accepted' || entry[1] === 'cancelled' || entry[1] === 'expired')
      ) {
        handledOutcomes.set(entry[0], entry[1]);
        alertedKeys.add(entry[0]);
      }
    }
  }
}

function hydrateOnce(): void {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    ingestFromStorage(window.localStorage);
  } catch {
    // Non-fatal in private browsing or restricted iframes
  }
  try {
    ingestFromStorage(window.sessionStorage);
  } catch {
    // Non-fatal
  }
}

function persistSets(): void {
  if (typeof window === 'undefined') return;
  const alertedList = JSON.stringify(Array.from(alertedKeys).slice(-MAX_STORED_ENTRIES));
  const handledList = JSON.stringify(Array.from(handledOutcomes.entries()).slice(-MAX_STORED_ENTRIES));
  try {
    window.localStorage.setItem(STORAGE_ALERTED_KEY, alertedList);
    window.localStorage.setItem(STORAGE_HANDLED_KEY, handledList);
  } catch {
    // Non-fatal
  }
  try {
    window.sessionStorage.setItem(STORAGE_ALERTED_KEY, alertedList);
    window.sessionStorage.setItem(STORAGE_HANDLED_KEY, handledList);
  } catch {
    // Non-fatal
  }
}

/** Returns true if this driver has ALREADY been alerted/notified once for this ride ID. */
export function hasDriverAlertedOffer(
  rideId: string | null | undefined,
  driverUid: string | null | undefined
): boolean {
  if (!rideId || !driverUid) return false;
  if (isRidePermanentlyCancelled(rideId, driverUid)) return true;
  hydrateOnce();
  const key = buildKey(rideId, driverUid);
  return alertedKeys.has(key) || handledOutcomes.has(key);
}

/** Records that this driver has already received the one-shot notification for this ride ID. */
export function markDriverOfferAlerted(
  rideId: string | null | undefined,
  driverUid: string | null | undefined
): void {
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
export function isDriverOfferHandled(
  rideId: string | null | undefined,
  driverUid: string | null | undefined
): boolean {
  if (!rideId || !driverUid) return false;
  if (isRidePermanentlyCancelled(rideId, driverUid)) return true;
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
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(DRIVER_OFFER_HANDLED_EVENT, {
          detail: { rideId: rideId.trim(), driverUid: driverUid.trim(), outcome },
        })
      );
    } catch {
      // Non-fatal
    }
  }
}
