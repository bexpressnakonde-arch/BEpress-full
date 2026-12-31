import {
  Timestamp,
  collection,
  doc,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { isSubscriptionCurrentlyActive } from '../data/nakondePlaces';
import { db } from '../firebase';
import type {
  DriverDispatchStatus,
  DriverPublic,
  LatLngLiteral,
  RideCategory,
  RideRecord,
  VehicleType,
} from '../types';
import { computeGeodeticDistanceMeters } from './geodetic';
import { isValidGeoCoord } from './phoneLocation';
import {
  clearActiveRideBrowserStorage,
  recordActiveRideSession,
  safeFormatNumber,
  terminateCustomerStaleBookings,
} from './rideSessionManager';
import {
  DRIVER_ACCEPTANCE_TIMEOUT_MS,
  commitRideTransitionResilient,
  purgeQueuedTransitionsForRide,
  saveRideRecoverySnapshot,
  type FinalizedTripFare,
} from './rideStateEngine';

export interface LocalMatchedDriver {
  uid: string;
  displayName: string;
  vehicleType: VehicleType;
  rideCategory?: DriverPublic['rideCategory'];
  carModel: string;
  carPlate: string;
  carPhoto: string;
  driverPhoto: string;
  isOnline: boolean;
  isBusy: boolean;
  dispatchStatus: DriverDispatchStatus;
  status: 'active';
  subscriptionStatus: 'active';
  subscriptionEndDate: number;
  lat: number;
  lng: number;
  heading: number;
  rotationDeg: number;
  speedKmh: number;
  isMoving: boolean;
  ratingAvg: number;
  ratingCount: number;
  totalRides: number;
  geodeticDistanceMeters: number;
  geodeticDistanceKm: number;
  distanceKm: number;
  etaMinutes: number;
}

export interface LocalDriverMatchResult {
  requestedVehicleType: VehicleType;
  searchOriginSource: 'customer_live_gps' | 'pickup_pin';
  searchOriginCoord: LatLngLiteral;
  searchRadiusKm: number | null;
  escalated: boolean;
  totalMatching: number;
  matchedDriver: LocalMatchedDriver | null;
  availableDrivers: LocalMatchedDriver[];
  matchedAt: number;
}

const RADIAL_SEARCH_RINGS_KM = [2, 5, 15, 50, Number.POSITIVE_INFINITY] as const;
const IMMEDIATE_RING_KM = 5;

/**
 * Firestore Time-to-Live (TTL) expiration window for ride documents (48 hours).
 * Paired with a Firestore TTL policy on collection `rides` field `expireAt`.
 */
export const RIDE_TTL_HOURS = 48;
export const RIDE_TTL_MS = RIDE_TTL_HOURS * 60 * 60 * 1000;

function normalizeVehicleType(value?: string | null): VehicleType {
  if (value === 'motorcycle' || value === 'truck' || value === 'car') return value;
  return 'car';
}

function avgSpeedKmhForVehicle(vehicleType: VehicleType): number {
  if (vehicleType === 'motorcycle') return 34;
  if (vehicleType === 'truck') return 24;
  return 28;
}

/**
 * Pure client-side radial nearest-driver matcher powered by live Firestore real-time
 * listener snapshots (`drivers_public` merged with `live_locations`).
 * Strictly filters for online, active, subscribed, unbooked drivers matching the requested
 * vehicle category, ranks them locally using exact WGS-84 geodetic distance, and expands
 * search rings automatically if no driver is within the immediate radius.
 */
export function matchNearestAvailableDriverLocally(params: {
  pickup: LatLngLiteral;
  customerLiveGps?: LatLngLiteral | null;
  vehicleType: VehicleType;
  availableDrivers: DriverPublic[];
  customerUid?: string | null;
  excludeDriverIds?: string[];
}): LocalDriverMatchResult {
  const { pickup, customerLiveGps, vehicleType, availableDrivers, customerUid, excludeDriverIds } =
    params;

  const hasValidLiveGps = Boolean(
    customerLiveGps &&
      isValidGeoCoord(customerLiveGps) &&
      (customerLiveGps.lat !== 0 || customerLiveGps.lng !== 0)
  );
  const searchOriginCoord: LatLngLiteral = hasValidLiveGps ? customerLiveGps! : pickup;
  const searchOriginSource: 'customer_live_gps' | 'pickup_pin' = hasValidLiveGps
    ? 'customer_live_gps'
    : 'pickup_pin';

  const now = Date.now();
  const excludeSet = new Set<string>(Array.isArray(excludeDriverIds) ? excludeDriverIds : []);
  const avgSpeedKmh = avgSpeedKmhForVehicle(vehicleType);

  const eligible: LocalMatchedDriver[] = [];
  for (const driver of availableDrivers) {
    if (!driver || !driver.uid) continue;
    if (customerUid && driver.uid === customerUid) continue;
    if (excludeSet.has(driver.uid)) continue;
    if (driver.status !== 'active' || driver.isOnline !== true) continue;
    if (driver.isBusy === true || driver.dispatchStatus === 'in_transit') continue;
    if (!isSubscriptionCurrentlyActive(driver.subscriptionStatus, driver.subscriptionEndDate, now)) {
      continue;
    }

    const driverVehicle = normalizeVehicleType(driver.vehicleType);
    if (driverVehicle !== vehicleType) continue;

    if (!isValidGeoCoord({ lat: driver.lat, lng: driver.lng })) continue;

    const geodeticMeters = Math.max(
      0,
      Math.round(
        computeGeodeticDistanceMeters(searchOriginCoord, { lat: driver.lat, lng: driver.lng })
      )
    );
    const geodeticKm = Number((geodeticMeters / 1000).toFixed(3));
    const roadKm = Math.max(0.1, Number((geodeticKm * 1.25).toFixed(2)));
    const etaMinutes = Math.max(1, Math.round((roadKm / avgSpeedKmh) * 60));

    eligible.push({
      uid: driver.uid,
      displayName: driver.displayName?.trim() || 'Online Driver',
      vehicleType: driverVehicle,
      rideCategory: driver.rideCategory,
      carModel: driver.carModel || '',
      carPlate: driver.carPlate || '',
      carPhoto: driver.carPhoto || '',
      driverPhoto: driver.driverPhoto || '',
      isOnline: true,
      isBusy: false,
      dispatchStatus: 'available',
      status: 'active',
      subscriptionStatus: 'active',
      subscriptionEndDate: driver.subscriptionEndDate,
      lat: driver.lat,
      lng: driver.lng,
      heading: typeof driver.heading === 'number' && Number.isFinite(driver.heading) ? driver.heading : 0,
      rotationDeg:
        typeof driver.rotationDeg === 'number' && Number.isFinite(driver.rotationDeg)
          ? driver.rotationDeg
          : typeof driver.heading === 'number' && Number.isFinite(driver.heading)
            ? driver.heading
            : 0,
      speedKmh:
        typeof driver.speedKmh === 'number' && Number.isFinite(driver.speedKmh)
          ? driver.speedKmh
          : 0,
      isMoving: Boolean(driver.isMoving),
      ratingAvg: typeof driver.ratingAvg === 'number' ? driver.ratingAvg : 5,
      ratingCount: typeof driver.ratingCount === 'number' ? driver.ratingCount : 0,
      totalRides: typeof driver.totalRides === 'number' ? driver.totalRides : 0,
      geodeticDistanceMeters: geodeticMeters,
      geodeticDistanceKm: geodeticKm,
      distanceKm: roadKm,
      etaMinutes,
    });
  }

  let matchedRadiusKm: number | null = null;
  let radialPool = eligible;
  for (const ringKm of RADIAL_SEARCH_RINGS_KM) {
    const withinRing = eligible.filter((d) => d.geodeticDistanceKm <= ringKm);
    if (withinRing.length > 0) {
      radialPool = withinRing;
      matchedRadiusKm = Number.isFinite(ringKm) ? ringKm : null;
      break;
    }
  }

  radialPool.sort(
    (a, b) => a.geodeticDistanceMeters - b.geodeticDistanceMeters || a.etaMinutes - b.etaMinutes
  );

  const ranked = radialPool.slice(0, 20);
  const matchedDriver = ranked[0] ?? null;
  const escalated = Boolean(matchedDriver && matchedDriver.geodeticDistanceKm > IMMEDIATE_RING_KM);

  return {
    requestedVehicleType: vehicleType,
    searchOriginSource,
    searchOriginCoord,
    searchRadiusKm: matchedRadiusKm,
    escalated,
    totalMatching: ranked.length,
    matchedDriver,
    availableDrivers: ranked,
    matchedAt: now,
  };
}

export interface CreateClientRideBookingParams {
  customerUid: string;
  customerName: string;
  customerPhone: string;
  customerPhoto: string;
  pickup: { name: string; lat: number; lng: number };
  dropoff: { name: string; lat: number; lng: number };
  customerLiveGps?: LatLngLiteral | null;
  vehicleType: VehicleType;
  rideCategory: RideCategory;
  distanceKm: number;
  durationMins: number;
  priceZmw: number;
  peakHourApplied: boolean;
  peakSurchargeZmw: number;
  promoCode: string;
  promoOwnerUid: string;
  promoDiscountZmw: number;
  promoCommissionZmw: number;
  firstTimePromoApplied: boolean;
  availableDrivers: DriverPublic[];
  preferredRouteMatch?: {
    driverUid: string;
    distanceKm: number;
    etaMinutes: number;
  } | null;
}

export interface CreateClientRideBookingResult {
  ride: RideRecord;
  matchedDriver: LocalMatchedDriver | null;
  matchedPickupEtaMins: number;
  matchedPickupDistanceKm: number;
  escalated: boolean;
}

/**
 * Pure client-side ride booking creation:
 * 1. Purges any lingering local state & terminates stale customer bookings directly in Firestore.
 * 2. Matches the nearest available online driver locally from the Firestore real-time listener pool.
 * 3. Writes the brand-new ride document directly to Firestore (`rides/{rideId}`), strictly compliant
 *    with `firestore.rules` `isValidRide()`, and immediately sets `status: 'offered'` or `'searching'`.
 */
export async function createClientRideBooking(
  params: CreateClientRideBookingParams
): Promise<CreateClientRideBookingResult> {
  const {
    customerUid,
    customerName,
    customerPhone,
    customerPhoto,
    pickup,
    dropoff,
    customerLiveGps,
    vehicleType,
    rideCategory,
    distanceKm,
    durationMins,
    priceZmw,
    peakHourApplied,
    peakSurchargeZmw,
    promoCode,
    promoOwnerUid,
    promoDiscountZmw,
    promoCommissionZmw,
    firstTimePromoApplied,
    availableDrivers,
    preferredRouteMatch,
  } = params;

  // 1. Clean any stale active/pending bookings so a prior cancelled ride can never loop back
  purgeQueuedTransitionsForRide();
  await terminateCustomerStaleBookings(customerUid);
  clearActiveRideBrowserStorage();

  // 2. Match nearest available driver locally from the real-time Firestore driver pool
  const localMatch = matchNearestAvailableDriverLocally({
    pickup: { lat: pickup.lat, lng: pickup.lng },
    customerLiveGps,
    vehicleType,
    availableDrivers,
    customerUid,
  });

  const matchedDriver = localMatch.matchedDriver;
  let matchedPickupDistanceKm = 0;
  let matchedPickupEtaMins = 0;

  if (matchedDriver) {
    if (preferredRouteMatch && preferredRouteMatch.driverUid === matchedDriver.uid) {
      matchedPickupDistanceKm = Math.max(
        0.1,
        Number(safeFormatNumber(preferredRouteMatch.distanceKm, 2, '0.1'))
      );
      matchedPickupEtaMins = Math.max(1, Math.round(preferredRouteMatch.etaMinutes));
    } else {
      matchedPickupDistanceKm = Math.max(
        0.1,
        Number(safeFormatNumber(matchedDriver.distanceKm, 2, '0.1'))
      );
      matchedPickupEtaMins = Math.max(1, Math.round(matchedDriver.etaMinutes));
    }
  }

  // 3. Create the new ride document directly in Firestore
  const newRideRef = doc(collection(db, 'rides'));
  const nowMs = Date.now();
  const payload = {
    customerId: customerUid,
    customerName: customerName.trim().slice(0, 100) || 'Nakonde Rider',
    customerPhone: customerPhone.trim().slice(0, 32),
    customerPhoto: customerPhoto.slice(0, 500),
    requestedVehicleType: vehicleType,
    rideCategory,
    driverId: '',
    driverName: '',
    driverPhone: '',
    driverMomo: '',
    driverVehicleType: matchedDriver?.vehicleType || vehicleType,
    driverCar: '',
    driverPlate: '',
    driverPhoto: '',
    pickupName: pickup.name.trim().slice(0, 160) || 'Pickup Location',
    pickupLat: pickup.lat,
    pickupLng: pickup.lng,
    dropoffName: dropoff.name.trim().slice(0, 160) || 'Destination',
    dropoffLat: dropoff.lat,
    dropoffLng: dropoff.lng,
    distanceKm: Math.min(500, Math.max(0, Number(safeFormatNumber(distanceKm, 2, '0.4')))),
    durationMins: Math.min(720, Math.max(1, Math.round(durationMins))),
    priceZmw: Math.min(10000, Math.max(0, Math.round(priceZmw))),
    peakHourApplied: Boolean(peakHourApplied),
    peakSurchargeZmw: Math.min(2000, Math.max(0, Math.round(peakSurchargeZmw))),
    promoCode: promoCode.slice(0, 24),
    promoOwnerUid: promoOwnerUid.slice(0, 128),
    promoDiscountZmw: Math.min(2000, Math.max(0, Math.round(promoDiscountZmw))),
    promoCommissionZmw: Math.min(500, Math.max(0, Number(promoCommissionZmw))),
    firstTimePromoApplied: Boolean(firstTimePromoApplied),
    status: 'pending' as const,
    dispatchLocked: false,
    assignedAt: 0,
    pickedUpAt: 0,
    currentOfferDriverId: matchedDriver ? matchedDriver.uid : '',
    offerExpiresAt: matchedDriver ? nowMs + DRIVER_ACCEPTANCE_TIMEOUT_MS : 0,
    offeredDriverIds: matchedDriver ? [matchedDriver.uid] : [],
    notificationSent: false,
    notifiedDriverIds: [],
    passengerArrivalAlert: false,
    passengerArrivalAlertAt: 0,
    pickupEtaMins: Math.min(180, Math.max(0, matchedPickupEtaMins)),
    pickupDistanceKm: Math.min(500, Math.max(0, matchedPickupDistanceKm)),
    pickupRouteMode: 'pending_choice' as const,
    paymentMethod: 'pending' as const,
    paidMarkedByDriver: false,
    rating: 0,
    ratingComment: '',
    expireAt: Timestamp.fromMillis(nowMs + RIDE_TTL_MS),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  await setDoc(newRideRef, payload);

  const ride: RideRecord = {
    ...payload,
    id: newRideRef.id,
    createdAt: nowMs,
    updatedAt: nowMs,
  };

  recordActiveRideSession(newRideRef.id, 'customer');
  saveRideRecoverySnapshot('customer', customerUid, ride);

  return {
    ride,
    matchedDriver,
    matchedPickupEtaMins,
    matchedPickupDistanceKm,
    escalated: localMatch.escalated,
  };
}

/**
 * Directly updates a driver's dispatch availability (`isBusy` & `dispatchStatus`)
 * in both `drivers/{driverUid}` and `drivers_public/{driverUid}` in Firestore.
 */
export async function syncDriverAvailabilityDirectly(
  driverUid: string,
  dispatchStatus: DriverDispatchStatus
): Promise<void> {
  const cleanUid = driverUid.trim();
  if (!cleanUid) return;
  const payload = {
    isBusy: dispatchStatus === 'in_transit',
    dispatchStatus,
    updatedAt: serverTimestamp(),
  };
  await Promise.allSettled([
    updateDoc(doc(db, 'drivers', cleanUid), payload),
    updateDoc(doc(db, 'drivers_public', cleanUid), payload),
  ]);
}

/**
 * Completes an active trip directly in Firestore:
 * Atomically marks `rides/{rideId}` as `completed` with final fare telemetry AND reverts
 * `drivers/{driverUid}` and `drivers_public/{driverUid}` back to `available` (`isBusy: false`),
 * with offline queue fallback if connectivity drops mid-commit.
 */
export async function completeRideDirectlyInFirestore(params: {
  rideId: string;
  driverUid: string;
  completedAtMs: number;
  endPos: LatLngLiteral;
  endedName: string;
  finalized: FinalizedTripFare;
}): Promise<void> {
  const { rideId, driverUid, completedAtMs, endPos, endedName, finalized } = params;
  const ridePatch = {
    status: 'completed' as const,
    dispatchLocked: false,
    completedAt: completedAtMs,
    endedLat: endPos.lat,
    endedLng: endPos.lng,
    endedLocationName: endedName.trim().slice(0, 160) || 'Nakonde',
    distanceKm: finalized.actualDistanceKm,
    durationMins: finalized.actualDurationMins,
    priceZmw: finalized.finalFareZmw,
    actualDistanceKm: finalized.actualDistanceKm,
    actualDurationMins: finalized.actualDurationMins,
    finalFareZmw: finalized.finalFareZmw,
    fareBaseZmw: finalized.baseFareZmw,
    fareDistanceZmw: finalized.distanceChargeZmw,
    fareTimeZmw: finalized.timeChargeZmw,
    promoDiscountZmw: finalized.promoDiscountZmw,
    peakSurchargeZmw: finalized.peakSurchargeZmw,
  };

  const rideRef = doc(db, 'rides', rideId);
  const driverRef = doc(db, 'drivers', driverUid);
  const driverPublicRef = doc(db, 'drivers_public', driverUid);

  try {
    await runTransaction(db, async (tx) => {
      const [rideSnap, driverSnap, driverPubSnap] = await Promise.all([
        tx.get(rideRef),
        tx.get(driverRef),
        tx.get(driverPublicRef),
      ]);
      if (rideSnap.exists()) {
        tx.update(rideRef, {
          ...ridePatch,
          updatedAt: serverTimestamp(),
        });
      }
      if (driverSnap.exists()) {
        tx.update(driverRef, {
          isBusy: false,
          dispatchStatus: 'available',
          updatedAt: serverTimestamp(),
        });
      }
      if (driverPubSnap.exists()) {
        tx.update(driverPublicRef, {
          isBusy: false,
          dispatchStatus: 'available',
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    const isOfflineOrTransient =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      msg.includes('unavailable') ||
      msg.includes('network') ||
      msg.includes('offline') ||
      msg.includes('timeout') ||
      msg.includes('failed-precondition');
    if (!isOfflineOrTransient) {
      throw err;
    }
    await commitRideTransitionResilient(rideId, ridePatch);
    await syncDriverAvailabilityDirectly(driverUid, 'available');
  }
}
