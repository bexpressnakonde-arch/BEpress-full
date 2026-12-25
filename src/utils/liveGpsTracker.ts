import type { User } from 'firebase/auth';
import { collection, limit, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import type { LiveLocationRecord, RideCategory, VehicleType } from '../types';
import {
  sendLiveLocationToBackend,
  type LiveDriverStreamRecord,
  type LivePresenceRole,
} from './driverLocationStream';
import {
  checkPhoneLocationPermission,
  computeBearingDegrees,
  distanceBetweenMeters,
  formatPhoneGpsError,
  isValidGeoCoord,
  type PhoneLocationPermissionState,
} from './phoneLocation';

export interface ContinuousGpsSample {
  latitude: number;
  longitude: number;
  timestamp: number;
  accuracyMeters: number | null;
  heading: number | null;
  speedKmh: number;
  movedMeters: number;
  isMoving: boolean;
  persistedToDatabase?: boolean;
}

export interface ContinuousGpsTrackerOptions {
  /** Signed-in Firebase user (optional; if present, streams to backend -> Firestore) */
  getUser: () => User | null;
  role: LivePresenceRole;
  /** Optional metadata supplier so driver online state / vehicle info stay current without restarting watchPosition */
  getMetadata?: () => {
    enabled?: boolean;
    displayName?: string;
    photoUrl?: string | null;
    vehicleType?: VehicleType | 'none';
    rideCategory?: RideCategory;
    carModel?: string;
    carPlate?: string;
    rotationDeg?: number | null;
  };
  /** Minimum displacement in meters before triggering a new movement upload (default: 2.5m) */
  minMoveMeters?: number;
  /** Minimum interval in ms between consecutive backend/database writes (default: 1500ms) */
  minSendIntervalMs?: number;
  /** Periodic keepalive sync interval in ms while stationary (default: 25000ms) */
  heartbeatIntervalMs?: number;
  onPosition?: (sample: ContinuousGpsSample) => void;
  onDatabaseSynced?: (sample: ContinuousGpsSample) => void;
  onError?: (message: string, code?: number) => void;
}

export interface ContinuousGpsTrackerHandle {
  stop: () => void;
  flushNow: () => void;
}

/**
 * Observes live browser GPS permission state (`granted` | `prompt` | `denied` | `unsupported`)
 * using the Permissions API and invokes `onChange` immediately and whenever the user toggles
 * Location permission in browser/device settings.
 */
export function subscribeToGpsPermissionChanges(
  onChange: (state: PhoneLocationPermissionState) => void
): () => void {
  let cancelled = false;
  let permissionStatus: PermissionStatus | null = null;
  const handleStatusChange = () => {
    if (cancelled || !permissionStatus) return;
    const state = permissionStatus.state;
    if (state === 'granted' || state === 'prompt' || state === 'denied') {
      onChange(state);
    }
  };

  void checkPhoneLocationPermission().then((initialState) => {
    if (!cancelled) {
      onChange(initialState);
    }
  });

  if (
    typeof navigator !== 'undefined' &&
    'geolocation' in navigator &&
    navigator.permissions &&
    typeof navigator.permissions.query === 'function'
  ) {
    navigator.permissions
      .query({ name: 'geolocation' as PermissionName })
      .then((status) => {
        if (cancelled) return;
        permissionStatus = status;
        handleStatusChange();
        status.addEventListener('change', handleStatusChange);
      })
      .catch(() => {
        // Browsers without permissions.query('geolocation') fall back to checkPhoneLocationPermission()
      });
  }

  return () => {
    cancelled = true;
    if (permissionStatus) {
      permissionStatus.removeEventListener('change', handleStatusChange);
      permissionStatus = null;
    }
  };
}

/**
 * Starts continuous live GPS tracking using `navigator.geolocation.watchPosition`.
 * Whenever the device moves, captures `{ latitude, longitude, timestamp }` (plus speed/heading/accuracy)
 * and streams it directly to our backend (`/api/live-location`) -> Firestore (`/live_locations/{uid}`).
 */
export function startContinuousGpsTracking(
  options: ContinuousGpsTrackerOptions
): ContinuousGpsTrackerHandle {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    options.onError?.('Geolocation is not supported on this device or browser.', 2);
    return {
      stop: () => {},
      flushNow: () => {},
    };
  }

  const minMoveMeters = Math.max(1, options.minMoveMeters ?? 2.5);
  const minSendIntervalMs = Math.max(1000, options.minSendIntervalMs ?? 1500);
  const heartbeatIntervalMs = Math.max(10000, options.heartbeatIntervalMs ?? 25000);

  let stopped = false;
  let watchId: number | null = null;
  let fallbackWatchId: number | null = null;
  let gotHighAccuracyFix = false;
  let lastSample: ContinuousGpsSample | null = null;
  let lastSentCoords: { lat: number; lng: number } | null = null;
  let lastSentAtMs = 0;
  let lastHeadingDeg = 0;
  let sendInFlight = false;

  const pushToBackendAndDatabase = async (
    sample: ContinuousGpsSample,
    force = false
  ): Promise<void> => {
    if (stopped) return;
    const user = options.getUser();
    if (!user) return;

    const meta = options.getMetadata?.() ?? {};
    if (meta.enabled === false) return;

    const nowMs = Date.now();
    const movedSinceLastSend = lastSentCoords
      ? distanceBetweenMeters(lastSentCoords, {
          lat: sample.latitude,
          lng: sample.longitude,
        })
      : Number.POSITIVE_INFINITY;
    const elapsedSinceSend = nowMs - lastSentAtMs;

    const shouldSend =
      force ||
      lastSentCoords === null ||
      (elapsedSinceSend >= minSendIntervalMs && movedSinceLastSend >= minMoveMeters) ||
      elapsedSinceSend >= heartbeatIntervalMs;

    if (!shouldSend || sendInFlight) return;

    sendInFlight = true;
    lastSentAtMs = nowMs;
    lastSentCoords = { lat: sample.latitude, lng: sample.longitude };

    try {
      const resolvedHeading =
        typeof sample.heading === 'number' && Number.isFinite(sample.heading)
          ? sample.heading
          : lastHeadingDeg;
      const resolvedRotation =
        typeof meta.rotationDeg === 'number' && Number.isFinite(meta.rotationDeg)
          ? meta.rotationDeg
          : resolvedHeading;

      const result = await sendLiveLocationToBackend({
        user,
        role: options.role,
        lat: sample.latitude,
        lng: sample.longitude,
        timestamp: sample.timestamp,
        heading: resolvedHeading,
        rotationDeg: resolvedRotation,
        speedKmh: sample.speedKmh,
        accuracyMeters: sample.accuracyMeters,
        isMoving: sample.isMoving,
        vehicleType: meta.vehicleType,
        rideCategory: meta.rideCategory,
        displayName: meta.displayName,
        photoUrl: meta.photoUrl,
        carModel: meta.carModel,
        carPlate: meta.carPlate,
        source: 'watchPosition',
      });

      if (!stopped && result.ok) {
        options.onDatabaseSynced?.({
          ...sample,
          persistedToDatabase: result.persistedToDatabase,
        });
      }
    } finally {
      sendInFlight = false;
    }
  };

  const handlePosition = (pos: GeolocationPosition, isHighAccuracy: boolean) => {
    if (stopped) return;
    const latitude = pos.coords.latitude;
    const longitude = pos.coords.longitude;
    if (!isValidGeoCoord({ lat: latitude, lng: longitude })) return;

    if (isHighAccuracy) {
      gotHighAccuracyFix = true;
    }

    const timestamp =
      typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) && pos.timestamp > 0
        ? Math.round(pos.timestamp)
        : Date.now();
    const accuracyMeters =
      typeof pos.coords.accuracy === 'number' &&
      Number.isFinite(pos.coords.accuracy) &&
      pos.coords.accuracy >= 0
        ? Math.round(pos.coords.accuracy)
        : null;

    const prev = lastSample;
    const movedMeters = prev
      ? Math.round(
          distanceBetweenMeters(
            { lat: prev.latitude, lng: prev.longitude },
            { lat: latitude, lng: longitude }
          )
        )
      : 0;

    // Filter out sudden coarse cell-tower jumps right after a sharp satellite fix
    if (
      prev &&
      !isHighAccuracy &&
      gotHighAccuracyFix &&
      movedMeters < 150 &&
      accuracyMeters !== null &&
      prev.accuracyMeters !== null &&
      accuracyMeters > Math.max(120, prev.accuracyMeters * 4)
    ) {
      return;
    }

    let speedKmh = 0;
    if (typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0) {
      speedKmh = pos.coords.speed * 3.6;
    } else if (prev && timestamp > prev.timestamp && movedMeters >= 3) {
      const elapsedSec = Math.max(0.5, (timestamp - prev.timestamp) / 1000);
      speedKmh = (movedMeters / elapsedSec) * 3.6;
    }
    const clampedSpeedKmh = Math.min(250, Math.max(0, Number(speedKmh.toFixed(1))));

    let heading: number | null =
      typeof pos.coords.heading === 'number' &&
      Number.isFinite(pos.coords.heading) &&
      pos.coords.heading >= 0 &&
      pos.coords.heading <= 360
        ? Math.round(pos.coords.heading)
        : null;

    if (heading === null && prev && movedMeters >= 2) {
      const bearing = computeBearingDegrees(
        { lat: prev.latitude, lng: prev.longitude },
        { lat: latitude, lng: longitude }
      );
      if (bearing !== null) {
        heading = Math.round(bearing);
      }
    }

    if (heading !== null) {
      lastHeadingDeg = heading;
    }

    const isMoving = clampedSpeedKmh >= 1.5 || (prev !== null && movedMeters >= minMoveMeters);

    const sample: ContinuousGpsSample = {
      latitude,
      longitude,
      timestamp,
      accuracyMeters,
      heading,
      speedKmh: clampedSpeedKmh,
      movedMeters,
      isMoving,
    };

    lastSample = sample;
    options.onPosition?.(sample);
    void pushToBackendAndDatabase(sample, prev === null);
  };

  watchId = navigator.geolocation.watchPosition(
    (pos) => handlePosition(pos, true),
    (err) => {
      if (stopped) return;
      if (err.code === err.PERMISSION_DENIED) {
        options.onError?.(formatPhoneGpsError(err), err.code);
        return;
      }
      if (!gotHighAccuracyFix && fallbackWatchId === null) {
        fallbackWatchId = navigator.geolocation.watchPosition(
          (pos) => handlePosition(pos, false),
          (fallbackErr) => {
            if (!stopped && !gotHighAccuracyFix) {
              options.onError?.(formatPhoneGpsError(fallbackErr), fallbackErr.code);
            }
          },
          { enableHighAccuracy: false, maximumAge: 5000, timeout: 15000 }
        );
      } else if (!gotHighAccuracyFix) {
        options.onError?.(formatPhoneGpsError(err), err.code);
      }
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
  );

  return {
    stop: () => {
      stopped = true;
      if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
      if (fallbackWatchId !== null) {
        navigator.geolocation.clearWatch(fallbackWatchId);
        fallbackWatchId = null;
      }
    },
    flushNow: () => {
      if (lastSample) {
        void pushToBackendAndDatabase(lastSample, true);
      }
    },
  };
}

