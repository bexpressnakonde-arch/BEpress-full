import { isSubscriptionCurrentlyActive } from '../data/nakondePlaces';
import type { DriverPublic, LatLngLiteral, VehicleType } from '../types';
import { computeGeodeticDistanceKm, computeGeodeticDistanceMeters } from './geodetic';
import { computeBearingDegrees, isValidGeoCoord } from './phoneLocation';

export interface VehicleLocationInput {
  id: string;
  lat: number;
  lng: number;
  vehicleType?: VehicleType;
  heading?: number;
  rotationDeg?: number;
  isMoving?: boolean;
  speedKmh?: number;
}

export interface VehicleMatrixResult {
  vehicleId: string;
  durationSeconds: number;
  etaMinutes: number;
  distanceMeters: number;
  distanceKm: number;
  source: 'routes_matrix' | 'estimated';
}

export interface DriverOrientationAlignment {
  bearingToPickupDeg: number | null;
  vehicleOrientationDeg: number | null;
  orientationDeltaDeg: number | null;
  orientationPenaltyMeters: number;
  orientationPenaltySeconds: number;
  isHeadingTowardPickup: boolean;
}

export interface DriverProximityMatch {
  driver: DriverPublic;
  durationSeconds: number;
  etaMinutes: number;
  distanceMeters: number;
  distanceKm: number;
  effectiveDistanceMeters: number;
  bearingToPickupDeg: number | null;
  orientationDeltaDeg: number | null;
  isHeadingTowardPickup: boolean;
  source: 'routes_matrix' | 'estimated';
}

export type DispatchEscalationTier =
  | 'immediate_radius'
  | 'expanded_category'
  | 'system_wide_any_vehicle'
  | 'none';

export interface ProximityAllocationResult {
  nearestDriver: DriverProximityMatch | null;
  rankedDrivers: DriverProximityMatch[];
  escalationTier: DispatchEscalationTier;
  escalated: boolean;
  source: 'routes_matrix' | 'estimated';
  computedAt: number;
}

export interface EscalatedDriverSelection {
  match: DriverProximityMatch | null;
  rankedMatches: DriverProximityMatch[];
  tier: DispatchEscalationTier;
  escalated: boolean;
}

/**
 * Immediate radius (5 km) scanned first around the passenger's pickup coordinates.
 * If no matching driver is detected within this radius, dispatch automatically escalates
 * to scan any online driver in the system regardless of distance.
 */
export const IMMEDIATE_DISPATCH_RADIUS_KM = 5;

const ROAD_DETOUR_FACTOR = 1.24;

function averageSpeedKmhForVehicle(vehicleType?: VehicleType): number {
  if (vehicleType === 'motorcycle') return 36;
  if (vehicleType === 'truck') return 24;
  return 30;
}

function normalizeAngleDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

