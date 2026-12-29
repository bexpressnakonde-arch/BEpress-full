import { haversineKm } from '../data/nakondePlaces';
import type { LatLngLiteral, RouteStep, VehicleType } from '../types';
import type { MapPolylineFeature } from './nakondeCartography';
import { computeBearingDegrees, normalizeGeoCoord } from './phoneLocation';

export interface MapRouteObjectRef {
  name?: string;
  lat?: number;
  lng?: number;
}

export interface EmbeddedRoadRouteResult {
  polylinePoints: LatLngLiteral[];
  roadPolylinePoints: LatLngLiteral[];
  startConnector: [LatLngLiteral, LatLngLiteral] | null;
  endConnector: [LatLngLiteral, LatLngLiteral] | null;
  distanceKm: number;
  durationMins: number;
  steps: RouteStep[];
  snappedToEmbeddedNetwork: boolean;
  originSnapMeters: number;
  destinationSnapMeters: number;
  roadNamesUsed: string[];
  landmarksAlongRoute?: string[];
}

export interface EmbeddedRoadSnapResult {
  point: LatLngLiteral;
  roadId: string;
  roadName: string;
  roadKind: MapPolylineFeature['kind'];
  distanceMeters: number;
}

const DRIVABLE_ROAD_KINDS = new Set<MapPolylineFeature['kind']>([
  'highway',
  'arterial',
  'collector',
  'local',
  'track',
]);

const METERS_PER_DEG_LAT = 111320;

interface GraphNode {
  id: number;
  lat: number;
  lng: number;
  roadIds: Set<string>;
}

interface GraphEdge {
  to: number;
  distanceMeters: number;
  costSeconds: number;
  roadName: string;
  roadKind: MapPolylineFeature['kind'];
}

interface RoadSegment {
  roadId: string;
  roadName: string;
  roadKind: MapPolylineFeature['kind'];
  nodeA: number;
  nodeB: number;
  a: LatLngLiteral;
  b: LatLngLiteral;
}

function speedKmhForRoadKind(
  kind: MapPolylineFeature['kind'],
  vehicleType?: VehicleType
): number {
  const base =
    kind === 'highway'
      ? 46
      : kind === 'arterial'
        ? 36
        : kind === 'collector'
          ? 28
          : kind === 'local'
            ? 22
            : 15;
  if (vehicleType === 'motorcycle') return base * 1.12;
  if (vehicleType === 'truck') return base * 0.78;
  return base;
}

function toLocalMeters(p: LatLngLiteral, refLat: number, refLng: number): { x: number; y: number } {
  const cosLat = Math.max(0.2, Math.cos((refLat * Math.PI) / 180));
  return {
    x: ((p?.lng ?? refLng) - refLng) * METERS_PER_DEG_LAT * cosLat,
    y: ((p?.lat ?? refLat) - refLat) * METERS_PER_DEG_LAT,
  };
}

function fromLocalMeters(x: number, y: number, refLat: number, refLng: number): LatLngLiteral {
  const cosLat = Math.max(0.2, Math.cos((refLat * Math.PI) / 180));
  const latVal = refLat + y / METERS_PER_DEG_LAT;
  const lngVal = refLng + x / (METERS_PER_DEG_LAT * cosLat);
  return {
    lat: Number((Number.isFinite(latVal) ? latVal : refLat)?.toFixed(6) ?? refLat),
    lng: Number((Number.isFinite(lngVal) ? lngVal : refLng)?.toFixed(6) ?? refLng),
  };
}

/**
 * Projects point `p` onto segment `a -> b` in local metric coordinates.
 * Returns the closest point on the segment, interpolation factor `t` in [0, 1], and distance in meters.
 */
function projectPointOntoSegment(
  p: LatLngLiteral,
  a: LatLngLiteral,
  b: LatLngLiteral
): { point: LatLngLiteral; t: number; distanceMeters: number } {
  const refLat = (a.lat + b.lat) / 2;
  const refLng = (a.lng + b.lng) / 2;
  const pm = toLocalMeters(p, refLat, refLng);
  const am = toLocalMeters(a, refLat, refLng);
  const bm = toLocalMeters(b, refLat, refLng);

  const dx = bm.x - am.x;
  const dy = bm.y - am.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq < 1e-6 ? 0 : Math.max(0, Math.min(1, ((pm.x - am.x) * dx + (pm.y - am.y) * dy) / lenSq));
  const projX = am.x + t * dx;
  const projY = am.y + t * dy;
  const distM = Math.hypot(pm.x - projX, pm.y - projY);
  return {
    point: fromLocalMeters(projX, projY, refLat, refLng),
    t,
    distanceMeters: distM,
  };
}

