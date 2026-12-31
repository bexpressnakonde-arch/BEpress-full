import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import type {
  DriverDispatchStatus,
  LiveLocationRecord,
  RideCategory,
  VehicleType,
} from '../types';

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

function mapDocToLiveStreamRecord(
  docId: string,
  data: Partial<LiveLocationRecord>
): LiveDriverStreamRecord | null {
  const lat = Number(data.latitude);
  const lng = Number(data.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  const ts =
    typeof data.timestamp === 'number' && Number.isFinite(data.timestamp) && data.timestamp > 0
      ? data.timestamp
      : Date.now();
  const role: LivePresenceRole =
    data.role === 'customer' || data.role === 'admin' ? data.role : 'driver';
  const heading =
    typeof data.heading === 'number' && Number.isFinite(data.heading) ? data.heading : 0;
  const rotationDeg =
    typeof data.rotationDeg === 'number' && Number.isFinite(data.rotationDeg)
      ? data.rotationDeg
      : heading;

  return {
    uid: data.uid || docId,
    role,
    displayName: data.displayName || (role === 'driver' ? 'Online Driver' : 'Live User'),
    lat,
    lng,
    latitude: lat,
    longitude: lng,
    timestamp: ts,
    heading,
    rotationDeg,
    speedKmh:
      typeof data.speedKmh === 'number' && Number.isFinite(data.speedKmh) ? data.speedKmh : 0,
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

/**
 * Writes an authenticated user's live GPS coordinates (`latitude`, `longitude`, `timestamp`),
 * heading, and compass rotation directly into Firestore (`/live_locations/{uid}`),
 * strictly matching `isValidLiveLocation()` in `firestore.rules`.
 */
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
  const displayName = (
    params.displayName ||
    user.displayName ||
    (role === 'customer' ? 'Rider' : role === 'admin' ? 'Admin' : 'Online Driver')
  )
    .trim()
    .slice(0, 80);

  try {
    await setDoc(doc(db, 'live_locations', user.uid), {
      uid: user.uid,
      role,
      displayName: displayName || 'Live User',
      latitude: lat,
      longitude: lng,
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
    return { ok: true, persistedToDatabase: true, timestamp: safeTimestamp };
  } catch {
    return { ok: false, persistedToDatabase: false, timestamp: safeTimestamp };
  }
}

export async function publishLivePresenceToBackend(
  params: PublishLivePresenceParams
): Promise<boolean> {
  const result = await sendLiveLocationToBackend(params);
  return result.ok;
}

export async function publishDriverLocationToBackend(
  params: PublishDriverLocationParams
): Promise<boolean> {
  return publishLivePresenceToBackend({ ...params, role: params.role || 'driver' });
}

/**
 * Removes an authenticated user's live presence document directly from Firestore
 * (`/live_locations/{uid}`) when going offline.
 */
export async function clearDriverLocationOnBackend(user: User): Promise<void> {
  if (!user?.uid) return;
  try {
    await deleteDoc(doc(db, 'live_locations', user.uid));
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Admin hard-purge: directly removes a deleted driver or customer's live location
 * document from Firestore (`/live_locations/{targetUid}`).
 */
export async function purgeLivePresenceAsAdmin(
  adminUser: User | null,
  targetUid: string
): Promise<void> {
  if (!adminUser || !targetUid?.trim()) return;
  try {
    await deleteDoc(doc(db, 'live_locations', targetUid.trim()));
  } catch {
    // Best-effort live presence purge
  }
}

/**
 * Fetches the current snapshot of live streaming drivers directly from Firestore (`/live_locations`).
 */
export async function fetchLiveDriverSnapshot(): Promise<LiveDriverStreamRecord[]> {
  if (!auth.currentUser) return [];
  try {
    const snap = await getDocs(
      query(collection(db, 'live_locations'), where('role', '==', 'driver'), limit(100))
    );
    const vehicles: LiveDriverStreamRecord[] = [];
    snap.forEach((d) => {
      const mapped = mapDocToLiveStreamRecord(d.id, d.data() as Partial<LiveLocationRecord>);
      if (mapped) vehicles.push(mapped);
    });
    return vehicles;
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
 * Subscribes directly to Firestore real-time `/live_locations` updates (gated by Firebase Auth),
 * replacing legacy backend SSE streams with pure client-side Firestore `onSnapshot` listeners.
 */
export function subscribeToLiveDriverStream(handlers: LiveDriverStreamHandlers): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let closed = false;
  let unsubFirestore: (() => void) | null = null;
  let previousIds = new Set<string>();
  let initializedSnapshot = false;

  const stopFirestore = () => {
    if (unsubFirestore) {
      unsubFirestore();
      unsubFirestore = null;
    }
    previousIds.clear();
    initializedSnapshot = false;
    handlers.onConnectionState?.(false);
  };

  const startFirestore = () => {
    if (closed || unsubFirestore) return;
    const q = query(collection(db, 'live_locations'), where('role', '==', 'driver'), limit(100));
    unsubFirestore = onSnapshot(
      q,
      (snap) => {
        if (closed) return;
        handlers.onConnectionState?.(true);
        const records: LiveDriverStreamRecord[] = [];
        const currentIds = new Set<string>();

        snap.forEach((docSnap) => {
          const mapped = mapDocToLiveStreamRecord(
            docSnap.id,
            docSnap.data() as Partial<LiveLocationRecord>
          );
          if (mapped) {
            records.push(mapped);
            currentIds.add(mapped.uid);
          }
        });

        if (!initializedSnapshot) {
          initializedSnapshot = true;
          previousIds = currentIds;
          handlers.onSnapshot?.(records);
          return;
        }

        for (const change of snap.docChanges()) {
          if (change.type === 'removed') {
            handlers.onDriverOffline?.(change.doc.id);
          } else {
            const mapped = mapDocToLiveStreamRecord(
              change.doc.id,
              change.doc.data() as Partial<LiveLocationRecord>
            );
            if (mapped) {
              handlers.onLocationUpdate?.(mapped);
            }
          }
        }

        for (const oldId of previousIds) {
          if (!currentIds.has(oldId)) {
            handlers.onDriverOffline?.(oldId);
          }
        }
        previousIds = currentIds;
      },
      () => {
        handlers.onConnectionState?.(false);
      }
    );
  };

  const unsubAuth = onAuthStateChanged(auth, (signedInUser) => {
    if (closed) return;
    if (signedInUser) {
      startFirestore();
    } else {
      stopFirestore();
    }
  });

  if (auth.currentUser) {
    startFirestore();
  }

  return () => {
    closed = true;
    unsubAuth();
    stopFirestore();
  };
}
