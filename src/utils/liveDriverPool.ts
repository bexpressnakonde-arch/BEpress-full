import { useEffect, useState } from 'react';
import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { isSubscriptionCurrentlyActive } from '../data/nakondePlaces';
import { db } from '../firebase';
import type {
  DriverDispatchStatus,
  DriverPublic,
  LiveLocationRecord,
  VehicleType,
} from '../types';
import type {
  LiveDriverStreamRecord,
  LiveRideLockedEvent,
} from './driverLocationStream';
import { subscribeToDatabaseLiveLocations } from './liveGpsTracker';
import { isValidGeoCoord } from './phoneLocation';

/**
 * Maximum age (5 minutes) for overlaying a `/live_locations` GPS heartbeat onto `drivers_public`.
 * Stationary online drivers refresh heartbeats every ~15-25s, so 5 minutes prevents false staleness
 * while ensuring offline vehicles fall back cleanly.
 */
const LIVE_COORD_MAX_AGE_MS = 5 * 60 * 1000;
const RIDE_LOCKED_EVENT_NAME = 'bexpress:ride-locked';

export interface VehicleCategoryCounts {
  motorcycle: number;
  car: number;
  truck: number;
  total: number;
  availableMotorcycle: number;
  availableCar: number;
  availableTruck: number;
  availableTotal: number;
}

export interface LiveDriverPoolSnapshot {
  allOnlineDrivers: DriverPublic[];
  availableDrivers: DriverPublic[];
  liveBackendLocations: Record<string, LiveDriverStreamRecord>;
  countsByVehicle: VehicleCategoryCounts;
  sseConnected: boolean;
  hydrated: boolean;
  lastUpdatedAt: number;
}

function normalizeDriverVehicleType(value?: string | null): VehicleType {
  if (value === 'motorcycle' || value === 'truck' || value === 'car') return value;
  return 'car';
}

function mergeDriverWithLiveLocation(
  driver: DriverPublic,
  live: LiveDriverStreamRecord | undefined,
  nowMs: number
): DriverPublic {
  const safeVehicleType = normalizeDriverVehicleType(driver.vehicleType);
  const resolvedDispatchStatus: DriverDispatchStatus =
    driver.dispatchStatus === 'in_transit' || driver.isBusy === true ? 'in_transit' : 'available';
  const resolvedIsBusy = resolvedDispatchStatus === 'in_transit';

  if (
    !live ||
    live.role !== 'driver' ||
    nowMs - live.updatedAt > LIVE_COORD_MAX_AGE_MS
  ) {
    return {
      ...driver,
      vehicleType: safeVehicleType,
      dispatchStatus: resolvedDispatchStatus,
      isBusy: resolvedIsBusy,
    };
  }

  const hasValidLiveCoord = isValidGeoCoord({ lat: live.lat, lng: live.lng });
  const liveHeading =
    typeof live.heading === 'number' && Number.isFinite(live.heading)
      ? live.heading
      : driver.heading;
  const liveRotation =
    typeof live.rotationDeg === 'number' && Number.isFinite(live.rotationDeg)
      ? live.rotationDeg
      : typeof driver.rotationDeg === 'number' && Number.isFinite(driver.rotationDeg)
        ? driver.rotationDeg
        : liveHeading;

  return {
    ...driver,
    vehicleType: safeVehicleType,
    dispatchStatus: resolvedDispatchStatus,
    isBusy: resolvedIsBusy,
    lat: hasValidLiveCoord ? live.lat : driver.lat,
    lng: hasValidLiveCoord ? live.lng : driver.lng,
    heading: liveHeading,
    rotationDeg: liveRotation,
    speedKmh:
      typeof live.speedKmh === 'number' && Number.isFinite(live.speedKmh)
        ? live.speedKmh
        : driver.speedKmh,
    isMoving: Boolean(live.isMoving),
  };
}

