import type { LatLngLiteral } from '../types';

/**
 * WGS-84 Reference Ellipsoid constants for exact geodetic distance calculations
 * (Vincenty's inverse formula).
 */
const WGS84_A = 6378137.0; // Semi-major axis in meters
const WGS84_F = 1 / 298.257223563; // Flattening
const WGS84_B = WGS84_A * (1 - WGS84_F); // Semi-minor axis in meters

/**
 * Radial search rings (in kilometers) expanded sequentially around the customer's
 * live GPS coordinates to locate the nearest active online driver.
 */
export const RADIAL_SEARCH_RINGS_KM = [2, 5, 15, 50, Number.POSITIVE_INFINITY] as const;

function fallbackHaversineMeters(a: LatLngLiteral, b: LatLngLiteral): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371008.8; // Mean Earth radius in meters (IUGG)
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

/**
 * Computes the exact geodetic surface distance (in meters) between two WGS-84 coordinates
 * using Vincenty's inverse formula (accurate to < 0.5 mm on Earth's ellipsoid),
 * with an automatic IUGG Haversine fallback for antipodal edge cases.
 */
export function computeGeodeticDistanceMeters(
  origin: LatLngLiteral,
  destination: LatLngLiteral
): number {
  if (
    !origin ||
    !destination ||
    !Number.isFinite(origin.lat) ||
    !Number.isFinite(origin.lng) ||
    !Number.isFinite(destination.lat) ||
    !Number.isFinite(destination.lng)
  ) {
    return Number.POSITIVE_INFINITY;
  }

  const phi1 = (origin.lat * Math.PI) / 180;
  const phi2 = (destination.lat * Math.PI) / 180;
  const L = ((destination.lng - origin.lng) * Math.PI) / 180;

  if (Math.abs(phi1 - phi2) < 1e-12 && Math.abs(L) < 1e-12) {
    return 0;
  }

  const U1 = Math.atan((1 - WGS84_F) * Math.tan(phi1));
  const U2 = Math.atan((1 - WGS84_F) * Math.tan(phi2));
  const sinU1 = Math.sin(U1);
  const cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2);
  const cosU2 = Math.cos(U2);

  let lambda = L;
  let lambdaP = 0;
  let iterLimit = 100;
  let sinSigma = 0;
  let cosSigma = 0;
  let sigma = 0;
  let sinAlpha = 0;
  let cosSqAlpha = 0;
  let cos2SigmaM = 0;

  while (iterLimit > 0) {
    const sinLambda = Math.sin(lambda);
    const cosLambda = Math.cos(lambda);
    const term1 = cosU2 * sinLambda;
    const term2 = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.sqrt(term1 * term1 + term2 * term2);
    if (sinSigma === 0) return 0;

    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha : 0;

    const C = (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha));
    lambdaP = lambda;
    lambda =
      L +
      (1 - C) *
        WGS84_F *
        sinAlpha *
        (sigma +
          C *
            sinSigma *
            (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));

    if (Math.abs(lambda - lambdaP) <= 1e-12) break;
    iterLimit -= 1;
  }

  if (iterLimit === 0) {
    return fallbackHaversineMeters(origin, destination);
  }

  const uSq = (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B);
  const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma =
    B *
    sinSigma *
    (cos2SigmaM +
      (B / 4) *
        (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
          (B / 6) *
            cos2SigmaM *
            (-3 + 4 * sinSigma * sinSigma) *
            (-3 + 4 * cos2SigmaM * cos2SigmaM)));

  const meters = WGS84_B * A * (sigma - deltaSigma);
  return Number.isFinite(meters) && meters >= 0 ? meters : fallbackHaversineMeters(origin, destination);
}

/**
 * Exact WGS-84 geodetic distance in kilometers.
 */
export function computeGeodeticDistanceKm(
  origin: LatLngLiteral,
  destination: LatLngLiteral
): number {
  const meters = computeGeodeticDistanceMeters(origin, destination);
  return Number.isFinite(meters) ? meters / 1000 : Number.POSITIVE_INFINITY;
}