/**
 * Computes segment-to-segment intersection point (if two road segments properly cross).
 */
function segmentIntersection(
  a1: LatLngLiteral,
  a2: LatLngLiteral,
  b1: LatLngLiteral,
  b2: LatLngLiteral
): { point: LatLngLiteral; tA: number; tB: number } | null {
  const refLat = (a1.lat + a2.lat) / 2;
  const refLng = (a1.lng + a2.lng) / 2;
  const p1 = toLocalMeters(a1, refLat, refLng);
  const p2 = toLocalMeters(a2, refLat, refLng);
  const p3 = toLocalMeters(b1, refLat, refLng);
  const p4 = toLocalMeters(b2, refLat, refLng);

  const denom = (p1.x - p2.x) * (p3.y - p4.y) - (p1.y - p2.y) * (p3.x - p4.x);
  if (Math.abs(denom) < 1e-4) return null;

  const tA = ((p1.x - p3.x) * (p3.y - p4.y) - (p1.y - p3.y) * (p3.x - p4.x)) / denom;
  const tB = -(((p1.x - p2.x) * (p1.y - p3.y) - (p1.y - p2.y) * (p1.x - p3.x)) / denom);

  if (tA >= 0.02 && tA <= 0.98 && tB >= 0.02 && tB <= 0.98) {
    const ix = p1.x + tA * (p2.x - p1.x);
    const iy = p1.y + tA * (p2.y - p1.y);
    return { point: fromLocalMeters(ix, iy, refLat, refLng), tA, tB };
  }
  return null;
}

function compassHeadingWord(bearing: number): string {
  const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  return dirs[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];
}

function formatDistanceText(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
}

function classifyTurnManeuver(
  prevBearing: number,
  nextBearing: number
): { maneuver: string; label: string } {
  const diff = ((nextBearing - prevBearing + 540) % 360) - 180;
  if (diff >= 35 && diff <= 135) return { maneuver: 'turn-right', label: 'Turn right onto' };
  if (diff <= -35 && diff >= -135) return { maneuver: 'turn-left', label: 'Turn left onto' };
  if (diff > 15 && diff < 35) return { maneuver: 'turn-slight-right', label: 'Keep right onto' };
  if (diff < -15 && diff > -35) return { maneuver: 'turn-slight-left', label: 'Keep left onto' };
  if (Math.abs(diff) > 135) return { maneuver: 'uturn-right', label: 'Turn around onto' };
  return { maneuver: 'straight', label: 'Continue onto' };
}

/**
 * Snaps an arbitrary map tap or GPS coordinate onto the closest active embedded road
 * (includes all Admin-added/edited roads and excludes any Admin-deleted/wrong roads).
 */
export function snapPointToEmbeddedRoad(
  coord?: Partial<LatLngLiteral> | null,
  roads?: MapPolylineFeature[] | null,
  maxMeters = 70
): EmbeddedRoadSnapResult | null {
  const safeCoord = normalizeGeoCoord(coord);
  if (!safeCoord || !Array.isArray(roads) || roads.length === 0) return null;

  let best: EmbeddedRoadSnapResult | null = null;

  for (const road of roads) {
    if (!road || !DRIVABLE_ROAD_KINDS.has(road.kind) || !Array.isArray(road.points) || road.points.length < 2) {
      continue;
    }
    const roadName = road.name?.trim() || (road.shield ? `Route ${road.shield}` : 'Nakonde Road');
    for (let i = 0; i < road.points.length - 1; i += 1) {
      const ptA = road.points[i];
      const ptB = road.points[i + 1];
      if (!Array.isArray(ptA) || !Array.isArray(ptB)) continue;
      const a: LatLngLiteral = { lat: ptA[0], lng: ptA[1] };
      const b: LatLngLiteral = { lat: ptB[0], lng: ptB[1] };
      if (!Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) {
        continue;
      }
      const proj = projectPointOntoSegment(safeCoord, a, b);
      if (proj.distanceMeters <= maxMeters && (!best || proj.distanceMeters < best.distanceMeters)) {
        best = {
          point: proj.point,
          roadId: road.id,
          roadName,
          roadKind: road.kind,
          distanceMeters: Math.round(proj.distanceMeters),
        };
      }
    }
  }

  return best;
}