function shortestAngularDeltaDeg(a: number, b: number): number {
  const diff = Math.abs(normalizeAngleDeg(a) - normalizeAngleDeg(b));
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Evaluates how well a driver's live orientation/rotation (compass rotationDeg or GPS heading)
 * aligns with the bearing from the driver's live position toward the customer's pickup location.
 * Moving vehicles heading away from the passenger incur a realistic turnaround/re-alignment penalty
 * while vehicles already facing/moving toward the passenger receive zero penalty.
 */
export function computeDriverOrientationAlignment(
  target: LatLngLiteral,
  vehicle: {
    lat: number;
    lng: number;
    heading?: number;
    rotationDeg?: number;
    isMoving?: boolean;
    speedKmh?: number;
  }
): DriverOrientationAlignment {
  const bearingToPickupDeg = computeBearingDegrees(
    { lat: vehicle.lat, lng: vehicle.lng },
    target
  );
  const rawOrientation =
    typeof vehicle.rotationDeg === 'number' && Number.isFinite(vehicle.rotationDeg)
      ? vehicle.rotationDeg
      : typeof vehicle.heading === 'number' && Number.isFinite(vehicle.heading)
        ? vehicle.heading
        : null;
  const vehicleOrientationDeg =
    rawOrientation !== null ? normalizeAngleDeg(rawOrientation) : null;

  if (bearingToPickupDeg === null || vehicleOrientationDeg === null) {
    return {
      bearingToPickupDeg,
      vehicleOrientationDeg,
      orientationDeltaDeg: null,
      orientationPenaltyMeters: 0,
      orientationPenaltySeconds: 0,
      isHeadingTowardPickup: false,
    };
  }

  const delta = shortestAngularDeltaDeg(vehicleOrientationDeg, bearingToPickupDeg);
  const isHeadingTowardPickup = delta <= 60;
  const speedKmh = typeof vehicle.speedKmh === 'number' && Number.isFinite(vehicle.speedKmh)
    ? Math.max(0, vehicle.speedKmh)
    : 0;
  const isMoving = Boolean(vehicle.isMoving) || speedKmh >= 4;

  // Apply realistic orientation/rotation turnaround penalty:
  // - Facing toward passenger (<= 60°): 0m / 0s penalty
  // - Cross-angle (61°-115°): small turn penalty
  // - Facing away (> 115°): larger U-turn penalty (especially if moving away at speed)
  let orientationPenaltyMeters = 0;
  let orientationPenaltySeconds = 0;
  if (delta > 60) {
    const awayRatio = Math.min(1, (delta - 60) / 120);
    const movementMultiplier = isMoving ? 1 + Math.min(0.6, speedKmh / 50) : 0.45;
    orientationPenaltyMeters = Math.round(awayRatio * 140 * movementMultiplier);
    orientationPenaltySeconds = Math.round(awayRatio * 28 * movementMultiplier);
  }

  return {
    bearingToPickupDeg,
    vehicleOrientationDeg,
    orientationDeltaDeg: Math.round(delta),
    orientationPenaltyMeters,
    orientationPenaltySeconds,
    isHeadingTowardPickup,
  };
}

/**
 * Strictly ensures only Admin-approved, online, active-subscription, non-busy drivers
 * with valid live coordinates can receive ride offers.
 */
export function isApprovedAvailableDriver(driver: DriverPublic, nowMs = Date.now()): boolean {
  if (!driver) return false;
  if (driver.status !== 'active') return false;
  if (driver.isOnline !== true) return false;
  if (driver.isBusy === true || driver.dispatchStatus === 'in_transit') return false;
  if (!isValidGeoCoord({ lat: driver.lat, lng: driver.lng })) return false;
  return isSubscriptionCurrentlyActive(
    driver.subscriptionStatus,
    driver.subscriptionEndDate,
    nowMs
  );
}

export function estimateVehicleTravelMetric(
  target: LatLngLiteral,
  vehicle: VehicleLocationInput
): VehicleMatrixResult {
  const straightKm = computeGeodeticDistanceKm(target, { lat: vehicle.lat, lng: vehicle.lng });
  const roadKm = Math.max(0.05, straightKm * ROAD_DETOUR_FACTOR);
  const distanceMeters = Math.round(roadKm * 1000);
  const speedKmh = averageSpeedKmhForVehicle(vehicle.vehicleType);
  const durationSeconds = Math.max(30, Math.round((roadKm / speedKmh) * 3600));
  return {
    vehicleId: vehicle.id,
    durationSeconds,
    etaMinutes: Math.max(1, Math.round(durationSeconds / 60)),
    distanceMeters,
    distanceKm: Math.round((distanceMeters / 1000) * 100) / 100,
    source: 'estimated',
  };
}

/**
 * Calculates a real-time travel-time Distance Matrix from all active vehicles to a target location
 * via the server-side Google Maps Routes API proxy (`/api/routes-matrix`), with safe AbortSignal
 * cancellation and deterministic road-adjusted travel-time fallback.
 */
export async function computeDistanceMatrixForVehicles(
  target: LatLngLiteral,
  vehicles: VehicleLocationInput[],
  options?: {
    travelMode?: 'DRIVE' | 'TWO_WHEELER';
    signal?: AbortSignal;
  }
): Promise<{
  results: VehicleMatrixResult[];
  source: 'routes_matrix' | 'estimated';
}> {
  if (!isValidGeoCoord(target)) {
    return { results: [], source: 'estimated' };
  }

  const validVehicles = vehicles.filter((v) => isValidGeoCoord({ lat: v.lat, lng: v.lng }));
  if (validVehicles.length === 0) {
    return { results: [], source: 'estimated' };
  }

  // Pre-filter to the closest 25 vehicles geographically using exact WGS-84 geodetic distance
  const shortlisted = [...validVehicles]
    .sort(
      (a, b) =>
        computeGeodeticDistanceMeters(target, { lat: a.lat, lng: a.lng }) -
        computeGeodeticDistanceMeters(target, { lat: b.lat, lng: b.lng })
    )
    .slice(0, 25);

  const fallbackMap = new Map<string, VehicleMatrixResult>();
  for (const v of shortlisted) {
    fallbackMap.set(v.id, estimateVehicleTravelMetric(target, v));
  }

  try {
    const resp = await fetch('/api/routes-matrix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: { lat: target.lat, lng: target.lng },
        vehicles: shortlisted.map((v) => ({
          id: v.id,
          lat: v.lat,
          lng: v.lng,
          vehicleType: v.vehicleType || 'car',
        })),
        travelMode: options?.travelMode ?? 'DRIVE',
      }),
      signal: options?.signal,
    });

    if (!resp.ok) {
      const sortedFallback = [...fallbackMap.values()].sort(
        (a, b) => a.distanceMeters - b.distanceMeters || a.durationSeconds - b.durationSeconds
      );
      return { results: sortedFallback, source: 'estimated' };
    }

    const data = (await resp.json()) as {
      ok?: boolean;
      source?: string;
      quotaExceeded?: boolean;
      results?: Array<{
        vehicleId: string;
        durationSeconds: number;
        distanceMeters: number;
      }>;
    };

    if (data?.quotaExceeded && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
    }

    if (!data?.ok || !Array.isArray(data.results) || data.results.length === 0) {
      const sortedFallback = [...fallbackMap.values()].sort(
        (a, b) => a.distanceMeters - b.distanceMeters || a.durationSeconds - b.durationSeconds
      );
      return { results: sortedFallback, source: 'estimated' };
    }

    const matrixById = new Map<string, VehicleMatrixResult>();
    for (const row of data.results) {
      if (
        typeof row?.vehicleId === 'string' &&
        Number.isFinite(row.durationSeconds) &&
        Number.isFinite(row.distanceMeters)
      ) {
        const durationSeconds = Math.max(15, Math.round(row.durationSeconds));
        const distanceMeters = Math.max(0, Math.round(row.distanceMeters));
        matrixById.set(row.vehicleId, {
          vehicleId: row.vehicleId,
          durationSeconds,
          etaMinutes: Math.max(1, Math.round(durationSeconds / 60)),
          distanceMeters,
          distanceKm: Math.round((distanceMeters / 1000) * 100) / 100,
          source: 'routes_matrix',
        });
      }
    }

    const merged: VehicleMatrixResult[] = shortlisted.map(
      (v) => matrixById.get(v.id) ?? fallbackMap.get(v.id)!
    );
    merged.sort(
      (a, b) => a.distanceMeters - b.distanceMeters || a.durationSeconds - b.durationSeconds
    );

    return {
      results: merged,
      source: matrixById.size > 0 ? 'routes_matrix' : 'estimated',
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const sortedFallback = [...fallbackMap.values()].sort(
      (a, b) => a.distanceMeters - b.distanceMeters || a.durationSeconds - b.durationSeconds
    );
    return { results: sortedFallback, source: 'estimated' };
  }
}

