import { useEffect, useState } from 'react';
import { collection, limit, onSnapshot, query, where } from 'firebase/firestore';
import { isSubscriptionCurrentlyActive } from '../data/nakondePlaces';
import { db } from '../firebase';
import type { DriverDispatchStatus, DriverPublic, VehicleType } from '../types';
import {
  type LiveDriverStatusUpdateEvent,
  type LiveDriverStreamRecord,
  type LiveRideLockedEvent,
  fetchLiveDriverSnapshot,
  subscribeToLiveDriverStream,
} from './driverLocationStream';
import { subscribeToDatabaseLiveLocations } from './liveGpsTracker';
import { isValidGeoCoord } from './phoneLocation';

/**
 * Maximum age (5 minutes) for overlaying an SSE / live_locations GPS heartbeat onto drivers_public.
 * Stationary online drivers refresh heartbeats every ~15s, so 5 minutes prevents false staleness
 * while still ensuring offline vehicles fall back cleanly.
 */
const LIVE_COORD_MAX_AGE_MS = 5 * 60 * 1000;
const REST_POLL_INTERVAL_MS = 15_000;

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

function mergeDriverWithLiveStream(
  driver: DriverPublic,
  live: LiveDriverStreamRecord | undefined,
  liveStatusOverride: LiveDriverStatusUpdateEvent | undefined,
  nowMs: number
): DriverPublic {
  const safeVehicleType = normalizeDriverVehicleType(driver.vehicleType);
  const dbDispatchStatus: DriverDispatchStatus =
    driver.dispatchStatus === 'in_transit' || driver.isBusy === true ? 'in_transit' : 'available';
  const liveOverrideFresh =
    liveStatusOverride && nowMs - liveStatusOverride.updatedAt <= LIVE_COORD_MAX_AGE_MS
      ? liveStatusOverride
      : undefined;
  const resolvedDispatchStatus: DriverDispatchStatus =
    liveOverrideFresh?.dispatchStatus ??
    (live &&
    nowMs - live.updatedAt <= LIVE_COORD_MAX_AGE_MS &&
    (live.dispatchStatus === 'in_transit' || live.dispatchStatus === 'available')
      ? live.dispatchStatus
      : dbDispatchStatus);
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
  liveRecords: Record<string, LiveDriverStreamRecord>,
  liveStatusOverrides: Record<string, LiveDriverStatusUpdateEvent>,
  sseConnected: boolean,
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
    const merged = mergeDriverWithLiveStream(
      raw,
      liveRecords[raw.uid],
      liveStatusOverrides[raw.uid],
      nowMs
    );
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

  return {
    allOnlineDrivers,
    availableDrivers,
    liveBackendLocations: liveRecords,
    countsByVehicle,
    sseConnected,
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
// SINGLETON CONTINUOUS DRIVER POLLING ENGINE (INDEPENDENT OF UI STATE LOCKS)
// ============================================================================

type PoolListener = (snapshot: LiveDriverPoolSnapshot) => void;
type RideLockListener = (event: LiveRideLockedEvent) => void;

const LOCKED_RIDE_CACHE_TTL_MS = 15 * 60 * 1000;

class ContinuousLiveDriverPoolEngine {
  private activeUserUid: string | null = null;
  private rawPublicDrivers: DriverPublic[] = [];
  private liveRecords: Record<string, LiveDriverStreamRecord> = {};
  private liveStatusOverrides: Record<string, LiveDriverStatusUpdateEvent> = {};
  private lockedRides = new Map<string, LiveRideLockedEvent>();
  private sseConnected = false;
  private hydrated = false;
  private snapshot: LiveDriverPoolSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<PoolListener>();
  private rideLockListeners = new Set<RideLockListener>();

  private unsubPublicDrivers: (() => void) | null = null;
  private unsubDbLiveLocations: (() => void) | null = null;
  private unsubSse: (() => void) | null = null;
  private pollTimer: number | null = null;
  private visibilityCleanup: (() => void) | null = null;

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
        // Never allow one UI listener error to disrupt stream broadcast
      }
    }
  }

  private emit() {
    this.snapshot = computeSnapshot(
      this.rawPublicDrivers,
      this.liveRecords,
      this.liveStatusOverrides,
      this.sseConnected,
      this.hydrated
    );
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot);
      } catch {
        // Never allow one UI consumer error to disrupt continuous driver polling
      }
    }
  }

  private ensureSseAndPollingStarted() {
    if (typeof window === 'undefined') return;

    if (!this.unsubSse) {
      this.unsubSse = subscribeToLiveDriverStream({
        onConnectionState: (connected) => {
          if (this.sseConnected !== connected) {
            this.sseConnected = connected;
            this.emit();
          }
        },
        onSnapshot: (vehicles) => {
          let changed = false;
          const next = { ...this.liveRecords };
          for (const v of vehicles) {
            if (!v?.uid || !Number.isFinite(v.lat) || !Number.isFinite(v.lng)) continue;
            const prev = next[v.uid];
            if (!prev || v.updatedAt >= prev.updatedAt) {
              next[v.uid] = v;
              changed = true;
            }
          }
          if (changed) {
            this.liveRecords = next;
            this.emit();
          }
        },
        onLocationUpdate: (vehicle) => {
          if (!vehicle?.uid || !Number.isFinite(vehicle.lat) || !Number.isFinite(vehicle.lng)) {
            return;
          }
          const prev = this.liveRecords[vehicle.uid];
          // Always update timestamp/orientation/coordinates so stationary heartbeats never stale out
          const movedSignificantly =
            !prev ||
            Math.abs(prev.lat - vehicle.lat) >= 0.00004 ||
            Math.abs(prev.lng - vehicle.lng) >= 0.00004 ||
            Math.abs((prev.rotationDeg ?? 0) - (vehicle.rotationDeg ?? 0)) >= 6 ||
            prev.isMoving !== vehicle.isMoving ||
            prev.dispatchStatus !== vehicle.dispatchStatus ||
            prev.isBusy !== vehicle.isBusy ||
            vehicle.updatedAt - prev.updatedAt >= 5000;

          if (!movedSignificantly) {
            // Still keep updatedAt warm silently in-place without redundant React fan-out
            if (prev) {
              this.liveRecords[vehicle.uid] = { ...prev, updatedAt: vehicle.updatedAt };
            }
            return;
          }

          this.liveRecords = { ...this.liveRecords, [vehicle.uid]: vehicle };
          this.emit();
        },
        onDriverStatusUpdate: (update) => {
          this.liveStatusOverrides = {
            ...this.liveStatusOverrides,
            [update.uid]: update,
          };
          const existing = this.liveRecords[update.uid];
          if (existing) {
            this.liveRecords = {
              ...this.liveRecords,
              [update.uid]: {
                ...existing,
                dispatchStatus: update.dispatchStatus,
                isBusy: update.isBusy,
                updatedAt: Math.max(existing.updatedAt, update.updatedAt),
              },
            };
          }
          this.emit();
        },
        onRideLocked: (event) => {
          this.handleRideLocked(event);
        },
        onDriverOffline: (uid) => {
          let changed = false;
          if (uid in this.liveRecords) {
            const next = { ...this.liveRecords };
            delete next[uid];
            this.liveRecords = next;
            changed = true;
          }
          if (uid in this.liveStatusOverrides) {
            const nextStatus = { ...this.liveStatusOverrides };
            delete nextStatus[uid];
            this.liveStatusOverrides = nextStatus;
            changed = true;
          }
          if (changed) this.emit();
        },
      });
    }

    if (this.pollTimer === null) {
      // Immediate REST pull + continuous periodic safety poll independent of UI transitions/HUDs
      void this.refreshLiveCoordinatesNow();
      this.pollTimer = window.setInterval(() => {
        void this.refreshLiveCoordinatesNow();
      }, REST_POLL_INTERVAL_MS);
    }

    if (!this.visibilityCleanup) {
      const onReconnectOrVisible = () => {
        if (document.visibilityState !== 'hidden') {
          void this.refreshLiveCoordinatesNow();
        }
      };
      window.addEventListener('online', onReconnectOrVisible);
      document.addEventListener('visibilitychange', onReconnectOrVisible);
      this.visibilityCleanup = () => {
        window.removeEventListener('online', onReconnectOrVisible);
        document.removeEventListener('visibilitychange', onReconnectOrVisible);
      };
    }
  }

  public async refreshLiveCoordinatesNow(): Promise<LiveDriverPoolSnapshot> {
    try {
      const vehicles = await fetchLiveDriverSnapshot();
      if (vehicles.length > 0) {
        let changed = false;
        const next = { ...this.liveRecords };
        for (const v of vehicles) {
          if (!v?.uid || !Number.isFinite(v.lat) || !Number.isFinite(v.lng)) continue;
          const prev = next[v.uid];
          if (!prev || v.updatedAt >= prev.updatedAt) {
            next[v.uid] = v;
            changed = true;
          }
        }
        if (changed) {
          this.liveRecords = next;
          this.emit();
        }
      }
    } catch {
      // Non-fatal: Firestore & SSE streams continue running
    }
    return this.snapshot;
  }

  public ensureAuthenticatedUser(userUid: string | null | undefined) {
    const normalizedUid = typeof userUid === 'string' && userUid.trim() ? userUid.trim() : null;
    this.ensureSseAndPollingStarted();

    if (normalizedUid === this.activeUserUid) {
      return;
    }

    // Tear down prior user's Firestore listeners cleanly
    if (this.unsubPublicDrivers) {
      this.unsubPublicDrivers();
      this.unsubPublicDrivers = null;
    }
    if (this.unsubDbLiveLocations) {
      this.unsubDbLiveLocations();
      this.unsubDbLiveLocations = null;
    }

    this.activeUserUid = normalizedUid;

    if (!normalizedUid) {
      this.rawPublicDrivers = [];
      this.hydrated = false;
      this.emit();
      return;
    }

    // 1) Continuous Firestore listener for ALL online active subscribed drivers across Motorbikes, Taxis, and Ride Trucks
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
        this.hydrated = true;
        this.emit();
      },
      (err) => {
        console.warn('Continuous driver pool listener warning:', err);
      }
    );

    // 2) Continuous Firestore `/live_locations` listener for persisted live driver GPS coordinates
    this.unsubDbLiveLocations = subscribeToDatabaseLiveLocations({
      mode: 'drivers_only',
      onUpdate: (dbMap) => {
        let changed = false;
        const merged = { ...this.liveRecords };
        for (const [uid, rec] of Object.entries(dbMap)) {
          const existing = merged[uid];
          if (!existing || rec.updatedAt >= existing.updatedAt) {
            merged[uid] = rec;
            changed = true;
          }
        }
        if (changed) {
          this.liveRecords = merged;
          this.emit();
        }
      },
    });
  }
}

const driverPoolEngine = new ContinuousLiveDriverPoolEngine();

export function syncLiveDriverPoolAuth(userUid: string | null | undefined): void {
  driverPoolEngine.ensureAuthenticatedUser(userUid);
}

export function getLiveDriverPoolSnapshot(): LiveDriverPoolSnapshot {
  return driverPoolEngine.getSnapshot();
}

export async function refreshLiveDriverCoordinates(): Promise<LiveDriverPoolSnapshot> {
  return driverPoolEngine.refreshLiveCoordinatesNow();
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
 * React hook subscribing to the continuous, UI-independent real-time driver availability pool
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
