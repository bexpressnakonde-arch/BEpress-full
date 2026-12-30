import type { User } from 'firebase/auth';
import type { DriverDispatchStatus, DriverPublic, LatLngLiteral, VehicleType } from '../types';

export interface ServerMatchedDriver {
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

export interface RideRequestMatchResponse {
  ok: boolean;
  requestedVehicleType: VehicleType;
  searchOriginSource?: 'customer_live_gps' | 'pickup_pin';
  searchOriginCoord?: LatLngLiteral;
  searchRadiusKm?: number | null;
  totalMatching: number;
  matchedDriver: ServerMatchedDriver | null;
  availableDrivers: ServerMatchedDriver[];
  serverTime?: number;
  error?: string;
}

export interface DriverStatusTransitionResponse {
  ok: boolean;
  rideId: string;
  rideLocked?: boolean;
  driverId: string | null;
  driverStatus: DriverDispatchStatus;
  databaseUpdated: boolean;
  navigationTarget?: {
    pickup: { lat: number; lng: number; name: string };
    dropoff: { lat: number; lng: number; name: string };
    mode: 'pickup_navigation' | 'dropoff_navigation';
  };
  error?: string;
}

/**
 * Intercepts a customer ride request, extracts the customer's live GPS coordinates,
 * and calls the server-side radial search endpoint (`POST /api/rides/request`),
 * calculating exact WGS-84 geodetic distances across online, unbooked drivers matching
 * the requested vehicle type (`car`, `motorcycle`, or `truck`).
 */
export async function requestMatchingDriverViaApi(params: {
  user: User;
  pickup: LatLngLiteral;
  customerLiveGps?: LatLngLiteral | null;
  vehicleType: VehicleType;
  excludeDriverIds?: string[];
  signal?: AbortSignal;
}): Promise<RideRequestMatchResponse | null> {
  const { user, pickup, customerLiveGps, vehicleType, excludeDriverIds, signal } = params;
  if (!user) return null;

  try {
    const idToken = await user.getIdToken();
    if (!idToken) return null;

    const hasValidLiveGps = Boolean(
      customerLiveGps &&
        Number.isFinite(customerLiveGps.lat) &&
        Number.isFinite(customerLiveGps.lng) &&
        Math.abs(customerLiveGps.lat) <= 90 &&
        Math.abs(customerLiveGps.lng) <= 180
    );

    const response = await fetch('/api/rides/request', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        pickup: { lat: pickup.lat, lng: pickup.lng },
        customerLiveGps: hasValidLiveGps
          ? { lat: customerLiveGps!.lat, lng: customerLiveGps!.lng }
          : undefined,
        vehicleType,
        excludeDriverIds: Array.isArray(excludeDriverIds) ? excludeDriverIds.slice(0, 30) : [],
      }),
      signal,
    });

    if (!response.ok) return null;
    const data = (await response.json()) as RideRequestMatchResponse;
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

/**
 * Triggers the authenticated ride acceptance API update (`POST /api/rides/:rideId/accept`),
 * transitioning the driver's database & live-stream status to `'in_transit'` and returning
 * the active navigation target for the driver's map HUD.
 */
export async function notifyRideAcceptedApi(
  user: User | null | undefined,
  rideId: string
): Promise<DriverStatusTransitionResponse | null> {
  if (!user || !rideId?.trim()) return null;
  try {
    const idToken = await user.getIdToken();
    if (!idToken) return null;

    const response = await fetch(`/api/rides/${encodeURIComponent(rideId.trim())}/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
      body: JSON.stringify({ status: 'in_transit' }),
    });
    if (!response.ok) return null;
    return (await response.json()) as DriverStatusTransitionResponse;
  } catch {
    return null;
  }
}

/**
 * Triggers the authenticated drop-off completion API (`POST /api/rides/:rideId/complete`),
 * automatically reverting the driver's database & live-stream status back to `'available'`.
 */
export async function notifyRideCompletedApi(
  user: User | null | undefined,
  rideId: string
): Promise<DriverStatusTransitionResponse | null> {
  if (!user || !rideId?.trim()) return null;
  try {
    const idToken = await user.getIdToken();
    if (!idToken) return null;

    const response = await fetch(`/api/rides/${encodeURIComponent(rideId.trim())}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
      body: JSON.stringify({ status: 'available' }),
    });
    if (!response.ok) return null;
    return (await response.json()) as DriverStatusTransitionResponse;
  } catch {
    return null;
  }
}

/**
 * Triggers the authenticated cancellation API (`POST /api/rides/:rideId/cancel`),
 * automatically reverting the assigned driver's status back to `'available'` in the database
 * and live dispatch pool.
 */
export async function notifyRideCancelledApi(
  user: User | null | undefined,
  rideId: string,
  driverId?: string | null
): Promise<DriverStatusTransitionResponse | null> {
  if (!user || !rideId?.trim()) return null;
  try {
    const idToken = await user.getIdToken();
    if (!idToken) return null;

    const response = await fetch(`/api/rides/${encodeURIComponent(rideId.trim())}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      keepalive: true,
      body: JSON.stringify({
        driverId: typeof driverId === 'string' && driverId.trim() ? driverId.trim() : undefined,
      }),
    });
    if (!response.ok) return null;
    return (await response.json()) as DriverStatusTransitionResponse;
  } catch {
    return null;
  }
}