function computeSnapshot(
  rawPublicDrivers: DriverPublic[],
  driverLiveRecords: Record<string, LiveDriverStreamRecord>,
  ownLiveRecord: LiveDriverStreamRecord | null,
  firestoreConnected: boolean,
  hydrated: boolean
): LiveDriverPoolSnapshot {
  const nowMs = Date.now();
  const allOnlineDrivers: DriverPublic[] = [];
  const availableDrivers: DriverPublic[] = [];
  const countsByVehicle: VehicleCategoryCounts = {
    motorcycle: 0,
    car: 0,
    truck: 0,
    total: 0,
    availableMotorcycle: 0,
    availableCar: 0,
    availableTruck: 0,
    availableTotal: 0,
  };

  for (const raw of rawPublicDrivers) {
    if (!raw || raw.status !== 'active' || raw.isOnline !== true) continue;
    if (!isSubscriptionCurrentlyActive(raw.subscriptionStatus, raw.subscriptionEndDate, nowMs)) {
      continue;
    }
    const merged = mergeDriverWithLiveLocation(raw, driverLiveRecords[raw.uid], nowMs);
    if (!isValidGeoCoord({ lat: merged.lat, lng: merged.lng })) continue;

    allOnlineDrivers.push(merged);
    countsByVehicle.total += 1;
    if (merged.vehicleType === 'motorcycle') countsByVehicle.motorcycle += 1;
    else if (merged.vehicleType === 'truck') countsByVehicle.truck += 1;
    else countsByVehicle.car += 1;

    if (merged.isBusy !== true && merged.dispatchStatus !== 'in_transit') {
      availableDrivers.push(merged);
      countsByVehicle.availableTotal += 1;
      if (merged.vehicleType === 'motorcycle') countsByVehicle.availableMotorcycle += 1;
      else if (merged.vehicleType === 'truck') countsByVehicle.availableTruck += 1;
      else countsByVehicle.availableCar += 1;
    }
  }

  const combinedLiveLocations: Record<string, LiveDriverStreamRecord> = ownLiveRecord
    ? { ...driverLiveRecords, [ownLiveRecord.uid]: ownLiveRecord }
    : driverLiveRecords;

  return {
    allOnlineDrivers,
    availableDrivers,
    liveBackendLocations: combinedLiveLocations,
    countsByVehicle,
    sseConnected: firestoreConnected,
    hydrated,
    lastUpdatedAt: nowMs,
  };
}

const EMPTY_SNAPSHOT: LiveDriverPoolSnapshot = {
  allOnlineDrivers: [],
  availableDrivers: [],
  liveBackendLocations: {},
  countsByVehicle: {
    motorcycle: 0,
    car: 0,
    truck: 0,
    total: 0,
    availableMotorcycle: 0,
    availableCar: 0,
    availableTruck: 0,
    availableTotal: 0,
  },
  sseConnected: false,
  hydrated: false,
  lastUpdatedAt: 0,
};

// ============================================================================
// PURE CLIENT-SIDE FIRESTORE REAL-TIME DRIVER AVAILABILITY ENGINE
// ============================================================================

type PoolListener = (snapshot: LiveDriverPoolSnapshot) => void;
type RideLockListener = (event: LiveRideLockedEvent) => void;

const LOCKED_RIDE_CACHE_TTL_MS = 15 * 60 * 1000;

class FirestoreLiveDriverPoolEngine {
  private activeUserUid: string | null = null;
  private rawPublicDrivers: DriverPublic[] = [];
  private driverLiveRecords: Record<string, LiveDriverStreamRecord> = {};
  private ownLiveRecord: LiveDriverStreamRecord | null = null;
  private lockedRides = new Map<string, LiveRideLockedEvent>();
  private firestoreConnected = false;
  private hydrated = false;
  private snapshot: LiveDriverPoolSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<PoolListener>();
  private rideLockListeners = new Set<RideLockListener>();

  private unsubPublicDrivers: (() => void) | null = null;
  private unsubDbLiveLocations: (() => void) | null = null;
  private unsubOwnLiveLocation: (() => void) | null = null;
  private unsubLocalLockEvent: (() => void) | null = null;

  public getSnapshot(): LiveDriverPoolSnapshot {
    return this.snapshot;
  }

