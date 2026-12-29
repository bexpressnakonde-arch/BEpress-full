import {
  doc,
  runTransaction,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import {
  applyPromoDiscount,
  calculateNakondeFare,
  haversineKm,
  isPeakHourActive,
} from '../data/nakondePlaces';
import { db } from '../firebase';
import type {
  DriverProfile,
  DriverPublic,
  LatLngLiteral,
  PricingSettings,
  RideCategory,
  RideRecord,
  RideStatus,
  VehicleType,
} from '../types';
import { PICKUP_ZONE_RADIUS_METERS } from './passengerAlertChannel';
import {
  buildSafeRideAcceptancePlan,
  isRidePermanentlyCancelled,
  safeFormatNumber,
} from './rideSessionManager';

/**
 * Driver acceptance window before automatic silent revocation & re-dispatch to next nearest driver.
 */
export const DRIVER_ACCEPTANCE_TIMEOUT_MS = 30_000;

const RECOVERY_SNAPSHOT_PREFIX = 'bexpress_ride_recovery_snapshot_v1_';
const PENDING_TRANSITIONS_KEY = 'bexpress_pending_ride_transitions_v1';

export function isPreAcceptanceStatus(status?: string | null): boolean {
  return status === 'pending' || status === 'searching' || status === 'offered';
}

export function isPickupPhaseStatus(status?: string | null): boolean {
  return status === 'assigned' || status === 'accepted' || status === 'arriving';
}

export function isDropoffPhaseStatus(status?: string | null): boolean {
  return status === 'picked_up' || status === 'in_progress';
}

export function isActiveTrackingStatus(status?: string | null): boolean {
  return (
    status === 'assigned' ||
    status === 'accepted' ||
    status === 'arriving' ||
    status === 'picked_up' ||
    status === 'in_progress'
  );
}

export function isWithinPickupZone(
  distanceMeters: number | null | undefined,
  status?: string | null
): boolean {
  if (status === 'arriving') return true;
  return (
    typeof distanceMeters === 'number' &&
    Number.isFinite(distanceMeters) &&
    distanceMeters >= 0 &&
    distanceMeters <= PICKUP_ZONE_RADIUS_METERS
  );
}

// ============================================================================
// 1. ATOMIC SINGLE-DRIVER CLAIM & DISPATCH LOCKING (RACE CONDITION PREVENTION)
// ============================================================================

export type AtomicClaimResult =
  | {
      ok: true;
      rideId: string;
      driverUid: string;
      customerName: string;
      pickupName: string;
      etaMins: number;
      distanceKm: number;
      etaLabel: string;
    }
  | {
      ok: false;
      code:
        | 'INVALID_INPUT'
        | 'NOT_FOUND'
        | 'TERMINATED'
        | 'ALREADY_CLAIMED'
        | 'OFFER_REVOKED'
        | 'TX_ERROR';
      reason: string;
    };

/**
 * Atomically claims a ride inside a Firestore transaction:
 * - Verifies ride is not already locked, assigned, completed, or cancelled
 * - Sets status = 'assigned', dispatchLocked = true, driverId = driverUid, currentOfferDriverId = ''
 * - Immediately removes the request from all other drivers' feeds and prevents double-acceptance
 */
export async function claimRideAtomically(params: {
  offer?: Partial<RideRecord> | null;
  driver?: Partial<DriverProfile> | null;
  userUid?: string | null;
  userDisplayName?: string | null;
  userPhotoUrl?: string | null;
  coordCandidates?: Array<Partial<LatLngLiteral> | null | undefined>;
}): Promise<AtomicClaimResult> {
  const plan = buildSafeRideAcceptancePlan(params);
  if (!plan.ok) {
    return { ok: false, code: 'INVALID_INPUT', reason: plan.reason };
  }

  const rideRef = doc(db, 'rides', plan.rideId);
  try {
    const txOutcome = await runTransaction(db, async (tx) => {
      const snap = await tx.get(rideRef);
      if (!snap.exists()) {
        return { ok: false as const, code: 'NOT_FOUND' as const, reason: 'Ride request no longer exists.' };
      }
      const current = snap.data() as Partial<RideRecord>;
      if (current.status === 'cancelled' || current.status === 'completed') {
        return {
          ok: false as const,
          code: 'TERMINATED' as const,
          reason: 'Ride request was cancelled or already completed.',
        };
      }
      if (
        current.dispatchLocked === true ||
        (typeof current.driverId === 'string' && current.driverId.trim() !== '' && current.driverId !== plan.driverUid) ||
        !isPreAcceptanceStatus(current.status)
      ) {
        return {
          ok: false as const,
          code: 'ALREADY_CLAIMED' as const,
          reason: 'Ride already assigned to another driver.',
        };
      }
      if (
        typeof current.currentOfferDriverId === 'string' &&
        current.currentOfferDriverId.trim() !== '' &&
        current.currentOfferDriverId !== plan.driverUid
      ) {
        return {
          ok: false as const,
          code: 'OFFER_REVOKED' as const,
          reason: 'This ride offer expired and was reassigned.',
        };
      }

      tx.update(rideRef, {
        ...plan.rideUpdatePayload,
        status: 'assigned',
        dispatchLocked: true,
        assignedAt: Date.now(),
        offerExpiresAt: 0,
      });

      return { ok: true as const };
    });

    if (!txOutcome.ok) {
      return txOutcome;
    }

    return {
      ok: true,
      rideId: plan.rideId,
      driverUid: plan.driverUid,
      customerName: plan.customerName,
      pickupName: plan.pickupName,
      etaMins: plan.metrics.etaMins,
      distanceKm: plan.metrics.distanceKm,
      etaLabel: plan.metrics.etaLabel,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'TX_ERROR',
      reason: err instanceof Error ? err.message : 'Could not lock ride assignment.',
    };
  }
}

// ============================================================================
// 2. SILENT DRIVER ACCEPTANCE TIMEOUT RE-DISPATCH
// ============================================================================

/**
 * Atomically revokes an expired driver offer and silently re-dispatches to the
 * next nearest available driver (or 'searching' if none remain) without alerting
 * the passenger or touching any ride that has already been locked/assigned.
 */
export async function reDispatchTimedOutOfferAtomically(params: {
  rideId: string;
  customerId: string;
  freeDrivers: DriverPublic[];
}): Promise<'reassigned' | 'searching' | 'skipped'> {
  const { rideId, customerId, freeDrivers } = params;
  if (!rideId || !customerId) return 'skipped';

  const rideRef = doc(db, 'rides', rideId);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(rideRef);
      if (!snap.exists()) return 'skipped';
      const current = snap.data() as Partial<RideRecord>;

      // State Immutability: never re-offer a locked, assigned, completed, or cancelled ride
      if (
        current.dispatchLocked === true ||
        (typeof current.driverId === 'string' && current.driverId.trim() !== '') ||
        current.status !== 'offered'
      ) {
        return 'skipped';
      }

      const now = Date.now();
      if (
        typeof current.offerExpiresAt === 'number' &&
        current.offerExpiresAt > now
      ) {
        return 'skipped';
      }

      const alreadyOffered = new Set<string>(
        Array.isArray(current.offeredDriverIds) ? current.offeredDriverIds : []
      );
      if (current.currentOfferDriverId) {
        alreadyOffered.add(current.currentOfferDriverId);
      }

      const reqType = current.requestedVehicleType || 'car';
      const pickupCoord = {
        lat: Number(current.pickupLat ?? 0),
        lng: Number(current.pickupLng ?? 0),
      };

      const nextDriver = freeDrivers
        .filter((d) => {
          if (d.uid === customerId || alreadyOffered.has(d.uid)) return false;
          if (reqType !== 'any' && (d.vehicleType || 'car') !== reqType) return false;
          return true;
        })
        .sort((a, b) => haversineKm(pickupCoord, a) - haversineKm(pickupCoord, b))[0];

      if (nextDriver) {
        tx.update(rideRef, {
          status: 'offered',
          currentOfferDriverId: nextDriver.uid,
          offerExpiresAt: now + DRIVER_ACCEPTANCE_TIMEOUT_MS,
          offeredDriverIds: [...Array.from(alreadyOffered), nextDriver.uid].slice(-20),
          notificationSent: false,
          updatedAt: serverTimestamp(),
        });
        return 'reassigned';
      }

      tx.update(rideRef, {
        status: 'searching',
        currentOfferDriverId: '',
        offerExpiresAt: 0,
        offeredDriverIds: Array.from(alreadyOffered).slice(-20),
        notificationSent: false,
        updatedAt: serverTimestamp(),
      });
      return 'searching';
    });
  } catch {
    return 'skipped';
  }
}