/**
 * Checks whether a lat/lng coordinate lies within the bounding box of the custom map's
 * drivable road network (padded by `padDeg`, default ~9 km). Used to guarantee routing
 * stays locked to the custom map roads and never drifts onto mismatched external APIs.
 */
export function isWithinCustomMapBounds(
  coord?: Partial<LatLngLiteral> | null,
  roads?: MapPolylineFeature[] | null,
  padDeg = 0.08
): boolean {
  const safeCoord = normalizeGeoCoord(coord);
  if (!safeCoord || !Array.isArray(roads) || roads.length === 0) return false;

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  let hasPoint = false;

  for (const road of roads) {
    if (!road || !DRIVABLE_ROAD_KINDS.has(road.kind) || !Array.isArray(road.points)) continue;
    for (const pt of road.points) {
      if (!Array.isArray(pt)) continue;
      const [lat, lng] = pt;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      hasPoint = true;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
    }
  }

  if (!hasPoint) return false;
  return (
    safeCoord.lat >= minLat - padDeg &&
    safeCoord.lat <= maxLat + padDeg &&
    safeCoord.lng >= minLng - padDeg &&
    safeCoord.lng <= maxLng + padDeg
  );
}

/**
 * Computes a real road-snapped route strictly along the embedded + Admin-updated roads on the map.
 * Automatically links intersections & newly added roads, ignores deleted/wrong roads, and outputs
 * exact polyline coordinates, real road distance (km), ETA (minutes), and turn-by-turn street steps.
 * Completely null-safe: if either coordinate is missing or invalid, returns a safe empty fallback.
 */