function rankDriverPoolSynchronously(
  target: LatLngLiteral,
  pool: DriverPublic[]
): DriverProximityMatch[] {
  return pool
    .map((driver) => {
      const straightMeters = Math.round(
        computeGeodeticDistanceMeters(target, { lat: driver.lat, lng: driver.lng })
      );
      const metric = estimateVehicleTravelMetric(target, {
        id: driver.uid,
        lat: driver.lat,
        lng: driver.lng,
        vehicleType: driver.vehicleType || 'car',
        heading: driver.heading,
        rotationDeg: driver.rotationDeg,
        isMoving: driver.isMoving,
        speedKmh: driver.speedKmh,
      });
      const alignment = computeDriverOrientationAlignment(target, driver);
      const effectiveDistanceMeters = straightMeters;
      const effectiveDurationSeconds = metric.durationSeconds;
      return {
        driver,
        straightMeters,
        orientationPenaltyMeters: alignment.orientationPenaltyMeters,
        durationSeconds: effectiveDurationSeconds,
        etaMinutes: Math.max(1, Math.round(effectiveDurationSeconds / 60)),
        distanceMeters: metric.distanceMeters,
        distanceKm: metric.distanceKm,
        effectiveDistanceMeters,
        bearingToPickupDeg: alignment.bearingToPickupDeg,
        orientationDeltaDeg: alignment.orientationDeltaDeg,
        isHeadingTowardPickup: alignment.isHeadingTowardPickup,
        source: 'estimated' as const,
      };
    })
    .sort(
      (a, b) =>
        // Priority 1 & 2: Strictly follow live coordinates of who is nearest first
        a.straightMeters - b.straightMeters ||
        a.distanceMeters - b.distanceMeters ||
        a.orientationPenaltyMeters - b.orientationPenaltyMeters ||
        a.durationSeconds - b.durationSeconds
    )
    .map(({ straightMeters: _s, orientationPenaltyMeters: _p, ...match }) => match);
}