  public subscribe(listener: PoolListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeRideLocks(listener: RideLockListener): () => void {
    this.ensureLocalLockEventListener();
    this.rideLockListeners.add(listener);
    this.pruneStaleLockedRides();
    for (const event of this.lockedRides.values()) {
      try {
        listener(event);
      } catch {
        // Ignore single listener failure
      }
    }
    return () => {
      this.rideLockListeners.delete(listener);
    };
  }

  public isRideLockedByOther(rideId: string, currentDriverUid: string): boolean {
    if (!rideId) return false;
    this.pruneStaleLockedRides();
    const lock = this.lockedRides.get(rideId);
    if (!lock) return false;
    return lock.lockedByDriverId !== currentDriverUid;
  }

  public notifyLocalRideLocked(rideId: string, lockedByDriverId: string): void {
    const cleanRideId = rideId.trim();
    const cleanDriverId = lockedByDriverId.trim();
    if (!cleanRideId || !cleanDriverId) return;
    const event: LiveRideLockedEvent = {
      rideId: cleanRideId,
      lockedByDriverId: cleanDriverId,
      status: 'locked',
      lockedAt: Date.now(),
    };
    this.handleRideLocked(event);
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent(RIDE_LOCKED_EVENT_NAME, { detail: event }));
      } catch {
        // Non-fatal
      }
    }
  }

  private ensureLocalLockEventListener() {
    if (typeof window === 'undefined' || this.unsubLocalLockEvent) return;
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<LiveRideLockedEvent>)?.detail;
      if (detail?.rideId && detail?.lockedByDriverId) {
        this.handleRideLocked(detail);
      }
    };
    window.addEventListener(RIDE_LOCKED_EVENT_NAME, handler);
    this.unsubLocalLockEvent = () => {
      window.removeEventListener(RIDE_LOCKED_EVENT_NAME, handler);
    };
  }

  private pruneStaleLockedRides(nowMs = Date.now()) {
    for (const [rideId, lock] of this.lockedRides.entries()) {
      if (nowMs - lock.lockedAt > LOCKED_RIDE_CACHE_TTL_MS) {
        this.lockedRides.delete(rideId);
      }
    }
  }

  private handleRideLocked(event: LiveRideLockedEvent) {
    this.pruneStaleLockedRides();
    this.lockedRides.set(event.rideId, event);
    for (const listener of this.rideLockListeners) {
      try {
        listener(event);
      } catch {
        // Never allow one UI listener error to disrupt broadcast
      }
    }
  }

  private emit() {
    this.snapshot = computeSnapshot(
      this.rawPublicDrivers,
      this.driverLiveRecords,
      this.ownLiveRecord,
      this.firestoreConnected,
      this.hydrated
    );
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot);
      } catch {
        // Never allow one UI consumer error to disrupt real-time Firestore driver pool
      }
    }
  }

  /**
   * Returns the latest Firestore real-time driver pool snapshot immediately when hydrated,
   * or performs a one-time bounded Firestore query if called before initial hydration completes.
   */
  public async refreshLiveCoordinatesNow(): Promise<LiveDriverPoolSnapshot> {
    if (this.hydrated || !this.activeUserUid) {
      return this.snapshot;
    }
    try {
      const q = query(
        collection(db, 'drivers_public'),
        where('status', '==', 'active'),
        where('isOnline', '==', true),
        where('subscriptionStatus', '==', 'active'),
        limit(150)
      );
      const snap = await getDocs(q);
      const list: DriverPublic[] = [];
      snap.forEach((docSnap) => {
        const data = docSnap.data() as DriverPublic;
        list.push({
          ...data,
          uid: data.uid || docSnap.id,
          vehicleType: normalizeDriverVehicleType(data.vehicleType),
        });
      });
      this.rawPublicDrivers = list;
      this.firestoreConnected = true;
      this.hydrated = true;
      this.emit();
    } catch {
      // Non-fatal: real-time onSnapshot listeners continue running
    }
    return this.snapshot;
  }

  public ensureAuthenticatedUser(userUid: string | null | undefined) {
    const normalizedUid = typeof userUid === 'string' && userUid.trim() ? userUid.trim() : null;
    this.ensureLocalLockEventListener();

    if (normalizedUid === this.activeUserUid) {
      return;
    }

    // Tear down prior user's Firestore real-time listeners cleanly
    if (this.unsubPublicDrivers) {
      this.unsubPublicDrivers();
      this.unsubPublicDrivers = null;
    }
    if (this.unsubDbLiveLocations) {
      this.unsubDbLiveLocations();
      this.unsubDbLiveLocations = null;
    }
    if (this.unsubOwnLiveLocation) {
      this.unsubOwnLiveLocation();
      this.unsubOwnLiveLocation = null;
    }

    this.activeUserUid = normalizedUid;

    if (!normalizedUid) {
      this.rawPublicDrivers = [];
      this.driverLiveRecords = {};
      this.ownLiveRecord = null;
      this.firestoreConnected = false;
      this.hydrated = false;
      this.emit();
      return;
    }

    // 1) Real-time Firestore listener for ALL online active subscribed drivers across Motorbikes, Taxis, and Ride Trucks
    const q = query(
      collection(db, 'drivers_public'),
      where('status', '==', 'active'),
      where('isOnline', '==', true),
      where('subscriptionStatus', '==', 'active'),
      limit(150)
    );
    this.unsubPublicDrivers = onSnapshot(
      q,
      (snap) => {
        const list: DriverPublic[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data() as DriverPublic;
          list.push({
            ...data,
            uid: data.uid || docSnap.id,
            vehicleType: normalizeDriverVehicleType(data.vehicleType),
          });
        });
        this.rawPublicDrivers = list;
        this.firestoreConnected = true;
        this.hydrated = true;
        this.emit();
      },
      (err) => {
        console.warn('Firestore real-time driver pool listener warning:', err);
        this.firestoreConnected = false;
        this.emit();
      }
    );

    // 2) Real-time Firestore `/live_locations` listener for live driver GPS coordinates
    this.unsubDbLiveLocations = subscribeToDatabaseLiveLocations({
      mode: 'drivers_only',
      onUpdate: (dbMap) => {
        this.driverLiveRecords = dbMap;
        this.firestoreConnected = true;
        this.emit();
      },
    });

    // 3) Real-time Firestore listener for the signed-in user's own `/live_locations/{uid}` doc (multi-device GPS mirror)
    this.unsubOwnLiveLocation = onSnapshot(
      doc(db, 'live_locations', normalizedUid),
      (docSnap) => {
        if (!docSnap.exists()) {
          if (this.ownLiveRecord !== null) {
            this.ownLiveRecord = null;
            this.emit();
          }
          return;
        }
        const data = docSnap.data() as Partial<LiveLocationRecord>;
        const lat = Number(data.latitude);
        const lng = Number(data.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const ts =
          typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
            ? data.timestamp
            : Date.now();
        const role =
          data.role === 'customer' || data.role === 'admin' ? data.role : 'driver';
        const heading = typeof data.heading === 'number' ? data.heading : 0;
        this.ownLiveRecord = {
          uid: data.uid || docSnap.id,
          role,
          displayName: data.displayName || (role === 'driver' ? 'Online Driver' : 'Live User'),
          lat,
          lng,
          latitude: lat,
          longitude: lng,
          timestamp: ts,
          heading,
          rotationDeg: typeof data.rotationDeg === 'number' ? data.rotationDeg : heading,
          speedKmh: typeof data.speedKmh === 'number' ? data.speedKmh : 0,
          accuracyMeters:
            typeof data.accuracyMeters === 'number' && data.accuracyMeters > 0
              ? data.accuracyMeters
              : null,
          isMoving: Boolean(data.isMoving),
          vehicleType:
            data.vehicleType === 'motorcycle' ||
            data.vehicleType === 'truck' ||
            data.vehicleType === 'none'
              ? data.vehicleType
              : 'car',
          source: data.source || 'watchPosition',
          updatedAt: ts,
        };
        this.emit();
      },
      () => {
        // Non-fatal
      }
    );
  }
}