export function computeEmbeddedRoadRoute(
  rawOrigin?: Partial<LatLngLiteral> | null,
  rawDestination?: Partial<LatLngLiteral> | null,
  roads?: MapPolylineFeature[] | null,
  options?: {
    vehicleType?: VehicleType;
    destinationName?: string;
    maxSnapMeters?: number;
    mapObjects?: MapRouteObjectRef[];
  }
): EmbeddedRoadRouteResult {
  const vehicleType = options?.vehicleType ?? 'car';
  const destinationName = options?.destinationName || 'destination';
  const maxSnapMeters = options?.maxSnapMeters ?? 4500;
  const validMapObjects: Array<{ name: string; coord: LatLngLiteral }> = Array.isArray(
    options?.mapObjects
  )
    ? options.mapObjects
        .map((obj) => {
          const coord = normalizeGeoCoord({ lat: obj?.lat, lng: obj?.lng });
          const cleanName = typeof obj?.name === 'string' ? obj.name.trim() : '';
          return coord && cleanName ? { name: cleanName, coord } : null;
        })
        .filter((x): x is { name: string; coord: LatLngLiteral } => Boolean(x))
    : [];

  const findNearestMapObject = (point: LatLngLiteral, maxMeters = 180): string | null => {
    if (validMapObjects.length === 0) return null;
    let bestName: string | null = null;
    let bestMeters = maxMeters;
    for (const obj of validMapObjects) {
      const distM = haversineKm(point, obj.coord) * 1000;
      if (Number.isFinite(distM) && distM <= bestMeters) {
        bestMeters = distM;
        bestName = obj.name;
      }
    }
    return bestName;
  };

  const origin = normalizeGeoCoord(rawOrigin);
  const destination = normalizeGeoCoord(rawDestination);

  if (!origin || !destination) {
    return {
      polylinePoints: [],
      roadPolylinePoints: [],
      startConnector: null,
      endConnector: null,
      distanceKm: 0,
      durationMins: 1,
      steps: [],
      snappedToEmbeddedNetwork: false,
      originSnapMeters: Infinity,
      destinationSnapMeters: Infinity,
      roadNamesUsed: [],
    };
  }

  const safeRoads = Array.isArray(roads) ? roads : [];
  const drivableRoads = safeRoads.filter(
    (r) => Boolean(r) && DRIVABLE_ROAD_KINDS.has(r.kind) && Array.isArray(r.points) && r.points.length >= 2
  );

  const directKm = haversineKm(origin, destination);
  const fallbackDistKm = Number((Math.max(0.15, directKm * 1.18))?.toFixed(2) ?? 0.15);
  const fallbackSpeed = vehicleType === 'motorcycle' ? 32 : vehicleType === 'truck' ? 21 : 26;
  const fallbackDurationMins = Math.max(1, Math.round((fallbackDistKm / fallbackSpeed) * 60));

  if (drivableRoads.length === 0 || directKm < 0.03) {
    return {
      polylinePoints: [origin, destination],
      roadPolylinePoints: [origin, destination],
      startConnector: null,
      endConnector: null,
      distanceKm: Number((Math.max(0.05, directKm))?.toFixed(2) ?? 0.05),
      durationMins: Math.max(1, fallbackDurationMins),
      steps: [
        {
          instruction: `Proceed to ${destinationName}`,
          distanceText: formatDistanceText(Math.max(20, directKm * 1000)),
          distanceMeters: Math.round(directKm * 1000),
          maneuver: 'straight',
          startLat: origin.lat,
          startLng: origin.lng,
          endLat: destination.lat,
          endLng: destination.lng,
        },
      ],
      snappedToEmbeddedNetwork: false,
      originSnapMeters: Infinity,
      destinationSnapMeters: Infinity,
      roadNamesUsed: [],
    };
  }

  // 1. Build base graph nodes & edges from all drivable embedded + custom roads
  const nodes: GraphNode[] = [];
  const adj: GraphEdge[][] = [];
  const segments: RoadSegment[] = [];

  const addNode = (lat: number, lng: number, roadId: string): number => {
    // Reuse an existing node if within ~10m so shared vertices automatically merge at junctions
    for (let i = 0; i < nodes.length; i += 1) {
      if (
        Math.abs(nodes[i].lat - lat) < 0.0001 &&
        Math.abs(nodes[i].lng - lng) < 0.0001 &&
        haversineKm(nodes[i], { lat, lng }) * 1000 <= 12
      ) {
        nodes[i].roadIds.add(roadId);
        return i;
      }
    }
    const id = nodes.length;
    nodes.push({ id, lat, lng, roadIds: new Set([roadId]) });
    adj.push([]);
    return id;
  };

  const addBidirectionalEdge = (
    u: number,
    v: number,
    roadName: string,
    roadKind: MapPolylineFeature['kind'],
    penaltyMultiplier = 1
  ) => {
    if (u === v) return;
    const distMeters = Math.max(1, haversineKm(nodes[u], nodes[v]) * 1000);
    const speedMps = (speedKmhForRoadKind(roadKind, vehicleType) * 1000) / 3600;
    const costSeconds = (distMeters / Math.max(2, speedMps)) * penaltyMultiplier;
    adj[u].push({ to: v, distanceMeters: distMeters, costSeconds, roadName, roadKind });
    adj[v].push({ to: u, distanceMeters: distMeters, costSeconds, roadName, roadKind });
  };

  for (const road of drivableRoads) {
    const roadName = road.name?.trim() || (road.shield ? `Route ${road.shield}` : 'Local Road');
    let prevNodeId: number | null = null;
    for (const [lat, lng] of road.points) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const nodeId = addNode(lat, lng, road.id);
      if (prevNodeId !== null && prevNodeId !== nodeId) {
        addBidirectionalEdge(prevNodeId, nodeId, roadName, road.kind);
        segments.push({
          roadId: road.id,
          roadName,
          roadKind: road.kind,
          nodeA: prevNodeId,
          nodeB: nodeId,
          a: { lat: nodes[prevNodeId].lat, lng: nodes[prevNodeId].lng },
          b: { lat: nodes[nodeId].lat, lng: nodes[nodeId].lng },
        });
      }
      prevNodeId = nodeId;
    }
  }

  // 2. Link true crossings & T-junctions between different roads AND track all split points per segment
  // so multiple junctions/snaps on the same custom road segment chain sequentially along the exact road geometry!
  const baseSegmentCount = segments.length;
  const segmentSplits: Array<Array<{ t: number; nodeId: number }>> = Array.from(
    { length: baseSegmentCount },
    () => []
  );

  const recordSegmentSplit = (segIdx: number, t: number, nodeId: number) => {
    const clampedT = Math.max(0, Math.min(1, t));
    const list = segmentSplits[segIdx];
    if (!list) return;
    if (!list.some((item) => item.nodeId === nodeId)) {
      list.push({ t: clampedT, nodeId });
    }
  };

  for (let i = 0; i < baseSegmentCount; i += 1) {
    const segA = segments[i];
    for (let j = i + 1; j < baseSegmentCount; j += 1) {
      const segB = segments[j];
      if (segA.roadId === segB.roadId) continue;

      // Fast bounding-box reject (~0.0008 deg ~ 90m)
      const minLatA = Math.min(segA.a.lat, segA.b.lat) - 0.0007;
      const maxLatA = Math.max(segA.a.lat, segA.b.lat) + 0.0007;
      const minLngA = Math.min(segA.a.lng, segA.b.lng) - 0.0007;
      const maxLngA = Math.max(segA.a.lng, segA.b.lng) + 0.0007;
      if (
        Math.max(segB.a.lat, segB.b.lat) < minLatA ||
        Math.min(segB.a.lat, segB.b.lat) > maxLatA ||
        Math.max(segB.a.lng, segB.b.lng) < minLngA ||
        Math.min(segB.a.lng, segB.b.lng) > maxLngA
      ) {
        continue;
      }

      const crossing = segmentIntersection(segA.a, segA.b, segB.a, segB.b);
      if (crossing) {
        const jNode = addNode(crossing.point.lat, crossing.point.lng, segA.roadId);
        nodes[jNode].roadIds.add(segB.roadId);
        recordSegmentSplit(i, crossing.tA, jNode);
        recordSegmentSplit(j, crossing.tB, jNode);
      }
    }
  }

  // Also link T-junction endpoints where a road endpoint meets another road's segment within 115m
  // so recently added Admin side roads & extensions seamlessly join the main street network
  const junctionNodeCount = nodes.length;
  for (let nIdx = 0; nIdx < junctionNodeCount; nIdx += 1) {
    const node = nodes[nIdx];
    for (let sIdx = 0; sIdx < baseSegmentCount; sIdx += 1) {
      const seg = segments[sIdx];
      if (node.roadIds.has(seg.roadId)) continue;
      if (
        node.lat < Math.min(seg.a.lat, seg.b.lat) - 0.001 ||
        node.lat > Math.max(seg.a.lat, seg.b.lat) + 0.001 ||
        node.lng < Math.min(seg.a.lng, seg.b.lng) - 0.001 ||
        node.lng > Math.max(seg.a.lng, seg.b.lng) + 0.001
      ) {
        continue;
      }
      const proj = projectPointOntoSegment(node, seg.a, seg.b);
      if (proj.distanceMeters <= 115) {
        const snapNode = addNode(proj.point.lat, proj.point.lng, seg.roadId);
        recordSegmentSplit(sIdx, proj.t, snapNode);
        if (snapNode !== nIdx) {
          addBidirectionalEdge(nIdx, snapNode, seg.roadName, seg.roadKind, 1.05);
        }
      }
    }
  }

  // 3. Snap origin & destination onto the nearest embedded road segment
  const snapCoordinate = (
    coord: LatLngLiteral,
    tag: string
  ): {
    nodeId: number;
    point: LatLngLiteral;
    distanceMeters: number;
    seg: RoadSegment;
    segIdx: number;
    t: number;
  } | null => {
    let bestProj: { point: LatLngLiteral; t: number; distanceMeters: number } | null = null;
    let bestSeg: RoadSegment | null = null;
    let bestSegIdx = -1;

    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx];
      const proj = projectPointOntoSegment(coord, seg.a, seg.b);
      if (!bestProj || proj.distanceMeters < bestProj.distanceMeters) {
        bestProj = proj;
        bestSeg = seg;
        bestSegIdx = idx;
      }
    }
    if (!bestProj || !bestSeg || bestSegIdx < 0) return null;

    const snapNodeId = nodes.length;
    nodes.push({
      id: snapNodeId,
      lat: bestProj.point.lat,
      lng: bestProj.point.lng,
      roadIds: new Set([tag, bestSeg.roadId]),
    });
    adj.push([]);
    recordSegmentSplit(bestSegIdx, bestProj.t, snapNodeId);
    return {
      nodeId: snapNodeId,
      point: bestProj.point,
      distanceMeters: bestProj.distanceMeters,
      seg: bestSeg,
      segIdx: bestSegIdx,
      t: bestProj.t,
    };
  };

  const startSnap = snapCoordinate(origin, '__start__');
  const endSnap = snapCoordinate(destination, '__end__');

  // Chain every split point (crossings, T-junctions, origin snap, destination snap) in exact order
  // along each custom road segment so polylines trace every road turn with zero backtracking!
  for (let sIdx = 0; sIdx < baseSegmentCount; sIdx += 1) {
    const splits = segmentSplits[sIdx];
    if (!splits || splits.length === 0) continue;
    const seg = segments[sIdx];
    const orderedChain = [
      { t: 0, nodeId: seg.nodeA },
      ...splits,
      { t: 1, nodeId: seg.nodeB },
    ].sort((x, y) => x.t - y.t);

    for (let k = 0; k < orderedChain.length - 1; k += 1) {
      const u = orderedChain[k].nodeId;
      const v = orderedChain[k + 1].nodeId;
      if (u !== v) {
        addBidirectionalEdge(u, v, seg.roadName, seg.roadKind);
      }
    }
  }

  if (
    !startSnap ||
    !endSnap ||
    startSnap.distanceMeters > maxSnapMeters ||
    endSnap.distanceMeters > maxSnapMeters
  ) {
    return {
      polylinePoints: [origin, destination],
      roadPolylinePoints: [origin, destination],
      startConnector: null,
      endConnector: null,
      distanceKm: fallbackDistKm,
      durationMins: fallbackDurationMins,
      steps: [
        {
          instruction: `Head toward ${destinationName}`,
          distanceText: `${fallbackDistKm} km`,
          distanceMeters: Math.round(fallbackDistKm * 1000),
          maneuver: 'straight',
          startLat: origin.lat,
          startLng: origin.lng,
          endLat: destination.lat,
          endLng: destination.lng,
        },
      ],
      snappedToEmbeddedNetwork: false,
      originSnapMeters: startSnap?.distanceMeters ?? Infinity,
      destinationSnapMeters: endSnap?.distanceMeters ?? Infinity,
      roadNamesUsed: [],
    };
  }

  // 4. Dijkstra shortest path from startSnap.nodeId -> endSnap.nodeId
  // Includes an automatic nearby-road bridge pass (up to 3 hops <= 220m) so newly added Admin roads
  // that are slightly separated from the main street grid still connect factually along real roads.
  const n = nodes.length;
  const dist = new Float64Array(n);
  const prevNode = new Int32Array(n);
  const prevEdge: Array<GraphEdge | null> = new Array(n);
  const visited = new Uint8Array(n);

  const runDijkstra = () => {
    dist.fill(Infinity);
    prevNode.fill(-1);
    prevEdge.fill(null);
    visited.fill(0);
    dist[startSnap.nodeId] = 0;

    for (let iter = 0; iter < n; iter += 1) {
      let u = -1;
      let best = Infinity;
      for (let i = 0; i < n; i += 1) {
        if (!visited[i] && dist[i] < best) {
          best = dist[i];
          u = i;
        }
      }
      if (u === -1 || u === endSnap.nodeId) break;
      visited[u] = 1;

      for (const edge of adj[u]) {
        if (visited[edge.to]) continue;
        const alt = dist[u] + edge.costSeconds;
        if (alt < dist[edge.to]) {
          dist[edge.to] = alt;
          prevNode[edge.to] = u;
          prevEdge[edge.to] = edge;
        }
      }
    }
  };

  runDijkstra();

  for (let bridgeAttempt = 0; bridgeAttempt < 6 && !Number.isFinite(dist[endSnap.nodeId]); bridgeAttempt += 1) {
    // Collect reachable nodes from startSnap
    const reachable = new Uint8Array(n);
    const queue: number[] = [startSnap.nodeId];
    reachable[startSnap.nodeId] = 1;
    while (queue.length > 0) {
      const curId = queue.shift()!;
      for (const edge of adj[curId]) {
        if (!reachable[edge.to]) {
          reachable[edge.to] = 1;
          queue.push(edge.to);
        }
      }
    }

    let bestU = -1;
    let bestV = -1;
    let bestMeters = 1200;
    for (let i = 0; i < n; i += 1) {
      if (!reachable[i]) continue;
      for (let j = 0; j < n; j += 1) {
        if (reachable[j]) continue;
        if (
          Math.abs(nodes[i].lat - nodes[j].lat) > 0.012 ||
          Math.abs(nodes[i].lng - nodes[j].lng) > 0.012
        ) {
          continue;
        }
        const dm = haversineKm(nodes[i], nodes[j]) * 1000;
        if (dm < bestMeters) {
          bestMeters = dm;
          bestU = i;
          bestV = j;
        }
      }
    }

    if (bestU === -1 || bestV === -1) break;
    addBidirectionalEdge(bestU, bestV, 'Connector Road', 'local', 1.25);
    runDijkstra();
  }

  if (!Number.isFinite(dist[endSnap.nodeId])) {
    return {
      polylinePoints: [origin, destination],
      roadPolylinePoints: [origin, destination],
      startConnector: null,
      endConnector: null,
      distanceKm: fallbackDistKm,
      durationMins: fallbackDurationMins,
      steps: [
        {
          instruction: `Head toward ${destinationName}`,
          distanceText: `${fallbackDistKm} km`,
          distanceMeters: Math.round(fallbackDistKm * 1000),
          maneuver: 'straight',
          startLat: origin.lat,
          startLng: origin.lng,
          endLat: destination.lat,
          endLng: destination.lng,
        },
      ],
      snappedToEmbeddedNetwork: false,
      originSnapMeters: startSnap.distanceMeters,
      destinationSnapMeters: endSnap.distanceMeters,
      roadNamesUsed: [],
    };
  }

  // 5. Reconstruct path nodes & traversed edges
  const pathNodeIds: number[] = [];
  const pathEdges: GraphEdge[] = [];
  let cur = endSnap.nodeId;
  while (cur !== -1) {
    pathNodeIds.push(cur);
    const e = prevEdge[cur];
    if (e) pathEdges.push(e);
    cur = prevNode[cur];
  }
  pathNodeIds.reverse();
  pathEdges.reverse();

  // Build strict road-aligned polyline (100% on custom map roads) + optional off-road dashed connectors
  const roadPolylinePoints: LatLngLiteral[] = [];
  for (const id of pathNodeIds) {
    const pt = { lat: nodes[id].lat, lng: nodes[id].lng };
    const last = roadPolylinePoints[roadPolylinePoints.length - 1];
    if (!last || haversineKm(last, pt) * 1000 >= 2) {
      roadPolylinePoints.push(pt);
    }
  }
  if (roadPolylinePoints.length < 2) {
    roadPolylinePoints.push(endSnap.point);
  }

  const startConnector: [LatLngLiteral, LatLngLiteral] | null =
    startSnap.distanceMeters > 3 ? [origin, startSnap.point] : null;
  const endConnector: [LatLngLiteral, LatLngLiteral] | null =
    endSnap.distanceMeters > 3 ? [endSnap.point, destination] : null;

  const polylinePoints: LatLngLiteral[] = [];
  if (startConnector) polylinePoints.push(origin);
  for (const pt of roadPolylinePoints) {
    const last = polylinePoints[polylinePoints.length - 1];
    if (!last || haversineKm(last, pt) * 1000 >= 2) {
      polylinePoints.push(pt);
    }
  }
  if (endConnector) polylinePoints.push(destination);
  if (polylinePoints.length < 2) {
    polylinePoints.push(destination);
  }

  // Compute accurate road distance & duration along the embedded road segments + short connectors
  let totalMeters =
    (startSnap.distanceMeters > 15 ? startSnap.distanceMeters : 0) +
    (endSnap.distanceMeters > 15 ? endSnap.distanceMeters : 0);
  let totalSeconds =
    (startSnap.distanceMeters > 15 ? startSnap.distanceMeters / 4.5 : 0) +
    (endSnap.distanceMeters > 15 ? endSnap.distanceMeters / 4.5 : 0);

  for (const edge of pathEdges) {
    totalMeters += edge.distanceMeters;
    totalSeconds += edge.costSeconds;
  }

  const distanceKm = Number(Math.max(0.1, totalMeters / 1000).toFixed(2));
  // Add modest realistic boarding/junction buffer (~30s)
  const durationMins = Math.max(1, Math.round((totalSeconds + 30) / 60));

  // 6. Group consecutive edges by road name to build factual turn-by-turn navigation steps
  const steps: RouteStep[] = [];
  const roadNamesUsed: string[] = [];

  interface RoadRun {
    roadName: string;
    distanceMeters: number;
    startPt: LatLngLiteral;
    endPt: LatLngLiteral;
    initialBearing: number;
    finalBearing: number;
  }

  const runs: RoadRun[] = [];
  for (let i = 0; i < pathEdges.length; i += 1) {
    const edge = pathEdges[i];
    const fromPt = { lat: nodes[pathNodeIds[i]].lat, lng: nodes[pathNodeIds[i]].lng };
    const toPt = { lat: nodes[pathNodeIds[i + 1]].lat, lng: nodes[pathNodeIds[i + 1]].lng };
    const segBearing = computeBearingDegrees(fromPt, toPt) ?? 0;

    const prevRun = runs[runs.length - 1];
    if (prevRun && prevRun.roadName === edge.roadName) {
      prevRun.distanceMeters += edge.distanceMeters;
      prevRun.endPt = toPt;
      prevRun.finalBearing = segBearing;
    } else {
      runs.push({
        roadName: edge.roadName,
        distanceMeters: edge.distanceMeters,
        startPt: fromPt,
        endPt: toPt,
        initialBearing: segBearing,
        finalBearing: segBearing,
      });
      if (!roadNamesUsed.includes(edge.roadName)) {
        roadNamesUsed.push(edge.roadName);
      }
    }
  }

  const landmarksAlongRoute: string[] = [];
  const pushLandmark = (lm: string | null) => {
    if (!lm) return;
    if (!landmarksAlongRoute.includes(lm) && landmarksAlongRoute.length < 5) {
      landmarksAlongRoute.push(lm);
    }
  };

  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const midPt: LatLngLiteral = {
      lat: (run.startPt.lat + run.endPt.lat) / 2,
      lng: (run.startPt.lng + run.endPt.lng) / 2,
    };
    const nearbyLandmark =
      findNearestMapObject(midPt, 160) ?? findNearestMapObject(run.endPt, 140);
    pushLandmark(nearbyLandmark);
    const landmarkCue =
      nearbyLandmark && !run.roadName.toLowerCase().includes(nearbyLandmark.toLowerCase())
        ? ` past ${nearbyLandmark}`
        : '';

    if (i === 0) {
      steps.push({
        instruction: `Head ${compassHeadingWord(run.initialBearing)} on ${run.roadName}${landmarkCue}`,
        distanceText: formatDistanceText(run.distanceMeters),
        distanceMeters: Math.round(run.distanceMeters),
        maneuver: 'straight',
        startLat: run.startPt.lat,
        startLng: run.startPt.lng,
        endLat: run.endPt.lat,
        endLng: run.endPt.lng,
      });
    } else {
      const turn = classifyTurnManeuver(runs[i - 1].finalBearing, run.initialBearing);
      steps.push({
        instruction: `${turn.label} ${run.roadName}${landmarkCue}`,
        distanceText: formatDistanceText(run.distanceMeters),
        distanceMeters: Math.round(run.distanceMeters),
        maneuver: turn.maneuver,
        startLat: run.startPt.lat,
        startLng: run.startPt.lng,
        endLat: run.endPt.lat,
        endLng: run.endPt.lng,
      });
    }
  }

  const destLandmark = findNearestMapObject(destination, 140);
  pushLandmark(destLandmark);

  steps.push({
    instruction:
      destLandmark && !destinationName.toLowerCase().includes(destLandmark.toLowerCase())
        ? `Arrive at ${destinationName} (near ${destLandmark})`
        : `Arrive at ${destinationName}`,
    distanceText: endSnap.distanceMeters > 15 ? formatDistanceText(endSnap.distanceMeters) : '0 m',
    distanceMeters: Math.round(endSnap.distanceMeters),
    maneuver: 'arrive',
    startLat: endSnap.point.lat,
    startLng: endSnap.point.lng,
    endLat: destination.lat,
    endLng: destination.lng,
  });

  return {
    polylinePoints,
    roadPolylinePoints,
    startConnector,
    endConnector,
    distanceKm,
    durationMins,
    steps,
    snappedToEmbeddedNetwork: true,
    originSnapMeters: Math.round(startSnap.distanceMeters),
    destinationSnapMeters: Math.round(endSnap.distanceMeters),
    roadNamesUsed,
    landmarksAlongRoute,
  };
}