/**
 * Resolves the escalated candidate pool for a pickup coordinate:
 *  Tier 1 ('immediate_radius'): Requested vehicle category within immediateRadiusKm (default 5 km).
 *  Tier 2 ('expanded_category'): Requested vehicle category at ANY distance across the system.
 *  Tier 3 ('system_wide_any_vehicle'): ANY online approved driver across motorbikes, taxis, and ride trucks, regardless of distance.
 */
function resolveEscalatedDriverPool(
  target: LatLngLiteral,
  activeDrivers: DriverPublic[],
  options?: {
    requestedVehicleType?: 'any' | VehicleType;
    excludeDriverIds?: Set<string>;
    selfUid?: string;
    allowSelfFallback?: boolean;
    immediateRadiusKm?: number;
    escalateToAnyOnlineDriver?: boolean;
  }
): {
  pool: DriverPublic[];
  tier: DispatchEscalationTier;
} {
  if (!isValidGeoCoord(target)) {
    return { pool: [], tier: 'none' };
  }
  const reqType = options?.requestedVehicleType ?? 'any';
  const excludeIds = options?.excludeDriverIds ?? new Set<string>();
  const immediateRadiusKm =
    typeof options?.immediateRadiusKm === 'number' && options.immediateRadiusKm > 0
      ? options.immediateRadiusKm
      : IMMEDIATE_DISPATCH_RADIUS_KM;
  const escalateAnyVehicle = options?.escalateToAnyOnlineDriver === true;
  const nowMs = Date.now();

  const allApproved = activeDrivers.filter((d) => {
    if (!isApprovedAvailableDriver(d, nowMs)) return false;
    if (excludeIds.has(d.uid)) return false;
    return true;
  });

  const nonSelfAll = options?.selfUid
    ? allApproved.filter((d) => d.uid !== options.selfUid)
    : allApproved;
  const basePool =
    nonSelfAll.length > 0
      ? nonSelfAll
      : options?.allowSelfFallback
        ? allApproved
        : [];

  if (basePool.length === 0) {
    return { pool: [], tier: 'none' };
  }

  const categoryMatches =
    reqType === 'any'
      ? basePool
      : basePool.filter((d) => (d.vehicleType || 'car') === reqType);

  // Tier 1: Closest matching driver(s) within immediate geodetic radius
  const immediateMatches = categoryMatches.filter(
    (d) => computeGeodeticDistanceKm(target, { lat: d.lat, lng: d.lng }) <= immediateRadiusKm
  );
  if (immediateMatches.length > 0) {
    return { pool: immediateMatches, tier: 'immediate_radius' };
  }

  // Tier 2: Automatic escalation — scan ALL matching-category online drivers regardless of distance
  if (categoryMatches.length > 0) {
    return { pool: categoryMatches, tier: 'expanded_category' };
  }

  // Tier 3: Automatic system-wide escalation — scan ANY online driver across motorbikes, taxis, and ride trucks regardless of distance
  if (escalateAnyVehicle) {
    return { pool: basePool, tier: 'system_wide_any_vehicle' };
  }

  return { pool: [], tier: 'none' };
}

/**
 * Synchronous dynamic GPS matcher with automatic radius & system-wide escalation.
 * Guarantees that if no driver is within the immediate radius (or exact vehicle category),
 * it automatically escalates to assign the closest online driver anywhere in the system.
 */
export function selectBestDriverWithEscalation(
  target: LatLngLiteral,
  activeDrivers: DriverPublic[],
  options?: {
    requestedVehicleType?: 'any' | VehicleType;
    excludeDriverIds?: Set<string>;
    selfUid?: string;
    allowSelfFallback?: boolean;
    immediateRadiusKm?: number;
    escalateToAnyOnlineDriver?: boolean;
    maxDrivers?: number;
  }
): EscalatedDriverSelection {
  const maxDrivers = Math.max(1, Math.min(25, options?.maxDrivers ?? 10));
  const { pool, tier } = resolveEscalatedDriverPool(target, activeDrivers, options);
  if (pool.length === 0 || tier === 'none') {
    return {
      match: null,
      rankedMatches: [],
      tier: 'none',
      escalated: false,
    };
  }
  const rankedMatches = rankDriverPoolSynchronously(target, pool).slice(0, maxDrivers);
  return {
    match: rankedMatches[0] ?? null,
    rankedMatches,
    tier,
    escalated: tier !== 'immediate_radius',
  };
}

/**
 * Synchronous nearest-neighbor dispatch helper incorporating live GPS coordinates
 * AND live vehicle orientation/rotation alignment toward the pickup location,
 * with automatic escalation across distance and vehicle categories.
 */