/**
 * Subscribes directly to the Firestore `/live_locations` collection (bounded with `limit(100)`)
 * so Customer, Driver, and Admin maps always receive persisted real-time coordinates even across
 * refreshes or backend restarts.
 */
export function subscribeToDatabaseLiveLocations(options: {
  mode: 'drivers_only' | 'all_admin';
  onUpdate: (records: Record<string, LiveDriverStreamRecord>) => void;
}): () => void {
  const colRef = collection(db, 'live_locations');
  const q =
    options.mode === 'all_admin'
      ? query(colRef, limit(100))
      : query(colRef, where('role', '==', 'driver'), limit(100));

  return onSnapshot(
    q,
    (snap) => {
      const next: Record<string, LiveDriverStreamRecord> = {};
      for (const d of snap.docs) {
        const data = d.data() as Partial<LiveLocationRecord>;
        const lat = Number(data.latitude);
        const lng = Number(data.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const ts =
          typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
            ? data.timestamp
            : Date.now();
        const role: LivePresenceRole =
          data.role === 'customer' || data.role === 'admin' ? data.role : 'driver';
        next[d.id] = {
          uid: data.uid || d.id,
          role,
          displayName: data.displayName || (role === 'driver' ? 'Online Driver' : 'Live User'),
          lat,
          lng,
          latitude: lat,
          longitude: lng,
          timestamp: ts,
          heading: typeof data.heading === 'number' ? data.heading : 0,
          rotationDeg: typeof data.rotationDeg === 'number' ? data.rotationDeg : (data.heading ?? 0),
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
      }
      options.onUpdate(next);
    },
    () => {
      // Non-fatal: SSE stream continues operating seamlessly if user signs out
    }
  );
}
