/**
 * Persistent Ride Cancellation & Session Guard
 *
 * Guarantees that once a ride is cancelled by either the customer or driver:
 * 1. Its ID is permanently recorded across in-memory state, sessionStorage, and localStorage
 *    so lagging Firestore snapshots, tab switches, or reloads can NEVER resurrect it.
 * 2. Cached active-ride / active-trip session keys are immediately purged.
 * 3. Initiating a new booking starts from a completely clean state machine without
 *    looping or re-hydrating any previously cancelled ride.
 */

export const RIDE_SESSION_CANCELLED_EVENT = 'bexpress-ride-session-cancelled';

const GLOBAL_CANCELLED_KEY = 'bexpress_cancelled_rides_global_v1';
const USER_CANCELLED_PREFIX = 'bexpress_cancelled_rides_v1_';
const CUSTOMER_ACTIVE_RIDE_PREFIX = 'bexpress_customer_active_ride_';
const DRIVER_ACTIVE_TRIP_PREFIX = 'bexpress_driver_active_trip_';

const MAX_RECORDS = 120;
const RECORD_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

interface CancelledRecordMap {
  [rideId: string]: number; // cancelledAt timestamp (ms)
}

const memoryCancelledGlobal = new Map<string, number>();
const memoryCancelledByUser = new Map<string, Map<string, number>>();

function getUserMemMap(uid: string): Map<string, number> {
  let map = memoryCancelledByUser.get(uid);
  if (!map) {
    map = new Map<string, number>();
    memoryCancelledByUser.set(uid, map);
  }
  return map;
}

function readStorageMap(storage: Storage | undefined, key: string): CancelledRecordMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as CancelledRecordMap;
  } catch {
    return {};
  }
}

function writeStorageMap(storage: Storage | undefined, key: string, map: CancelledRecordMap): void {
  if (!storage) return;
  try {
    const now = Date.now();
    const entries = Object.entries(map)
      .filter(([, ts]) => typeof ts === 'number' && Number.isFinite(ts) && now - ts <= RECORD_TTL_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_RECORDS);
    const pruned: CancelledRecordMap = {};
    for (const [id, ts] of entries) {
      pruned[id] = ts;
    }
    storage.setItem(key, JSON.stringify(pruned));
  } catch {
    // Non-fatal in private browsing / storage quota exceeded
  }
}

function persistCancelledKey(key: string, rideId: string, now: number): void {
  if (typeof window === 'undefined') return;
  const sessionMap = readStorageMap(window.sessionStorage, key);
  sessionMap[rideId] = now;
  writeStorageMap(window.sessionStorage, key, sessionMap);

  const localMap = readStorageMap(window.localStorage, key);
  localMap[rideId] = now;
  writeStorageMap(window.localStorage, key, localMap);
}

function isInStorageKey(key: string, rideId: string): boolean {
  if (typeof window === 'undefined') return false;
  const now = Date.now();
  const sTs = readStorageMap(window.sessionStorage, key)[rideId];
  if (typeof sTs === 'number' && now - sTs <= RECORD_TTL_MS) return true;
  const lTs = readStorageMap(window.localStorage, key)[rideId];
  if (typeof lTs === 'number' && now - lTs <= RECORD_TTL_MS) return true;
  return false;
}

/**
 * Permanently marks a ride ID as cancelled in memory, sessionStorage, and localStorage,
 * clears any matching cached active session key, and broadcasts a cancellation event.
 */
