import type { User } from 'firebase/auth';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { db } from '../firebase';
import type { DriverDispatchStatus, RideCategory, VehicleType } from '../types';

export type LivePresenceRole = 'driver' | 'customer' | 'admin';

export interface LiveDriverStreamRecord {
  uid: string;
  role: LivePresenceRole;
  displayName: string;
  photoUrl?: string;
  lat: number;
  lng: number;
  latitude?: number;
  longitude?: number;
  timestamp?: number;
  heading: number;
  rotationDeg: number;
  speedKmh: number;
  accuracyMeters: number | null;
  isMoving: boolean;
  vehicleType: VehicleType | 'none';
  rideCategory?: RideCategory;
  carModel?: string;
  carPlate?: string;
  dispatchStatus?: DriverDispatchStatus;
  isBusy?: boolean;
  source?: 'watchPosition' | 'gps' | 'google_maps_share';
  updatedAt: number;
}

export interface PublishLivePresenceParams {
  user: User;
  role?: LivePresenceRole;
  lat: number;
  lng: number;
  timestamp?: number;
  heading?: number;
  rotationDeg?: number;
  speedKmh?: number;
  accuracyMeters?: number | null;
  isMoving?: boolean;
  vehicleType?: VehicleType | 'none';
  rideCategory?: RideCategory;
  displayName?: string;
  photoUrl?: string | null;
  carModel?: string;
  carPlate?: string;
  dispatchStatus?: DriverDispatchStatus;
  isBusy?: boolean;
  source?: 'watchPosition' | 'gps' | 'google_maps_share';
}

export type PublishDriverLocationParams = PublishLivePresenceParams;

export interface LiveLocationPushResult {
  ok: boolean;
  persistedToDatabase: boolean;
  timestamp: number;
}

/**
 * Fallback direct write into Firestore `/live_locations/{uid}` when the backend REST commit
 * could not persist directly (e.g., transient network/proxy glitch), guaranteeing live tracking
 * coordinates always reach the database.
 */