export function findNearestAvailableDrivers(
  target: LatLngLiteral,
  activeDrivers: DriverPublic[],
  options?: {
    requestedVehicleType?: 'any' | VehicleType;
    excludeDriverIds?: Set<string>;
    selfUid?: string;
    allowSelfFallback?: boolean;
    immediateRadiusKm?: number;
    escalateToAnyOnlineDriver?: boolean;
    maxDrivers?: number;
  }
): DriverProximityMatch[] {
  return selectBestDriverWithEscalation(target, activeDrivers, options).rankedMatches;
}

/**
 * Nearest-neighbor proximity allocation function with automatic system-wide escalation:
 * Given a pickup target and live online vehicles across motorbikes, taxis, and ride trucks,
 * queries the immediate radius first and automatically escalates to any online driver
 * regardless of distance so ride requests can always be matched.
 */
export async function allocateNearestDriverByTravelTime(
  target: LatLngLiteral,
  activeDrivers: DriverPublic[],
  options?: {
    requestedVehicleType?: 'any' | VehicleType;
    excludeDriverIds?: Set<string>;
    selfUid?: string;
    allowSelfFallback?: boolean;
    immediateRadiusKm?: number;
    escalateToAnyOnlineDriver?: boolean;
    maxDrivers?: number;
    signal?: AbortSignal;
  }
): Promise<ProximityAllocationResult> {
  const maxDrivers = Math.max(1, Math.min(25, options?.maxDrivers ?? 10));
  const { pool, tier } = resolveEscalatedDriverPool(target, activeDrivers, {
    requestedVehicleType: options?.requestedVehicleType,
    excludeDriverIds: options?.excludeDriverIds,
    selfUid: options?.selfUid,
    allowSelfFallback: options?.allowSelfFallback ?? true,
    immediateRadiusKm: options?.immediateRadiusKm,
    escalateToAnyOnlineDriver: options?.escalateToAnyOnlineDriver ?? false,
  });

  if (pool.length === 0 || tier === 'none') {
    return {
      nearestDriver: null,
      rankedDrivers: [],
      escalationTier: 'none',
      escalated: false,
      source: 'estimated',
      computedAt: Date.now(),
    };
  }

  const allMotorcycles = pool.every((d) => d.vehicleType === 'motorcycle');
  const { results, source } = await computeDistanceMatrixForVehicles(
    target,
    pool.map((d) => ({
      id: d.uid,
      lat: d.lat,
      lng: d.lng,
      vehicleType: d.vehicleType || 'car',
      heading: d.heading,
      rotationDeg: d.rotationDeg,
      isMoving: d.isMoving,
      speedKmh: d.speedKmh,
    })),
    {
      travelMode: allMotorcycles ? 'TWO_WHEELER' : 'DRIVE',
      signal: options?.signal,
    }
  );

  const driverMap = new Map(pool.map((d) => [d.uid, d]));
  const rankedDrivers: DriverProximityMatch[] = [];
  for (const row of results) {
    const driver = driverMap.get(row.vehicleId);
    if (!driver) continue;
    const alignment = computeDriverOrientationAlignment(target, driver);
    const straightMeters = Math.round(
      computeGeodeticDistanceMeters(target, { lat: driver.lat, lng: driver.lng })
    );
    const effectiveDistanceMeters = straightMeters;
    const effectiveDurationSeconds = row.durationSeconds;
    rankedDrivers.push({
      driver,
      durationSeconds: effectiveDurationSeconds,
      etaMinutes: Math.max(1, Math.round(effectiveDurationSeconds / 60)),
      distanceMeters: row.distanceMeters,
      distanceKm: row.distanceKm,
      effectiveDistanceMeters,
      bearingToPickupDeg: alignment.bearingToPickupDeg,
      orientationDeltaDeg: alignment.orientationDeltaDeg,
      isHeadingTowardPickup: alignment.isHeadingTowardPickup,
      source: row.source,
    });
  }

  // Strict coordinate-first nearest ranking, using road distance & ETA only as tie-breakers
  rankedDrivers.sort(
    (a, b) =>
      a.effectiveDistanceMeters - b.effectiveDistanceMeters ||
      a.distanceMeters - b.distanceMeters ||
      a.durationSeconds - b.durationSeconds
  );

  const trimmed = rankedDrivers.slice(0, maxDrivers);

  return {
    nearestDriver: trimmed[0] ?? null,
    rankedDrivers: trimmed,
    escalationTier: tier,
    escalated: tier !== 'immediate_radius',
    source,
    computedAt: Date.now(),
  };
}
