import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { NAKONDE_CENTER } from '../data/nakondePlaces';
import { db } from '../firebase';
import type {
  DriverProfile,
  LatLngLiteral,
  RideRecord,
  RouteMetrics,
  VehicleType,
} from '../types';
import { computeGeodeticDistanceKm, computeGeodeticDistanceMeters } from './geodetic';
import { computeBearingDegrees, normalizeGeoCoord } from './phoneLocation';

const CANCELLED_RIDE_IDS_KEY = 'bexpress_cancelled_ride_ids_v2';
const ACTIVE_RIDE_SESSION_KEY = 'bexpress_active_ride_session_v2';
const HANDLED_DRIVER_OFFERS_KEY = 'bexpress_handled_driver_offers_v2';
const NOTIFIED_DRIVER_OFFERS_KEY = 'bexpress_notified_driver_offers_v2';
const CUSTOMER_ANNOUNCED_ACCEPT_KEY = 'bexpress_customer_announced_accept_v2';
const RECOVERY_SNAPSHOT_KEY_PREFIX = 'bexpress_ride_recovery_snapshot_v1_';
const PENDING_TRANSITIONS_STORAGE_KEY = 'bexpress_pending_ride_transitions_v1';

export const RIDE_CANCELLED_EVENT_NAME = 'bexpress:ride-cancelled';

const LEGACY_STORAGE_KEYS_TO_PURGE = [
  ACTIVE_RIDE_SESSION_KEY,
  PENDING_TRANSITIONS_STORAGE_KEY,
  'bexpress_active_ride',
  'bexpress_active_ride_id',
  'bexpress_pending_ride',
  'bexpress_pending_ride_id',
  'bexpress_customer_ride_session',
  'bexpress_driver_active_ride',
  'bexpress_driver_pending_offer',
  'bexpress_last_booking_state',
];

const MAX_TRACKED_IDS = 120;

const ACTIVE_RIDE_STATUSES = new Set<string>([
  'pending',
  'searching',
  'offered',
  'active',
  'assigned',
  'accepted',
  'arriving',
  'picked_up',
  'in_progress',
]);

// In-memory mirrors so session state stays instantaneous even when browser storage is restricted
const memoryCancelledRideIds = new Set<string>();
const memoryHandledDriverOffers = new Set<string>();
const memoryNotifiedDriverOffers = new Set<string>();
const memoryCustomerAnnouncedRides = new Set<string>();

function readIdSetFromStorage(key: string, memorySet: Set<string>): Set<string> {
  if (typeof window === 'undefined') return memorySet;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    try {
      const raw = storage?.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            memorySet.add(item.trim());
          }
        }
      }
    } catch {
      // Ignore storage access or malformed JSON errors
    }
  }
  return memorySet;
}

function persistIdSetToStorage(key: string, memorySet: Set<string>): void {
  const bounded = Array.from(memorySet).slice(-MAX_TRACKED_IDS);
  memorySet.clear();
  for (const id of bounded) memorySet.add(id);

  if (typeof window === 'undefined') return;
  const serialized = JSON.stringify(bounded);
  for (const storage of [window.localStorage, window.sessionStorage]) {
    try {
      storage?.setItem(key, serialized);
    } catch {
      // Ignore storage quota or sandbox restrictions
    }
  }
}

export function isRideStatusActive(status?: string | null): boolean {
  return Boolean(status && ACTIVE_RIDE_STATUSES.has(status));
}

export function isRidePermanentlyCancelled(rideId?: string | null): boolean {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return false;
  return readIdSetFromStorage(CANCELLED_RIDE_IDS_KEY, memoryCancelledRideIds).has(clean);
}

/**
 * Permanently tombstones a ride ID across memory, localStorage, and sessionStorage,
 * wipes any cached active/pending booking keys & recovery snapshots, and dispatches a
 * synchronous window event so all mounted views drop the cancelled ride in the same tick.
 */