// ============================================================================
// 3. CONNECTION DROPS & MID-RIDE STATE RECOVERY + PENDING TRANSITION QUEUE
// ============================================================================

export interface RideRecoveryTelemetry {
  traveledMeters: number;
  lastGpsCoord: LatLngLiteral | null;
}

export interface RideRecoverySnapshot {
  role: 'customer' | 'driver';
  userId: string;
  ride: RideRecord;
  telemetry?: RideRecoveryTelemetry;
  savedAt: number;
}

export function saveRideRecoverySnapshot(
  role: 'customer' | 'driver',
  userId: string,
  ride: RideRecord,
  telemetry?: RideRecoveryTelemetry
): void {
  if (typeof window === 'undefined' || !userId || !ride?.id) return;
  if (isRidePermanentlyCancelled(ride.id)) return;
  const payload: RideRecoverySnapshot = {
    role,
    userId,
    ride,
    telemetry,
    savedAt: Date.now(),
  };
  try {
    window.localStorage?.setItem(
      `${RECOVERY_SNAPSHOT_PREFIX}${role}_${userId}`,
      JSON.stringify(payload)
    );
  } catch {
    // Non-fatal storage quota / privacy mode
  }
}

export function loadRideRecoverySnapshot(
  role: 'customer' | 'driver',
  userId: string
): RideRecoverySnapshot | null {
  if (typeof window === 'undefined' || !userId) return null;
  try {
    const raw = window.localStorage?.getItem(`${RECOVERY_SNAPSHOT_PREFIX}${role}_${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RideRecoverySnapshot;
    if (!parsed?.ride?.id || parsed.userId !== userId) return null;
    if (isRidePermanentlyCancelled(parsed.ride.id)) {
      clearRideRecoverySnapshot(role, userId);
      return null;
    }
    // Expire snapshots older than 12 hours
    if (Date.now() - (parsed.savedAt || 0) > 12 * 60 * 60 * 1000) {
      clearRideRecoverySnapshot(role, userId);
      return null;
    }
    if (parsed.ride.status === 'completed' || parsed.ride.status === 'cancelled') {
      clearRideRecoverySnapshot(role, userId);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearRideRecoverySnapshot(
  role: 'customer' | 'driver',
  userId?: string | null
): void {
  if (typeof window === 'undefined') return;
  try {
    if (userId) {
      window.localStorage?.removeItem(`${RECOVERY_SNAPSHOT_PREFIX}${role}_${userId}`);
    } else {
      const prefix = `${RECOVERY_SNAPSHOT_PREFIX}${role}_`;
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(prefix)) keysToRemove.push(k);
      }
      for (const k of keysToRemove) window.localStorage.removeItem(k);
    }
  } catch {
    // Non-fatal
  }
}

interface QueuedRideTransition {
  id: string;
  rideId: string;
  patch: Record<string, unknown>;
  queuedAt: number;
}

function readPendingTransitions(): QueuedRideTransition[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage?.getItem(PENDING_TRANSITIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedRideTransition[]) : [];
  } catch {
    return [];
  }
}

function writePendingTransitions(list: QueuedRideTransition[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (list.length === 0) {
      window.localStorage?.removeItem(PENDING_TRANSITIONS_KEY);
    } else {
      window.localStorage?.setItem(PENDING_TRANSITIONS_KEY, JSON.stringify(list.slice(-25)));
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Queues a critical ride state transition locally if a network drop interrupts the write,
 * guaranteeing it replays immediately once connectivity returns.
 */
export function enqueueOfflineRideTransition(
  rideId: string,
  patch: Record<string, unknown>
): void {
  if (!rideId) return;
  const list = readPendingTransitions();
  list.push({
    id: `${rideId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    rideId,
    patch,
    queuedAt: Date.now(),
  });
  writePendingTransitions(list);
}

let flushInProgress = false;

export async function flushOfflineRideTransitions(): Promise<number> {
  if (flushInProgress || typeof window === 'undefined') return 0;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 0;
  const queued = readPendingTransitions();
  if (queued.length === 0) return 0;

  flushInProgress = true;
  let flushed = 0;
  const remaining: QueuedRideTransition[] = [];
  const now = Date.now();

  try {
    for (const item of queued) {
      // Drop stale transitions older than 4 hours
      if (now - item.queuedAt > 4 * 60 * 60 * 1000) continue;
      try {
        await updateDoc(doc(db, 'rides', item.rideId), {
          ...item.patch,
          updatedAt: serverTimestamp(),
        });
        flushed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        // If permission denied or already terminal, drop instead of retrying forever
        if (msg.includes('permission') || msg.includes('not-found') || msg.includes('missing')) {
          continue;
        }
        remaining.push(item);
      }
    }
    writePendingTransitions(remaining);
  } finally {
    flushInProgress = false;
  }

  return flushed;
}

/**
 * Helper to persist a ride state update resiliently: attempts live Firestore write first,
 * and if offline/network error occurs, persists into the automatic reconnect replay queue.
 */
export async function commitRideTransitionResilient(
  rideId: string,
  patch: Record<string, unknown>
): Promise<'committed' | 'queued'> {
  try {
    await updateDoc(doc(db, 'rides', rideId), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
    return 'committed';
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    const isOfflineOrTransient =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      msg.includes('unavailable') ||
      msg.includes('network') ||
      msg.includes('offline') ||
      msg.includes('timeout');
    if (isOfflineOrTransient) {
      enqueueOfflineRideTransition(rideId, patch);
      return 'queued';
    }
    throw err;
  }
}

// ============================================================================
// 4. RIDE COMPLETION & FINAL FARE CALCULATION (ACTUAL TIME + ACTUAL DISTANCE)
// ============================================================================

export interface FinalizedTripFare {
  actualDistanceKm: number;
  actualDurationMins: number;
  baseFareZmw: number;
  distanceChargeZmw: number;
  timeChargeZmw: number;
  peakSurchargeZmw: number;
  promoDiscountZmw: number;
  finalFareZmw: number;
}

/**
 * Calculates the final trip fare based on actual elapsed time (pickedUpAt -> completedAt)
 * and actual GPS distance traveled along the trip, preserving peak-hour & promo adjustments.
 */
export function computeFinalizedTripFare(params: {
  ride: RideRecord;
  pricing: PricingSettings;
  traveledMeters: number;
  completedAtMs: number;
}): FinalizedTripFare {
  const { ride, pricing, traveledMeters, completedAtMs } = params;

  const pickedUpMs =
    typeof ride.pickedUpAt === 'number' && ride.pickedUpAt > 0
      ? ride.pickedUpAt
      : completedAtMs - Math.max(1, ride.durationMins || 3) * 60_000;
  const elapsedMs = Math.max(60_000, completedAtMs - pickedUpMs);
  const actualDurationMins = Math.min(720, Math.max(1, Math.round(elapsedMs / 60_000)));

  // Use actual GPS distance traveled if the vehicle recorded real movement (>= 80m);
  // otherwise use the quoted route distance so stationary/indoor tests never bill K0
  const gpsDistanceKm = traveledMeters >= 80 ? traveledMeters / 1000 : 0;
  const quotedDistanceKm =
    typeof ride.distanceKm === 'number' && Number.isFinite(ride.distanceKm) && ride.distanceKm > 0
      ? ride.distanceKm
      : 0.4;
  const actualDistanceKm = Math.min(
    500,
    Math.max(
      0.1,
      Number(safeFormatNumber(gpsDistanceKm >= 0.08 ? gpsDistanceKm : quotedDistanceKm, 2, '0.4'))
    )
  );

  const vehicleType: VehicleType =
    ride.driverVehicleType ||
    (ride.requestedVehicleType && ride.requestedVehicleType !== 'any'
      ? ride.requestedVehicleType
      : 'car');
  const rideCategory: RideCategory | undefined = ride.rideCategory;

  const peakStatus = isPeakHourActive(pricing, completedAtMs);
  const peakApplied = Boolean(ride.peakHourApplied) || peakStatus.active;
  const fareCalc = calculateNakondeFare(
    ride.pickupName || 'Pickup',
    ride.dropoffName || 'Destination',
    'town',
    actualDistanceKm,
    pricing,
    vehicleType,
    rideCategory,
    completedAtMs
  );

  // Elapsed-time component: K1 per active minute beyond the quoted duration (capped cleanly)
  const billableExtraMins = Math.max(
    0,
    actualDurationMins - Math.max(2, Math.round(ride.durationMins || 2))
  );
  const timeChargeZmw = Math.min(150, Math.round(billableExtraMins * 1));

  const rawBaseFare =
    vehicleType === 'motorcycle'
      ? pricing.motoBaseFare ?? 15
      : vehicleType === 'truck'
        ? pricing.truckBaseFare ?? 80
        : pricing.baseFare ?? 20;
  const baseFareZmw = Math.min(fareCalc.baseBeforePeakZmw, Math.max(0, Math.round(rawBaseFare)));
  const peakSurchargeZmw = peakApplied ? Math.max(0, Math.round(fareCalc.peakSurchargeZmw)) : 0;
  const distanceChargeZmw = Math.max(0, Math.round(fareCalc.baseBeforePeakZmw - baseFareZmw));
  const subtotalBeforePromo = fareCalc.baseBeforePeakZmw + peakSurchargeZmw + timeChargeZmw;

  // Preserve promo discount percentage if ride had an active promo
  let promoDiscountZmw = 0;
  let finalFareZmw = subtotalBeforePromo;
  if (ride.promoCode && typeof ride.promoDiscountZmw === 'number' && ride.promoDiscountZmw > 0) {
    const inferredPercent =
      ride.priceZmw + ride.promoDiscountZmw > 0
        ? Math.min(
            50,
            Math.max(
              1,
              Math.round((ride.promoDiscountZmw / (ride.priceZmw + ride.promoDiscountZmw)) * 100)
            )
          )
        : 10;
    const discounted = applyPromoDiscount(subtotalBeforePromo, inferredPercent);
    promoDiscountZmw = Math.min(2000, Math.max(0, Math.round(discounted.discountZmw)));
    finalFareZmw = Math.min(10000, Math.max(0, Math.round(discounted.finalPriceZmw)));
  } else {
    finalFareZmw = Math.min(10000, Math.max(0, Math.round(subtotalBeforePromo)));
  }

  return {
    actualDistanceKm,
    actualDurationMins,
    baseFareZmw,
    distanceChargeZmw,
    timeChargeZmw,
    peakSurchargeZmw,
    promoDiscountZmw,
    finalFareZmw,
  };
}

/**
 * Helper to verify if a ride status is a valid terminal state.
 */
export function isTerminalRideStatus(status?: RideStatus | string | null): boolean {
  return status === 'completed' || status === 'cancelled';
}