const driverPoolEngine = new FirestoreLiveDriverPoolEngine();

export function syncLiveDriverPoolAuth(userUid: string | null | undefined): void {
  driverPoolEngine.ensureAuthenticatedUser(userUid);
}

export function getLiveDriverPoolSnapshot(): LiveDriverPoolSnapshot {
  return driverPoolEngine.getSnapshot();
}

export async function refreshLiveDriverCoordinates(): Promise<LiveDriverPoolSnapshot> {
  return driverPoolEngine.refreshLiveCoordinatesNow();
}

export function broadcastLocalRideLocked(rideId: string, lockedByDriverId: string): void {
  driverPoolEngine.notifyLocalRideLocked(rideId, lockedByDriverId);
}

export function subscribeToRideLockEvents(
  listener: (event: LiveRideLockedEvent) => void
): () => void {
  return driverPoolEngine.subscribeRideLocks(listener);
}

export function isRideLockedByOtherDriver(rideId: string, currentDriverUid: string): boolean {
  return driverPoolEngine.isRideLockedByOther(rideId, currentDriverUid);
}

/**
 * React hook subscribing to the continuous real-time Firestore driver availability pool
 * across Motorbikes, Taxis (Cars), and Ride Trucks.
 */
export function useLiveDriverPool(userUid: string | null | undefined): LiveDriverPoolSnapshot {
  const [snapshot, setSnapshot] = useState<LiveDriverPoolSnapshot>(() =>
    driverPoolEngine.getSnapshot()
  );

  useEffect(() => {
    driverPoolEngine.ensureAuthenticatedUser(userUid);
  }, [userUid]);

  useEffect(() => {
    return driverPoolEngine.subscribe(setSnapshot);
  }, []);

  return snapshot;
}