export function markRidePermanentlyCancelled(rideId?: string | null): void {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (clean) {
    readIdSetFromStorage(CANCELLED_RIDE_IDS_KEY, memoryCancelledRideIds);
    memoryCancelledRideIds.add(clean);
    persistIdSetToStorage(CANCELLED_RIDE_IDS_KEY, memoryCancelledRideIds);

    readIdSetFromStorage(HANDLED_DRIVER_OFFERS_KEY, memoryHandledDriverOffers);
    memoryHandledDriverOffers.add(clean);
    persistIdSetToStorage(HANDLED_DRIVER_OFFERS_KEY, memoryHandledDriverOffers);

    // Strip any queued offline transitions specifically targeting this cancelled ride
    if (typeof window !== 'undefined') {
      try {
        const raw = window.localStorage?.getItem(PENDING_TRANSITIONS_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const filtered = parsed.filter(
              (item) => item && typeof item.rideId === 'string' && item.rideId !== clean
            );
            if (filtered.length === 0) {
              window.localStorage.removeItem(PENDING_TRANSITIONS_STORAGE_KEY);
            } else {
              window.localStorage.setItem(PENDING_TRANSITIONS_STORAGE_KEY, JSON.stringify(filtered));
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }
  clearActiveRideBrowserStorage();

  if (clean && typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(RIDE_CANCELLED_EVENT_NAME, { detail: { rideId: clean } })
      );
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Subscribes to synchronous in-app ride cancellation broadcasts so global monitors
 * immediately drop cancelled rides without waiting for Firestore snapshot round-trips.
 */
export function subscribeToRideCancellationEvents(
  listener: (rideId: string) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (ev: Event) => {
    const rideId = (ev as CustomEvent<{ rideId?: string }>)?.detail?.rideId;
    if (typeof rideId === 'string' && rideId.trim()) {
      listener(rideId.trim());
    }
  };
  window.addEventListener(RIDE_CANCELLED_EVENT_NAME, handler);
  return () => {
    window.removeEventListener(RIDE_CANCELLED_EVENT_NAME, handler);
  };
}

/**
 * Purges all cached active or pending booking session keys, queued offline transitions,
 * and recovery snapshots across localStorage and sessionStorage without erasing permanent
 * cancellation tombstones.
 */
export function clearActiveRideBrowserStorage(): void {
  if (typeof window === 'undefined') return;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    if (!storage) continue;
    for (const key of LEGACY_STORAGE_KEYS_TO_PURGE) {
      try {
        storage.removeItem(key);
      } catch {
        // Ignore storage restrictions
      }
    }
    try {
      const recoveryKeys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(RECOVERY_SNAPSHOT_KEY_PREFIX)) {
          recoveryKeys.push(k);
        }
      }
      for (const k of recoveryKeys) {
        storage.removeItem(k);
      }
    } catch {
      // Ignore storage restrictions
    }
  }
}

export function recordActiveRideSession(rideId: string, role: 'customer' | 'driver'): void {
  const clean = rideId.trim();
  if (!clean || typeof window === 'undefined') return;
  const payload = JSON.stringify({ rideId: clean, role, updatedAt: Date.now() });
  try {
    window.sessionStorage?.setItem(ACTIVE_RIDE_SESSION_KEY, payload);
  } catch {
    // Non-fatal
  }
}

export function hasDriverHandledOffer(rideId?: string | null): boolean {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return false;
  if (isRidePermanentlyCancelled(clean)) return true;
  return readIdSetFromStorage(HANDLED_DRIVER_OFFERS_KEY, memoryHandledDriverOffers).has(clean);
}

export function markDriverHandledOffer(rideId?: string | null): void {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return;
  readIdSetFromStorage(HANDLED_DRIVER_OFFERS_KEY, memoryHandledDriverOffers);
  memoryHandledDriverOffers.add(clean);
  persistIdSetToStorage(HANDLED_DRIVER_OFFERS_KEY, memoryHandledDriverOffers);
}

export function hasDriverNotifiedOffer(rideId?: string | null): boolean {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return false;
  if (hasDriverHandledOffer(clean)) return true;
  return readIdSetFromStorage(NOTIFIED_DRIVER_OFFERS_KEY, memoryNotifiedDriverOffers).has(clean);
}

export function markDriverNotifiedOffer(rideId?: string | null): void {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return;
  readIdSetFromStorage(NOTIFIED_DRIVER_OFFERS_KEY, memoryNotifiedDriverOffers);
  memoryNotifiedDriverOffers.add(clean);
  persistIdSetToStorage(NOTIFIED_DRIVER_OFFERS_KEY, memoryNotifiedDriverOffers);
}

export function hasCustomerAnnouncedAcceptance(rideId?: string | null): boolean {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return false;
  return readIdSetFromStorage(CUSTOMER_ANNOUNCED_ACCEPT_KEY, memoryCustomerAnnouncedRides).has(
    clean
  );
}

export function markCustomerAnnouncedAcceptance(rideId?: string | null): void {
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) return;
  readIdSetFromStorage(CUSTOMER_ANNOUNCED_ACCEPT_KEY, memoryCustomerAnnouncedRides);
  memoryCustomerAnnouncedRides.add(clean);
  persistIdSetToStorage(CUSTOMER_ANNOUNCED_ACCEPT_KEY, memoryCustomerAnnouncedRides);
}

const ACTIVE_RIDE_STATUS_LIST = [
  'pending',
  'searching',
  'offered',
  'active',
  'assigned',
  'accepted',
  'arriving',
  'picked_up',
  'in_progress',
] as const;

/**
 * Terminates ALL lingering non-terminal bookings in Firestore for a customer
 * (except an optional newly created ride ID) so a fresh booking never collides with
 * or loops back a previously cancelled or abandoned request.
 * Filters strictly by active statuses so historical completed/cancelled trips never push active docs past limit().
 */
export async function terminateCustomerStaleBookings(
  customerId: string,
  excludeRideId?: string
): Promise<string[]> {
  const cleanUid = customerId.trim();
  if (!cleanUid) return [];

  clearActiveRideBrowserStorage();
  const terminatedIds: string[] = [];

  try {
    const snap = await getDocs(
      query(
        collection(db, 'rides'),
        where('customerId', '==', cleanUid),
        where('status', 'in', [...ACTIVE_RIDE_STATUS_LIST]),
        limit(25)
      )
    );

    const pendingDocs = snap.docs.filter((docSnap) => {
      if (excludeRideId && docSnap.id === excludeRideId) return false;
      const data = docSnap.data() as Partial<RideRecord>;
      return isRideStatusActive(data?.status);
    });

    if (pendingDocs.length === 0) return [];

    // Terminate each stale booking independently so one already-terminal doc cannot abort the rest
    await Promise.allSettled(
      pendingDocs.map(async (docSnap) => {
        const data = docSnap.data() as Partial<RideRecord>;
        const isPreAcceptance =
          data?.status === 'pending' || data?.status === 'searching' || data?.status === 'offered';
        markRidePermanentlyCancelled(docSnap.id);
        terminatedIds.push(docSnap.id);
        try {
          await updateDoc(doc(db, 'rides', docSnap.id), {
            status: 'cancelled',
            currentOfferDriverId: '',
            offerExpiresAt: 0,
            dispatchLocked: false,
            notificationSent: true,
            updatedAt: serverTimestamp(),
          });
        } catch {
          if (isPreAcceptance) {
            await deleteDoc(doc(db, 'rides', docSnap.id)).catch(() => {});
          }
        }
      })
    );
  } catch (err) {
    console.warn('Stale customer booking sweep encountered a non-fatal error:', err);
  }

  return terminatedIds;
}

/**
 * Permanently cancels a ride across memory, browser storage, and Firestore.
 * Strictly obeys firestore.rules affectedKeys for both Customer and Driver actors.
 */
export async function terminateRidePermanently(params: {
  ride: RideRecord;
  actor: 'customer' | 'driver';
  driverUid?: string;
}): Promise<void> {
  const { ride, actor, driverUid } = params;
  if (!ride?.id) {
    clearActiveRideBrowserStorage();
    return;
  }

  // 1. Immediately tombstone locally, wipe caches/recovery snapshots, & broadcast cancellation
  markRidePermanentlyCancelled(ride.id);

  // 2. Persist permanent cancellation to Firestore using the exact role-permitted keys
  if (actor === 'customer') {
    const isPreAcceptance =
      ride.status === 'pending' || ride.status === 'searching' || ride.status === 'offered';
    try {
      await updateDoc(doc(db, 'rides', ride.id), {
        status: 'cancelled',
        currentOfferDriverId: '',
        offerExpiresAt: 0,
        dispatchLocked: false,
        notificationSent: true,
        updatedAt: serverTimestamp(),
      });
    } catch (updateErr) {
      // Fallback for pre-acceptance rides: delete the pending/searching/offered document directly
      // so the passenger is NEVER trapped and any active driver notification immediately terminates
      if (isPreAcceptance) {
        try {
          await deleteDoc(doc(db, 'rides', ride.id));
        } catch {
          throw updateErr;
        }
      } else {
        throw updateErr;
      }
    }
    // Also sweep any lingering pending/searching/offered/active ghost bookings for this customer
    await terminateCustomerStaleBookings(ride.customerId, ride.id).catch(() => {});
    clearActiveRideBrowserStorage();
    return;
  }

  // Actor is Driver (either offered driver denying or assigned driver cancelling active trip)
  const isAssignedDriver = Boolean(driverUid && ride.driverId === driverUid);
  const existingOffered = Array.isArray(ride.offeredDriverIds) ? ride.offeredDriverIds : [];
  const nextOffered =
    driverUid && !existingOffered.includes(driverUid)
      ? [...existingOffered, driverUid].slice(-20)
      : existingOffered;

  try {
    if (isAssignedDriver) {
      await updateDoc(doc(db, 'rides', ride.id), {
        status: 'cancelled',
        currentOfferDriverId: '',
        dispatchLocked: false,
        notificationSent: true,
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'rides', ride.id), {
        status: 'cancelled',
        currentOfferDriverId: '',
        offeredDriverIds: nextOffered,
        notificationSent: true,
        updatedAt: serverTimestamp(),
      });
    }
  } finally {
    // Always release the driver's busy flag and revert dispatchStatus back to 'available' in the database
    if (driverUid) {
      const releasePayload = {
        isBusy: false,
        dispatchStatus: 'available' as const,
        updatedAt: serverTimestamp(),
      };
      await Promise.allSettled([
        updateDoc(doc(db, 'drivers', driverUid), releasePayload),
        updateDoc(doc(db, 'drivers_public', driverUid), releasePayload),
      ]);
    }
    clearActiveRideBrowserStorage();
  }
}

/**
 * Null-safe number formatting helper (eliminates any unguarded .toFixed() crashes).
 */
export function safeFormatNumber(
  value: number | null | undefined,
  digits = 1,
  fallback = '0.0'
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const safeDigits =
    typeof digits === 'number' && Number.isFinite(digits)
      ? Math.min(8, Math.max(0, Math.trunc(digits)))
      : 1;
  return value?.toFixed(safeDigits) ?? fallback;
}

/**
 * Extracts a validated WGS84 LatLngLiteral from any nullable/partial coordinate-bearing object.
 * Never throws or executes math on undefined objects.
 */
export function extractValidCoord(
  candidate?: Partial<LatLngLiteral> | null
): LatLngLiteral | null {
  if (!candidate || typeof candidate !== 'object') return null;
  return normalizeGeoCoord({
    lat: candidate?.lat,
    lng: candidate?.lng,
  });
}

/**
 * Extracts validated pickup or dropoff coordinates from a RideRecord safely via optional chaining.
 */
export function extractRidePointCoord(
  ride: Partial<RideRecord> | null | undefined,
  point: 'pickup' | 'dropoff'
): LatLngLiteral | null {
  if (!ride || typeof ride !== 'object') return null;
  return point === 'pickup'
    ? normalizeGeoCoord({ lat: ride?.pickupLat, lng: ride?.pickupLng })
    : normalizeGeoCoord({ lat: ride?.dropoffLat, lng: ride?.dropoffLng });
}

/**
 * Resolves the first valid WGS84 coordinate from an ordered list of nullable candidates.
 */
export function resolveFirstSafeCoord(
  ...candidates: Array<Partial<LatLngLiteral> | null | undefined>
): LatLngLiteral | null {
  for (const candidate of candidates) {
    const valid = extractValidCoord(candidate);
    if (valid) return valid;
  }
  return null;
}

/**
 * Resolves the first valid WGS84 coordinate, guaranteed to fall back to a validated default
 * (NAKONDE_CENTER if even the provided fallback is missing/invalid). Eliminates `!` assertions.
 */
export function resolveSafeCoordOrFallback(
  fallback?: Partial<LatLngLiteral> | null,
  ...candidates: Array<Partial<LatLngLiteral> | null | undefined>
): LatLngLiteral {
  const fromCandidates = resolveFirstSafeCoord(...candidates);
  if (fromCandidates) return fromCandidates;
  return extractValidCoord(fallback) ?? { lat: NAKONDE_CENTER.lat, lng: NAKONDE_CENTER.lng };
}

/**
 * Null-safe coordinate formatter (eliminates any unguarded lat/lng .toFixed() crashes).
 */
export function safeFormatCoords(
  coord?: Partial<LatLngLiteral> | null,
  digits = 5
): string {
  const valid = extractValidCoord(coord);
  if (!valid) return 'Waiting for GPS...';
  const latStr = safeFormatNumber(valid?.lat, digits, '0.00000');
  const lngStr = safeFormatNumber(valid?.lng, digits, '0.00000');
  return `${latStr}, ${lngStr}`;
}

export interface SafeDriveMetrics {
  distanceKm: number;
  distanceMeters: number;
  etaMins: number;
  distanceLabel: string;
  etaLabel: string;
  source: 'google_routes' | 'direct_estimate';
  hasValidCoords: boolean;
}

/**
 * Computes real-time drive distance and ETA minutes with full optional chaining
 * and null-safety checks across all coordinates and route metrics.
 * Guaranteed never to execute coordinate or metric math on an undefined object.
 */
export function computeSafeDriveMetrics(
  origin?: Partial<LatLngLiteral> | null,
  destination?: Partial<LatLngLiteral> | null,
  routeMetrics?: RouteMetrics | null,
  vehicleType?: VehicleType | null,
  options?: { allowZeroPickupEta?: boolean; pickupZoneMeters?: number }
): SafeDriveMetrics {
  const safeOrigin = extractValidCoord(origin);
  const safeDest = extractValidCoord(destination);
  const hasValidCoords = Boolean(safeOrigin && safeDest);
  const pickupZoneRadius = options?.pickupZoneMeters ?? 250;

  const directMeters =
    safeOrigin && safeDest
      ? Math.max(0, Math.round(computeGeodeticDistanceMeters(safeOrigin, safeDest)))
      : null;

  // Zero-minute ETA once driver enters the designated pickup zone
  if (
    options?.allowZeroPickupEta &&
    directMeters !== null &&
    directMeters <= pickupZoneRadius
  ) {
    const distKm = Math.max(0, Number(safeFormatNumber(directMeters / 1000, 2, '0.0')));
    return {
      distanceKm: distKm,
      distanceMeters: directMeters,
      etaMins: 0,
      distanceLabel: directMeters < 1000 ? `${directMeters} m` : `${safeFormatNumber(distKm, 1, '0.1')} km`,
      etaLabel: '0 mins (Nearby)',
      source: routeMetrics?.source === 'google_routes' ? 'google_routes' : 'direct_estimate',
      hasValidCoords: true,
    };
  }

  const rawRouteDist = routeMetrics?.distanceKm;
  const validRouteDist =
    typeof rawRouteDist === 'number' && Number.isFinite(rawRouteDist) && rawRouteDist >= 0
      ? rawRouteDist
      : null;

  const rawRouteMins = routeMetrics?.durationMins;
  const validRouteMins =
    typeof rawRouteMins === 'number' && Number.isFinite(rawRouteMins) && rawRouteMins > 0
      ? rawRouteMins
      : null;

  if (validRouteDist !== null && validRouteMins !== null) {
    const roundedDist = Math.max(0.1, Number(safeFormatNumber(validRouteDist, 1, '0.1')));
    const roundedMins = Math.max(1, Math.round(validRouteMins));
    return {
      distanceKm: roundedDist,
      distanceMeters: directMeters ?? Math.max(0, Math.round(roundedDist * 1000)),
      etaMins: roundedMins,
      distanceLabel: `${safeFormatNumber(roundedDist, 1, '0.1')} km`,
      etaLabel: roundedMins === 1 ? '1 min' : `${roundedMins} mins`,
      source: routeMetrics?.source === 'google_routes' ? 'google_routes' : 'direct_estimate',
      hasValidCoords,
    };
  }

  if (!safeOrigin || !safeDest) {
    return {
      distanceKm: 0.5,
      distanceMeters: 500,
      etaMins: 2,
      distanceLabel: '0.5 km',
      etaLabel: '2 mins',
      source: 'direct_estimate',
      hasValidCoords: false,
    };
  }

  const rawKm = computeGeodeticDistanceKm(safeOrigin, safeDest);
  const straightKm = Math.max(0.05, Number.isFinite(rawKm) ? rawKm : 0.05);
  // Apply realistic Nakonde road-network factor (~1.28x straight line)
  const roadKm = Math.max(0.1, Number(safeFormatNumber(straightKm * 1.28, 1, '0.1')));
  const avgSpeedKmh =
    vehicleType === 'motorcycle' ? 34 : vehicleType === 'truck' ? 24 : 30;
  const rawEta = (roadKm / avgSpeedKmh) * 60;
  const etaMins = Math.max(1, Number.isFinite(rawEta) ? Math.round(rawEta) : 2);

  return {
    distanceKm: roadKm,
    distanceMeters: directMeters ?? Math.max(0, Math.round(roadKm * 1000)),
    etaMins,
    distanceLabel: `${safeFormatNumber(roadKm, 1, '0.1')} km`,
    etaLabel: etaMins === 1 ? '1 min' : `${etaMins} mins`,
    source: 'direct_estimate',
    hasValidCoords: true,
  };
}

export interface SafePassengerProximity {
  distanceMeters: number;
  status: 'immediate' | 'approaching' | 'distant';
  passengerName: string;
  rideStatus: 'accepted' | 'arriving' | 'offered';
  bearingDeg?: number;
}

/**
 * Null-safe proximity calculation for the driver map during Blue Pickup mode.
 * Returns null cleanly whenever driver coordinates, ride, or pickup coordinates are missing.
 */
export function computeSafePassengerProximity(
  driverCoord?: Partial<LatLngLiteral> | null,
  ride?: Partial<RideRecord> | null
): SafePassengerProximity | null {
  if (!ride || ride?.status === 'picked_up' || ride?.status === 'in_progress') return null;
  const safeDriver = extractValidCoord(driverCoord);
  const safePickup = extractRidePointCoord(ride, 'pickup');
  if (!safeDriver || !safePickup) return null;

  const rawMeters = computeGeodeticDistanceMeters(safeDriver, safePickup);
  const distanceMeters = Number.isFinite(rawMeters) && rawMeters >= 0 ? Math.round(rawMeters) : 0;
  const status: 'immediate' | 'approaching' | 'distant' =
    distanceMeters <= 120 ? 'immediate' : distanceMeters <= 500 ? 'approaching' : 'distant';
  const rideStatus: 'accepted' | 'arriving' | 'offered' =
    ride?.status === 'arriving'
      ? 'arriving'
      : ride?.status === 'offered'
        ? 'offered'
        : 'accepted';
  const bearingDeg = computeBearingDegrees(safeDriver, safePickup);

  return {
    distanceMeters,
    status,
    passengerName: ride?.customerName?.trim() || 'Passenger',
    rideStatus,
    bearingDeg: typeof bearingDeg === 'number' && Number.isFinite(bearingDeg) ? bearingDeg : undefined,
  };
}

export type SafeRideAcceptancePlan =
  | {
      ok: true;
      rideId: string;
      driverUid: string;
      driverCoord: LatLngLiteral;
      pickupCoord: LatLngLiteral | null;
      metrics: SafeDriveMetrics;
      customerName: string;
      pickupName: string;
      rideUpdatePayload: {
        status: 'active';
        driverId: string;
        driverName: string;
        driverPhone: string;
        driverMomo: string;
        driverVehicleType: VehicleType;
        driverCar: string;
        driverPlate: string;
        driverPhoto: string;
        currentOfferDriverId: string;
        notificationSent: true;
        pickupEtaMins: number;
        pickupDistanceKm: number;
        pickupRouteMode: 'go_pick_customer';
        updatedAt: ReturnType<typeof serverTimestamp>;
      };
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Validates and constructs the complete Firestore ride-acceptance plan using strict
 * optional chaining and null-safety checks across offer, driver, user, and coordinate inputs.
 */
export function buildSafeRideAcceptancePlan(params: {
  offer?: Partial<RideRecord> | null;
  driver?: Partial<DriverProfile> | null;
  userUid?: string | null;
  userDisplayName?: string | null;
  userPhotoUrl?: string | null;
  coordCandidates?: Array<Partial<LatLngLiteral> | null | undefined>;
}): SafeRideAcceptancePlan {
  const rideId = typeof params?.offer?.id === 'string' ? params.offer.id.trim() : '';
  const driverUid = typeof params?.userUid === 'string' ? params.userUid.trim() : '';

  if (!rideId) {
    return { ok: false, reason: 'Invalid ride offer identifier.' };
  }
  if (!driverUid || !params?.driver) {
    return { ok: false, reason: 'Driver account is not ready.' };
  }
  if (params?.driver?.status !== 'active') {
    return { ok: false, reason: 'Driver profile must be active before accepting rides.' };
  }
  if (isRidePermanentlyCancelled(rideId) || hasDriverHandledOffer(rideId)) {
    return { ok: false, reason: 'Offer was already handled or cancelled.' };
  }

  const candidateList = Array.isArray(params?.coordCandidates) ? params.coordCandidates : [];
  const driverCoord = resolveSafeCoordOrFallback(
    NAKONDE_CENTER,
    ...candidateList,
    { lat: params?.driver?.lat, lng: params?.driver?.lng }
  );
  const pickupCoord = extractRidePointCoord(params?.offer, 'pickup');
  const vehicleType: VehicleType =
    params?.driver?.vehicleType === 'truck'
      ? 'truck'
      : params?.driver?.vehicleType === 'motorcycle'
        ? 'motorcycle'
        : 'car';

  const metrics = computeSafeDriveMetrics(driverCoord, pickupCoord, null, vehicleType);

  return {
    ok: true,
    rideId,
    driverUid,
    driverCoord,
    pickupCoord,
    metrics,
    customerName: params?.offer?.customerName?.trim() || 'Nakonde Passenger',
    pickupName: params?.offer?.pickupName?.trim() || 'Customer Pickup',
    rideUpdatePayload: {
      status: 'active',
      driverId: driverUid,
      driverName: params?.driver?.name?.trim() || params?.userDisplayName?.trim() || 'B-Express Driver',
      driverPhone: params?.driver?.phone?.trim() || '',
      driverMomo: params?.driver?.momoNumber?.trim() || params?.driver?.phone?.trim() || '',
      driverVehicleType: vehicleType,
      driverCar: params?.driver?.carModel?.trim() || 'B-Express Vehicle',
      driverPlate: params?.driver?.carPlate?.trim() || '',
      driverPhoto: params?.driver?.driverPhoto || params?.userPhotoUrl || '',
      currentOfferDriverId: '',
      notificationSent: true,
      pickupEtaMins: metrics.etaMins,
      pickupDistanceKm: metrics.distanceKm,
      pickupRouteMode: 'go_pick_customer',
      updatedAt: serverTimestamp(),
    },
  };
}
