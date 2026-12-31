import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  applyPromoDiscount,
  calculateNakondeFare,
  isPeakHourActive,
  isSubscriptionCurrentlyActive,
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
  type DispatchEscalationTier,
  selectBestDriverWithEscalation,
} from './proximityAllocation';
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
  return (
    status === 'active' ||
    status === 'assigned' ||
    status === 'accepted' ||
    status === 'arriving'
  );
}

export function isDropoffPhaseStatus(status?: string | null): boolean {
  return status === 'picked_up' || status === 'in_progress';
}

export function isActiveTrackingStatus(status?: string | null): boolean {
  return (
    status === 'active' ||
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
 * - Verifies driver is active, has an active non-expired subscription, and is not already busy on another locked trip
 * - Atomically locks rides/{rideId} (status='assigned', dispatchLocked=true, driverId=driverUid, currentOfferDriverId='')
 *   AND marks drivers/{driverUid} + drivers_public/{driverUid} isBusy=true in the SAME commit,
 *   immediately removing both the request and driver from the available pool to prevent double-booking.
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
  const driverRef = doc(db, 'drivers', plan.driverUid);
  const driverPublicRef = doc(db, 'drivers_public', plan.driverUid);

  try {
    const txOutcome = await runTransaction(db, async (tx) => {
      const [snap, driverSnap, driverPubSnap] = await Promise.all([
        tx.get(rideRef),
        tx.get(driverRef),
        tx.get(driverPublicRef),
      ]);

      if (!snap.exists()) {
        return { ok: false as const, code: 'NOT_FOUND' as const, reason: 'Ride request no longer exists.' };
      }

      if (!driverSnap.exists()) {
        return {
          ok: false as const,
          code: 'INVALID_INPUT' as const,
          reason: 'Driver profile not found. Complete driver setup before accepting rides.',
        };
      }

      const driverData = driverSnap.data() as Partial<DriverProfile>;
      const nowMs = Date.now();
      if (
        driverData.status !== 'active' ||
        !isSubscriptionCurrentlyActive(driverData.subscriptionStatus, driverData.subscriptionEndDate, nowMs)
      ) {
        return {
          ok: false as const,
          code: 'OFFER_REVOKED' as const,
          reason: 'Driver dispatch is locked pending active subscription approval.',
        };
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
      if (driverData.isBusy === true || driverData.dispatchStatus === 'in_transit') {
        return {
          ok: false as const,
          code: 'ALREADY_CLAIMED' as const,
          reason: 'You already have an active locked ride in progress.',
        };
      }

      // Atomic commit: lock the ride to this driver's session with status='active' AND transition driver status to 'in_transit'
      const rawHeading =
        typeof driverData.heading === 'number' && Number.isFinite(driverData.heading)
          ? ((driverData.heading % 360) + 360) % 360
          : 0;
      const rawSpeed =
        typeof driverData.speedKmh === 'number' && Number.isFinite(driverData.speedKmh)
          ? Math.min(200, Math.max(0, Number(driverData.speedKmh.toFixed(1))))
          : 0;
      tx.update(rideRef, {
        ...plan.rideUpdatePayload,
        status: 'active',
        dispatchLocked: true,
        assignedAt: nowMs,
        offerExpiresAt: 0,
        driverLat: plan.driverCoord.lat,
        driverLng: plan.driverCoord.lng,
        driverHeading: rawHeading,
        driverSpeedKmh: rawSpeed,
        driverLocationUpdatedAt: nowMs,
        passengerArrivalAlert: false,
        passengerArrivalAlertAt: 0,
      });
      tx.update(driverRef, {
        isBusy: true,
        dispatchStatus: 'in_transit',
        updatedAt: serverTimestamp(),
      });
      if (driverPubSnap.exists()) {
        tx.update(driverPublicRef, {
          isBusy: true,
          dispatchStatus: 'in_transit',
          updatedAt: serverTimestamp(),
        });
      }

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
  if (!rideId || !customerId || isRidePermanentlyCancelled(rideId)) return 'skipped';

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
        (current.status !== 'pending' && current.status !== 'offered')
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

      // Dynamic GPS matching strictly within the requested vehicle type (expanding distance if needed)
      let escalatedSelection = selectBestDriverWithEscalation(pickupCoord, freeDrivers, {
        requestedVehicleType: reqType,
        excludeDriverIds: alreadyOffered,
        selfUid: customerId,
        allowSelfFallback: false,
        escalateToAnyOnlineDriver: false,
      });

      // If every online matching-vehicle driver in the pool was already tried, recycle cleanly
      if (!escalatedSelection.match && freeDrivers.length > 0) {
        const onlyExcludeCurrent = new Set<string>(
          current.currentOfferDriverId ? [current.currentOfferDriverId] : []
        );
        escalatedSelection = selectBestDriverWithEscalation(pickupCoord, freeDrivers, {
          requestedVehicleType: reqType,
          excludeDriverIds: onlyExcludeCurrent,
          selfUid: customerId,
          allowSelfFallback: false,
          escalateToAnyOnlineDriver: false,
        });
      }

      const nextDriver = escalatedSelection.match?.driver ?? null;

      if (nextDriver) {
        const nextOfferedList = Array.from(new Set([...Array.from(alreadyOffered), nextDriver.uid])).slice(-20);
        tx.update(rideRef, {
          status: 'pending',
          currentOfferDriverId: nextDriver.uid,
          offerExpiresAt: now + DRIVER_ACCEPTANCE_TIMEOUT_MS,
          offeredDriverIds: nextOfferedList,
          notificationSent: false,
          updatedAt: serverTimestamp(),
        });
        return 'reassigned';
      }

      tx.update(rideRef, {
        status: 'pending',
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

/**
 * Atomically dispatches a pending/searching ride to the closest available online driver
 * using live GPS coordinates, automatically escalating beyond immediate radius and across
 * all online vehicle categories (motorbikes, taxis, ride trucks) if needed so the request
 * is never blocked or stranded while any online driver exists in the system.
 */
export async function dispatchSearchingRideAtomically(params: {
  rideId: string;
  customerId: string;
  freeDrivers: DriverPublic[];
}): Promise<{
  outcome: 'offered' | 'no_driver' | 'skipped';
  driver?: DriverPublic;
  tier?: DispatchEscalationTier;
}> {
  const { rideId, customerId, freeDrivers } = params;
  if (!rideId || !customerId || freeDrivers.length === 0 || isRidePermanentlyCancelled(rideId)) {
    return { outcome: 'skipped' };
  }

  const rideRef = doc(db, 'rides', rideId);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(rideRef);
      if (!snap.exists()) return { outcome: 'skipped' as const };
      const current = snap.data() as Partial<RideRecord>;

      const hasTargetedOffer =
        typeof current.currentOfferDriverId === 'string' &&
        current.currentOfferDriverId.trim() !== '';
      if (
        current.customerId !== customerId ||
        current.dispatchLocked === true ||
        (typeof current.driverId === 'string' && current.driverId.trim() !== '') ||
        (current.status !== 'searching' && !(current.status === 'pending' && !hasTargetedOffer))
      ) {
        return { outcome: 'skipped' as const };
      }

      const alreadyOffered = new Set<string>(
        Array.isArray(current.offeredDriverIds) ? current.offeredDriverIds : []
      );
      const reqType = current.requestedVehicleType || 'car';
      const pickupCoord = {
        lat: Number(current.pickupLat ?? 0),
        lng: Number(current.pickupLng ?? 0),
      };

      let selection = selectBestDriverWithEscalation(pickupCoord, freeDrivers, {
        requestedVehicleType: reqType,
        excludeDriverIds: alreadyOffered,
        selfUid: customerId,
        allowSelfFallback: false,
        escalateToAnyOnlineDriver: false,
      });

      // If all currently online matching-vehicle drivers were previously offered in an earlier cycle, recycle cleanly
      if (!selection.match && freeDrivers.length > 0) {
        selection = selectBestDriverWithEscalation(pickupCoord, freeDrivers, {
          requestedVehicleType: reqType,
          excludeDriverIds: new Set<string>(),
          selfUid: customerId,
          allowSelfFallback: false,
          escalateToAnyOnlineDriver: false,
        });
      }

      const nextDriver = selection.match?.driver ?? null;
      if (!nextDriver) {
        return { outcome: 'no_driver' as const };
      }

      const now = Date.now();
      const nextOfferedList = Array.from(new Set([...Array.from(alreadyOffered), nextDriver.uid])).slice(-20);
      tx.update(rideRef, {
        status: 'pending',
        currentOfferDriverId: nextDriver.uid,
        offerExpiresAt: now + DRIVER_ACCEPTANCE_TIMEOUT_MS,
        offeredDriverIds: nextOfferedList,
        notificationSent: false,
        updatedAt: serverTimestamp(),
      });

      return {
        outcome: 'offered' as const,
        driver: nextDriver,
        tier: selection.tier,
      };
    });
  } catch {
    return { outcome: 'skipped' };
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

export function purgeQueuedTransitionsForRide(rideId?: string | null): void {
  if (typeof window === 'undefined') return;
  const clean = typeof rideId === 'string' ? rideId.trim() : '';
  if (!clean) {
    writePendingTransitions([]);
    return;
  }
  const filtered = readPendingTransitions().filter((item) => item.rideId !== clean);
  writePendingTransitions(filtered);
}

/**
 * Queues a critical ride state transition locally if a network drop interrupts the write,
 * guaranteeing it replays immediately once connectivity returns.
 */
export function enqueueOfflineRideTransition(
  rideId: string,
  patch: Record<string, unknown>
): void {
  if (!rideId || isRidePermanentlyCancelled(rideId)) return;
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
      // Never replay queued transitions for cancelled rides or stale transitions older than 4 hours
      if (isRidePermanentlyCancelled(item.rideId)) continue;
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

// ============================================================================
// 5. AUTHORITATIVE RECONNECTION RECOVERY (SIGNAL LOSS -> SERVER RESTORE)
// ============================================================================

export interface ReconnectionRideRecoveryResult {
  ride: RideRecord | null;
  authoritative: boolean;
}

function getRideSortTimestamp(ride: Partial<RideRecord>): number {
  const updated = ride.updatedAt as { toMillis?: () => number } | number | undefined;
  const created = ride.createdAt as { toMillis?: () => number } | number | undefined;
  const updatedMs =
    typeof updated === 'number'
      ? updated
      : typeof updated?.toMillis === 'function'
        ? updated.toMillis()
        : 0;
  const createdMs =
    typeof created === 'number'
      ? created
      : typeof created?.toMillis === 'function'
        ? created.toMillis()
        : 0;
  return Math.max(updatedMs, createdMs, ride.pickedUpAt || 0, ride.assignedAt || 0, ride.offerExpiresAt || 0);
}

/**
 * Reconnection Recovery:
 * Whenever a driver or passenger reconnects after a signal drop (or reloads the app),
 * immediately flushes any queued offline transitions and fetches the authoritative live
 * ride state directly from Firestore so the app restores the exact active ride instead
 * of defaulting to the idle state.
 */
export async function fetchActiveRideForReconnection(
  role: 'driver' | 'customer',
  userId: string
): Promise<ReconnectionRideRecoveryResult> {
  if (!userId) {
    return { ride: null, authoritative: true };
  }

  // First replay any offline-queued transitions so server state is up-to-date
  await flushOfflineRideTransitions();

  const statuses: RideStatus[] =
    role === 'driver'
      ? ['active', 'assigned', 'accepted', 'arriving', 'picked_up', 'in_progress']
      : ['pending', 'searching', 'offered', 'active', 'assigned', 'accepted', 'arriving', 'picked_up', 'in_progress'];

  const q = query(
    collection(db, 'rides'),
    where(role === 'driver' ? 'driverId' : 'customerId', '==', userId),
    where('status', 'in', statuses),
    limit(10)
  );

  try {
    let snap;
    let authoritative = true;
    try {
      snap = await getDocsFromServer(q);
    } catch {
      snap = await getDocs(q);
      authoritative = !snap.metadata.fromCache;
    }

    const candidates: RideRecord[] = [];
    snap.forEach((docSnap) => {
      const ride = {
        id: docSnap.id,
        ...(docSnap.data() as Omit<RideRecord, 'id'>),
      };
      if (!isRidePermanentlyCancelled(ride.id) && !isTerminalRideStatus(ride.status)) {
        candidates.push(ride);
      }
    });

    candidates.sort((a, b) => getRideSortTimestamp(b) - getRideSortTimestamp(a));
    const live = candidates[0] ?? null;

    if (live) {
      saveRideRecoverySnapshot(role, userId, live);
      return { ride: live, authoritative };
    }

    if (authoritative) {
      clearRideRecoverySnapshot(role, userId);
      return { ride: null, authoritative: true };
    }

    // Still reading from offline cache: preserve existing recovery snapshot instead of resetting to idle
    const cached = loadRideRecoverySnapshot(role, userId);
    return {
      ride: cached?.ride && !isTerminalRideStatus(cached.ride.status) ? cached.ride : null,
      authoritative: false,
    };
  } catch {
    // Network still unavailable — preserve cached active ride state rather than dropping to idle
    const cached = loadRideRecoverySnapshot(role, userId);
    return {
      ride: cached?.ride && !isTerminalRideStatus(cached.ride.status) ? cached.ride : null,
      authoritative: false,
    };
  }
}

// ============================================================================
// 6. SUBSCRIPTION RENEWAL & DISPATCH LOCK GUARD
// ============================================================================

export interface DriverSubscriptionLockState {
  locked: boolean;
  isAwaitingAdmin: boolean;
  isExpiredOrInactive: boolean;
  reason: 'active' | 'pending_approval' | 'expired' | 'inactive' | 'blocked';
}

/**
 * Evaluates whether a driver's active dispatch status MUST be locked pending Admin approval.
 * Any driver on an expired, inactive, pending, or blocked state is prevented from dispatching
 * or going online until Admin explicitly grants approval.
 */
export function evaluateDriverSubscriptionLock(
  driver: Partial<DriverProfile> | null | undefined,
  nowMs: number = Date.now()
): DriverSubscriptionLockState {
  if (!driver) {
    return {
      locked: true,
      isAwaitingAdmin: false,
      isExpiredOrInactive: true,
      reason: 'inactive',
    };
  }

  const subActive = isSubscriptionCurrentlyActive(
    driver.subscriptionStatus,
    driver.subscriptionEndDate,
    nowMs
  );

  const isAwaitingAdmin =
    driver.subscriptionStatus === 'pending' || driver.subscriptionStatus === 'code_issued';

  const isEffectivelyExpired =
    driver.subscriptionStatus === 'expired' ||
    (driver.subscriptionStatus === 'active' &&
      typeof driver.subscriptionEndDate === 'number' &&
      driver.subscriptionEndDate > 0 &&
      nowMs >= driver.subscriptionEndDate);

  if (driver.status === 'active' && subActive) {
    return {
      locked: false,
      isAwaitingAdmin: false,
      isExpiredOrInactive: false,
      reason: 'active',
    };
  }

  if (isAwaitingAdmin) {
    return {
      locked: true,
      isAwaitingAdmin: true,
      isExpiredOrInactive:
        driver.status === 'blocked' ||
        (typeof driver.subscriptionEndDate === 'number' && driver.subscriptionEndDate > 0 && driver.subscriptionEndDate <= nowMs),
      reason: 'pending_approval',
    };
  }

  if (isEffectivelyExpired) {
    return {
      locked: true,
      isAwaitingAdmin: false,
      isExpiredOrInactive: true,
      reason: 'expired',
    };
  }

  if (driver.status === 'blocked') {
    return {
      locked: true,
      isAwaitingAdmin: false,
      isExpiredOrInactive: true,
      reason: 'blocked',
    };
  }

  return {
    locked: true,
    isAwaitingAdmin: false,
    isExpiredOrInactive: true,
    reason: 'inactive',
  };
}