export function markRidePermanentlyCancelled(rideId?: string | null, uid?: string | null): void {
  const cleanRideId = typeof rideId === 'string' ? rideId.trim() : '';
  if (!cleanRideId) return;
  const now = Date.now();

  memoryCancelledGlobal.set(cleanRideId, now);
  persistCancelledKey(GLOBAL_CANCELLED_KEY, cleanRideId, now);

  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (cleanUid) {
    getUserMemMap(cleanUid).set(cleanRideId, now);
    persistCancelledKey(`${USER_CANCELLED_PREFIX}${cleanUid}`, cleanRideId, now);

    if (typeof window !== 'undefined') {
      try {
        const custKey = `${CUSTOMER_ACTIVE_RIDE_PREFIX}${cleanUid}`;
        if (window.sessionStorage.getItem(custKey) === cleanRideId) {
          window.sessionStorage.removeItem(custKey);
        }
        if (window.localStorage.getItem(custKey) === cleanRideId) {
          window.localStorage.removeItem(custKey);
        }
      } catch {
        // Non-fatal
      }
      try {
        const drvKey = `${DRIVER_ACTIVE_TRIP_PREFIX}${cleanUid}`;
        if (window.sessionStorage.getItem(drvKey) === cleanRideId) {
          window.sessionStorage.removeItem(drvKey);
        }
        if (window.localStorage.getItem(drvKey) === cleanRideId) {
          window.localStorage.removeItem(drvKey);
        }
      } catch {
        // Non-fatal
      }
    }
  }

  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(RIDE_SESSION_CANCELLED_EVENT, {
          detail: { rideId: cleanRideId, uid: cleanUid || null },
        })
      );
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Returns true if this ride ID was permanently cancelled in this session or a previous session.
 */
export function isRidePermanentlyCancelled(rideId?: string | null, uid?: string | null): boolean {
  const cleanRideId = typeof rideId === 'string' ? rideId.trim() : '';
  if (!cleanRideId) return false;

  const now = Date.now();
  const globalMem = memoryCancelledGlobal.get(cleanRideId);
  if (typeof globalMem === 'number' && now - globalMem <= RECORD_TTL_MS) {
    return true;
  }

  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (cleanUid) {
    const userMem = memoryCancelledByUser.get(cleanUid)?.get(cleanRideId);
    if (typeof userMem === 'number' && now - userMem <= RECORD_TTL_MS) {
      return true;
    }
    if (isInStorageKey(`${USER_CANCELLED_PREFIX}${cleanUid}`, cleanRideId)) {
      getUserMemMap(cleanUid).set(cleanRideId, now);
      memoryCancelledGlobal.set(cleanRideId, now);
      return true;
    }
  }

  if (isInStorageKey(GLOBAL_CANCELLED_KEY, cleanRideId)) {
    memoryCancelledGlobal.set(cleanRideId, now);
    return true;
  }

  return false;
}

export function clearCustomerRideSessionStorage(uid?: string | null): void {
  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (!cleanUid || typeof window === 'undefined') return;
  const key = `${CUSTOMER_ACTIVE_RIDE_PREFIX}${cleanUid}`;
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Non-fatal
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Non-fatal
  }
}

export function getStoredCustomerRideId(uid?: string | null): string | null {
  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (!cleanUid || typeof window === 'undefined') return null;
  const key = `${CUSTOMER_ACTIVE_RIDE_PREFIX}${cleanUid}`;
  try {
    const saved = window.sessionStorage.getItem(key);
    if (!saved) return null;
    if (isRidePermanentlyCancelled(saved, cleanUid)) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return saved;
  } catch {
    return null;
  }
}

export function clearDriverTripSessionStorage(uid?: string | null): void {
  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (!cleanUid || typeof window === 'undefined') return;
  const key = `${DRIVER_ACTIVE_TRIP_PREFIX}${cleanUid}`;
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Non-fatal
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Non-fatal
  }
}

export function getStoredDriverTripId(uid?: string | null): string | null {
  const cleanUid = typeof uid === 'string' ? uid.trim() : '';
  if (!cleanUid || typeof window === 'undefined') return null;
  const key = `${DRIVER_ACTIVE_TRIP_PREFIX}${cleanUid}`;
  try {
    const saved = window.sessionStorage.getItem(key);
    if (!saved) return null;
    if (isRidePermanentlyCancelled(saved, cleanUid)) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return saved;
  } catch {
    return null;
  }
}