async function persistLiveLocationClientFallback(
  params: PublishLivePresenceParams,
  safeTimestamp: number,
  safeHeading: number,
  safeRotation: number,
  safeSpeed: number,
  safeAccuracy: number
): Promise<boolean> {
  const role: LivePresenceRole = params.role || 'driver';
  const vehicleType: VehicleType | 'none' =
    role !== 'driver'
      ? 'none'
      : params.vehicleType === 'motorcycle' || params.vehicleType === 'truck'
        ? params.vehicleType
        : 'car';
  const displayName = (
    params.displayName ||
    params.user.displayName ||
    (role === 'customer' ? 'Rider' : role === 'admin' ? 'Admin' : 'Online Driver')
  )
    .trim()
    .slice(0, 80);

  try {
    await setDoc(doc(db, 'live_locations', params.user.uid), {
      uid: params.user.uid,
      role,
      displayName: displayName || 'Live User',
      latitude: params.lat,
      longitude: params.lng,
      timestamp: safeTimestamp,
      accuracyMeters: safeAccuracy,
      heading: safeHeading,
      rotationDeg: safeRotation,
      speedKmh: safeSpeed,
      isMoving: Boolean(params.isMoving) || safeSpeed >= 1.5,
      vehicleType,
      source: params.source || 'watchPosition',
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends an authenticated user's live GPS coordinates (`latitude`, `longitude`, `timestamp`),
 * orientation, and compass rotation to the backend (`/api/live-location`), which immediately
 * streams the update into Firestore (`/live_locations/{uid}`) and broadcasts via SSE.
 * Uses `keepalive: true` so background / tab-hidden flushes complete reliably.
 */
export async function publishLivePresenceToBackend(
  params: PublishLivePresenceParams
): Promise<boolean> {
  const result = await sendLiveLocationToBackend(params);
  return result.ok;
}

export async function sendLiveLocationToBackend(
  params: PublishLivePresenceParams
): Promise<LiveLocationPushResult> {
  const { user, lat, lng } = params;
  const safeTimestamp =
    typeof params.timestamp === 'number' && Number.isFinite(params.timestamp) && params.timestamp > 0
      ? Math.round(params.timestamp)
      : Date.now();

  if (
    !user ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  ) {
    return { ok: false, persistedToDatabase: false, timestamp: safeTimestamp };
  }

  const safeHeading =
    typeof params.heading === 'number' && Number.isFinite(params.heading)
      ? ((Math.round(params.heading) % 360) + 360) % 360
      : 0;
  const safeRotation =
    typeof params.rotationDeg === 'number' && Number.isFinite(params.rotationDeg)
      ? ((Math.round(params.rotationDeg) % 360) + 360) % 360
      : safeHeading;
  const safeSpeed =
    typeof params.speedKmh === 'number' && Number.isFinite(params.speedKmh)
      ? Math.min(250, Math.max(0, Math.round(params.speedKmh * 10) / 10))
      : 0;
  const safeAccuracy =
    typeof params.accuracyMeters === 'number' &&
    Number.isFinite(params.accuracyMeters) &&
    params.accuracyMeters >= 0
      ? Math.min(10000, Math.round(params.accuracyMeters))
      : 0;
  const role: LivePresenceRole = params.role || 'driver';
  const vehicleType: VehicleType | 'none' =
    role !== 'driver'
      ? 'none'
      : params.vehicleType === 'motorcycle' || params.vehicleType === 'truck'
        ? params.vehicleType
        : 'car';

  try {
    const idToken = await user.getIdToken();
    if (!idToken) {
      return { ok: false, persistedToDatabase: false, timestamp: safeTimestamp };
    }

    const response = await fetch('/api/live-location', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
      body: JSON.stringify({
        role,
        latitude: lat,
        longitude: lng,
        lat,
        lng,
        timestamp: safeTimestamp,
        heading: safeHeading,
        rotationDeg: safeRotation,
        speedKmh: safeSpeed,
        accuracyMeters: params.accuracyMeters ?? null,
        isMoving: Boolean(params.isMoving),
        vehicleType,
        rideCategory: params.rideCategory,
        displayName:
          params.displayName ||
          user.displayName ||
          (role === 'customer' ? 'Rider' : role === 'admin' ? 'Admin' : 'Online Driver'),
        photoUrl: params.photoUrl ?? user.photoURL ?? undefined,
        carModel: params.carModel,
        carPlate: params.carPlate,
        dispatchStatus: params.dispatchStatus,
        isBusy: params.isBusy,
        source: params.source || 'watchPosition',
      }),
    });

    if (response.ok) {
      const json = (await response.json().catch(() => ({}))) as {
        persistedToDatabase?: boolean;
      };
      if (json.persistedToDatabase) {
        return { ok: true, persistedToDatabase: true, timestamp: safeTimestamp };
      }
      const fallbackSaved = await persistLiveLocationClientFallback(
        params,
        safeTimestamp,
        safeHeading,
        safeRotation,
        safeSpeed,
        safeAccuracy
      );
      return { ok: true, persistedToDatabase: fallbackSaved, timestamp: safeTimestamp };
    }

    // Backend unreachable or returned non-OK: ensure database still gets live coordinates
    const fallbackSaved = await persistLiveLocationClientFallback(
      params,
      safeTimestamp,
      safeHeading,
      safeRotation,
      safeSpeed,
      safeAccuracy
    );
    return { ok: fallbackSaved, persistedToDatabase: fallbackSaved, timestamp: safeTimestamp };
  } catch {
    const fallbackSaved = await persistLiveLocationClientFallback(
      params,
      safeTimestamp,
      safeHeading,
      safeRotation,
      safeSpeed,
      safeAccuracy
    );
    return { ok: fallbackSaved, persistedToDatabase: fallbackSaved, timestamp: safeTimestamp };
  }
}

export async function publishDriverLocationToBackend(
  params: PublishDriverLocationParams
): Promise<boolean> {
  return publishLivePresenceToBackend({ ...params, role: params.role || 'driver' });
}

/**
 * Removes an authenticated user from the live backend location stream & Firestore `/live_locations/{uid}` when going offline.
 */
export async function clearDriverLocationOnBackend(user: User): Promise<void> {
  if (!user) return;
  try {
    const idToken = await user.getIdToken();
    if (!idToken) return;
    await fetch('/api/live-location', {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
    });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Admin hard-purge: immediately expunges a deleted driver or customer from the real-time
 * live location broadcast store & Firestore `/live_locations/{uid}`.
 */
export async function purgeLivePresenceAsAdmin(adminUser: User | null, targetUid: string): Promise<void> {
  if (!adminUser || !targetUid) return;
  try {
    const idToken = await adminUser.getIdToken();
    if (!idToken) return;
    await fetch(`/api/admin/live-presence/${encodeURIComponent(targetUid)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
    });
  } catch {
    // Best-effort live stream purge
  }
}

/**
 * Fetches the current authoritative snapshot of live streaming users from the backend.
 */
export async function fetchLiveDriverSnapshot(
  signal?: AbortSignal
): Promise<LiveDriverStreamRecord[]> {
  try {
    const res = await fetch('/api/driver-locations', { signal });
    if (!res.ok) return [];
    const data = (await res.json()) as { ok?: boolean; vehicles?: LiveDriverStreamRecord[] };
    return data?.ok && Array.isArray(data.vehicles) ? data.vehicles : [];
  } catch {
    return [];
  }
}

export interface LiveDriverStatusUpdateEvent {
  uid: string;
  dispatchStatus: DriverDispatchStatus;
  isBusy: boolean;
  activeRideId?: string | null;
  updatedAt: number;
}

export interface LiveRideLockedEvent {
  rideId: string;
  lockedByDriverId: string;
  status: 'locked';
  lockedAt: number;
}

export interface LiveDriverStreamHandlers {
  onSnapshot?: (vehicles: LiveDriverStreamRecord[]) => void;
  onLocationUpdate?: (vehicle: LiveDriverStreamRecord) => void;
  onDriverStatusUpdate?: (update: LiveDriverStatusUpdateEvent) => void;
  onRideLocked?: (event: LiveRideLockedEvent) => void;
  onDriverOffline?: (uid: string) => void;
  onConnectionState?: (connected: boolean) => void;
}

/**
 * Subscribes to the real-time backend Server-Sent Events location stream (`/api/driver-locations/stream`)
 * with automatic reconnection and idempotent snapshot synchronization.
 */
export function subscribeToLiveDriverStream(handlers: LiveDriverStreamHandlers): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }

  let closed = false;
  let source: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let retryDelayMs = 1500;

  const connect = () => {
    if (closed) return;
    try {
      source = new EventSource('/api/driver-locations/stream');

      source.onopen = () => {
        retryDelayMs = 1500;
        handlers.onConnectionState?.(true);
      };

      source.addEventListener('snapshot', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as {
            vehicles?: LiveDriverStreamRecord[];
            lockedRides?: Partial<LiveRideLockedEvent>[];
          };
          if (Array.isArray(parsed.vehicles)) {
            handlers.onSnapshot?.(parsed.vehicles);
          }
          if (Array.isArray(parsed.lockedRides)) {
            for (const lock of parsed.lockedRides) {
              if (
                lock &&
                typeof lock.rideId === 'string' &&
                typeof lock.lockedByDriverId === 'string'
              ) {
                handlers.onRideLocked?.({
                  rideId: lock.rideId,
                  lockedByDriverId: lock.lockedByDriverId,
                  status: 'locked',
                  lockedAt:
                    typeof lock.lockedAt === 'number' && Number.isFinite(lock.lockedAt)
                      ? lock.lockedAt
                      : Date.now(),
                });
              }
            }
          }
        } catch {
          // Ignore malformed event
        }
      });

      source.addEventListener('location_update', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as LiveDriverStreamRecord;
          const lat = Number(parsed?.latitude ?? parsed?.lat);
          const lng = Number(parsed?.longitude ?? parsed?.lng);
          if (
            parsed &&
            typeof parsed.uid === 'string' &&
            Number.isFinite(lat) &&
            Number.isFinite(lng)
          ) {
            handlers.onLocationUpdate?.({
              ...parsed,
              lat,
              lng,
              latitude: lat,
              longitude: lng,
              timestamp:
                typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
                  ? parsed.timestamp
                  : parsed.updatedAt || Date.now(),
              role:
                parsed.role === 'customer' || parsed.role === 'admin' ? parsed.role : 'driver',
              rotationDeg:
                typeof parsed.rotationDeg === 'number' && Number.isFinite(parsed.rotationDeg)
                  ? parsed.rotationDeg
                  : parsed.heading || 0,
            });
          }
        } catch {
          // Ignore malformed event
        }
      });

      source.addEventListener('driver_status_update', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as Partial<LiveDriverStatusUpdateEvent>;
          if (
            parsed &&
            typeof parsed.uid === 'string' &&
            (parsed.dispatchStatus === 'available' || parsed.dispatchStatus === 'in_transit')
          ) {
            handlers.onDriverStatusUpdate?.({
              uid: parsed.uid,
              dispatchStatus: parsed.dispatchStatus,
              isBusy: parsed.dispatchStatus === 'in_transit' || Boolean(parsed.isBusy),
              activeRideId: typeof parsed.activeRideId === 'string' ? parsed.activeRideId : null,
              updatedAt:
                typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
                  ? parsed.updatedAt
                  : Date.now(),
            });
          }
        } catch {
          // Ignore malformed event
        }
      });

      source.addEventListener('ride_locked', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as Partial<LiveRideLockedEvent>;
          if (
            parsed &&
            typeof parsed.rideId === 'string' &&
            typeof parsed.lockedByDriverId === 'string'
          ) {
            handlers.onRideLocked?.({
              rideId: parsed.rideId,
              lockedByDriverId: parsed.lockedByDriverId,
              status: 'locked',
              lockedAt:
                typeof parsed.lockedAt === 'number' && Number.isFinite(parsed.lockedAt)
                  ? parsed.lockedAt
                  : Date.now(),
            });
          }
        } catch {
          // Ignore malformed event
        }
      });

      source.addEventListener('driver_offline', (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as { uid?: string };
          if (parsed && typeof parsed.uid === 'string') {
            handlers.onDriverOffline?.(parsed.uid);
          }
        } catch {
          // Ignore malformed event
        }
      });

      source.onerror = () => {
        handlers.onConnectionState?.(false);
        if (source) {
          source.close();
          source = null;
        }
        if (!closed) {
          reconnectTimer = window.setTimeout(() => {
            retryDelayMs = Math.min(15000, retryDelayMs * 1.6);
            connect();
          }, retryDelayMs);
        }
      };
    } catch {
      handlers.onConnectionState?.(false);
    }
  };

  connect();

  return () => {
    closed = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
    handlers.onConnectionState?.(false);
  };
}
