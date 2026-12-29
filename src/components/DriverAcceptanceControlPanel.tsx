import type { RefObject } from 'react';
import {
  Clock,
  Crosshair,
  ExternalLink,
  MapPin,
  Navigation,
  Play,
  RefreshCw,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { DEFAULT_DRIVER_PHOTO } from '../data/nakondePlaces';
import type { LatLngLiteral, RideRecord, RouteMetrics } from '../types';
import {
  formatDriverArrivalCountdownMessage,
  getDispatchRideState,
} from '../utils/rideDispatchController';
import { NavigationDirectionsCard } from './NavigationDirectionsCard';
import { RealIcon } from './RealIcon';

interface DriverAcceptanceControlPanelProps {
  panelRef?: RefObject<HTMLDivElement | null>;
  activeTrip: RideRecord;
  driverCoords: LatLngLiteral;
  customerCoords: LatLngLiteral | null;
  customerHasLiveGps: boolean;
  dropoffCoords: LatLngLiteral | null;
  driverGpsStatus: 'scanning' | 'active' | 'outside_nakonde' | 'off';
  gpsAccuracyMeters: number | null;
  driverSpeedKmh: number;
  scanningGps: boolean;
  pickupEtaMins: number;
  pickupDistanceKm: number;
  destinationEtaMins: number;
  destinationDistanceKm: number;
  routeMetrics: RouteMetrics | null;
  pickupLandmarks: string[];
  pickupCommandBusy: boolean;
  tripActionBusy: boolean;
  navStartSignal: number;
  navEndSignal: number;
  onSyncGps: () => void;
  onNavigate: () => void;
  onPickUpCustomer: () => void;
  onStartTrip: () => void;
  onCompleteTrip: () => void;
  onCancelTrip: () => void;
  onMarkPaid: (method: 'cash' | 'momo') => void;
  onNavigationStateChange: (active: boolean) => void;
}

function formatCoordValue(val: number | undefined | null): string {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(6) : '--';
}

function buildGoogleMapsDirectionsHref(
  origin: LatLngLiteral | null,
  destination: LatLngLiteral | null
): string | null {
  if (
    !destination ||
    !Number.isFinite(destination.lat) ||
    !Number.isFinite(destination.lng)
  ) {
    return null;
  }
  const destParam = `${destination.lat.toFixed(6)},${destination.lng.toFixed(6)}`;
  if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng)) {
    const originParam = `${origin.lat.toFixed(6)},${origin.lng.toFixed(6)}`;
    return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originParam)}&destination=${encodeURIComponent(destParam)}&travelmode=driving`;
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destParam)}&travelmode=driving`;
}

export function DriverAcceptanceControlPanel({
  panelRef,
  activeTrip,
  driverCoords,
  customerCoords,
  customerHasLiveGps,
  dropoffCoords,
  driverGpsStatus,
  gpsAccuracyMeters,
  driverSpeedKmh,
  scanningGps,
  pickupEtaMins,
  pickupDistanceKm,
  destinationEtaMins,
  destinationDistanceKm,
  routeMetrics,
  pickupLandmarks,
  pickupCommandBusy,
  tripActionBusy,
  navStartSignal,
  navEndSignal,
  onSyncGps,
  onNavigate,
  onPickUpCustomer,
  onStartTrip,
  onCompleteTrip,
  onCancelTrip,
  onMarkPaid,
  onNavigationStateChange,
}: DriverAcceptanceControlPanelProps) {
  const isTripStarted = activeTrip.status === 'in_progress';
  const isCompleted = activeTrip.status === 'completed';
  const isPickupPhase = activeTrip.status === 'accepted' || activeTrip.status === 'arriving';

  const activeTargetCoords = isTripStarted ? dropoffCoords : customerCoords;
  const activeEtaMins = isTripStarted
    ? Math.max(1, Math.round(destinationEtaMins || 1))
    : Math.max(1, Math.round(pickupEtaMins || 1));
  const activeDistKm = isTripStarted ? destinationDistanceKm : pickupDistanceKm;
  const safeDistText =
    typeof activeDistKm === 'number' && Number.isFinite(activeDistKm)
      ? activeDistKm.toFixed(2)
      : '0.00';

  const googleDirectionsUrl = buildGoogleMapsDirectionsHref(driverCoords, activeTargetCoords);
  const customerNotifiedMessage = formatDriverArrivalCountdownMessage(pickupEtaMins);

  return (
    <div
      ref={panelRef}
      className={`border-2 rounded-2xl p-4 bg-white space-y-3.5 shadow-md transition-colors ${
        isTripStarted ? 'border-emerald-600' : 'border-blue-700'
      }`}
    >
      {/* Top Status Bar & Fare */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`text-xs font-extrabold px-3 py-1 rounded-lg text-white flex items-center gap-1.5 ${
              isTripStarted ? 'bg-emerald-600' : 'bg-blue-700'
            }`}
          >
            {!isCompleted && <span className="w-2 h-2 rounded-full bg-white animate-pulse" />}
            {isPickupPhase &&
              `DRIVER CONTROL PANEL · PICKUP (${activeEtaMins} ${activeEtaMins === 1 ? 'min' : 'mins'})`}
            {isTripStarted &&
              `TRIP IN PROGRESS · ${getDispatchRideState(activeTrip.status).toUpperCase()}`}
            {isCompleted && 'Trip Ended · Confirm Payment'}
          </span>
        </div>
        <div className="text-right shrink-0">
          <div className="text-lg font-extrabold font-mono tabular-nums text-blue-950">
            K{activeTrip.priceZmw}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            Trip: {activeTrip?.distanceKm ?? 0} km
            {(activeTrip?.promoDiscountZmw || 0) > 0 && (
              <span className="text-emerald-700 font-bold ml-1">({activeTrip.promoCode})</span>
            )}
          </div>
        </div>
      </div>

      {/* Exact Calculated Drive Time & Customer Voiceover Sync Banner */}
      {!isCompleted && (
        <div
          className={`rounded-2xl px-3.5 py-3 text-white flex flex-wrap items-center justify-between gap-2.5 shadow-xs ${
            isTripStarted ? 'bg-emerald-600' : 'bg-blue-700'
          }`}
        >
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 text-sm font-extrabold">
              <Clock className="w-4 h-4 shrink-0" />
              <span>
                {isTripStarted
                  ? `Exact Drive Time to Destination: ${activeEtaMins} ${activeEtaMins === 1 ? 'min' : 'mins'} (${safeDistText} km)`
                  : `Exact Drive Time to Customer: ${activeEtaMins} ${activeEtaMins === 1 ? 'min' : 'mins'} (${safeDistText} km)`}
              </span>
            </div>
            <div
              className={`text-[11px] truncate ${
                isTripStarted ? 'text-emerald-100' : 'text-blue-100'
              }`}
            >
              {isTripStarted
                ? `Active GREEN navigation to ${activeTrip?.dropoffName || 'Destination'}`
                : `Customer voiceover sent: "${customerNotifiedMessage}"`}
            </div>
          </div>
          <button
            type="button"
            onClick={onSyncGps}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold flex items-center gap-1 shrink-0 bg-white/15 hover:bg-white/25 text-white transition-colors"
          >
            <Crosshair className={`w-3.5 h-3.5 ${scanningGps ? 'animate-spin' : ''}`} />
            <span>Sync GPS</span>
          </button>
        </div>
      )}

      {/* Real-Time Driver & Customer Coordinates Telemetry Grid */}
      {!isCompleted && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {/* Live Driver Coordinates */}
          <div className="rounded-xl border border-blue-200 bg-slate-50/90 p-3 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold uppercase tracking-wide text-blue-900 flex items-center gap-1.5">
                <Crosshair className="w-3.5 h-3.5 text-blue-700" />
                Driver Live Coordinates
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                  driverGpsStatus === 'active'
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-amber-100 text-amber-800'
                }`}
              >
                {driverGpsStatus === 'active'
                  ? `GPS LIVE${gpsAccuracyMeters ? ` ±${Math.round(gpsAccuracyMeters)}m` : ''}`
                  : 'GPS SYNCING'}
              </span>
            </div>
            <div className="font-mono text-xs font-bold text-slate-900 tabular-nums">
              {formatCoordValue(driverCoords?.lat)}, {formatCoordValue(driverCoords?.lng)}
            </div>
            <div className="text-[11px] text-slate-500 flex items-center justify-between">
              <span>Speed: {Math.max(0, Math.round(driverSpeedKmh || 0))} km/h</span>
              <span>Target dist: {safeDistText} km</span>
            </div>
          </div>

          {/* Live Customer Coordinates */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold uppercase tracking-wide text-emerald-900 flex items-center gap-1.5">
                <MapPin className="w-3.5 h-3.5 text-emerald-700" />
                Customer Live Coordinates
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                  customerHasLiveGps
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-blue-100 text-blue-800'
                }`}
              >
                {customerHasLiveGps ? 'LIVE GPS STREAM' : 'BOOKED PIN'}
              </span>
            </div>
            <div className="font-mono text-xs font-bold text-slate-900 tabular-nums">
              {formatCoordValue(customerCoords?.lat ?? activeTrip?.pickupLat)},{' '}
              {formatCoordValue(customerCoords?.lng ?? activeTrip?.pickupLng)}
            </div>
            <div className="text-[11px] text-slate-600 truncate">
              Pickup: <span className="font-semibold text-slate-800">{activeTrip.pickupName}</span>
            </div>
          </div>
        </div>
      )}

      {/* Primary Actionable Control Buttons: Navigate | Pick Up Customer | Start Trip */}
      {!isCompleted && (
        <div
          className={`rounded-2xl border-2 p-3 space-y-2.5 ${
            isTripStarted
              ? 'border-emerald-200 bg-emerald-50/40'
              : 'border-blue-200 bg-blue-50/50'
          }`}
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {/* 1. NAVIGATE (Legacy Custom Map + Turn-by-Turn Voice Focus) */}
            <button
              type="button"
              disabled={pickupCommandBusy || tripActionBusy}
              onClick={onNavigate}
              className="min-h-[48px] px-3 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors shadow-sm disabled:opacity-60"
            >
              <Navigation className="w-4 h-4 shrink-0" />
              <span>Navigate</span>
            </button>

            {/* 2. PICK UP CUSTOMER (Blue Pickup Confirmation & Live ETA Sync) */}
            <button
              type="button"
              disabled={pickupCommandBusy || tripActionBusy || isTripStarted}
              onClick={onPickUpCustomer}
              className={`min-h-[48px] px-3 py-2.5 rounded-xl font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors shadow-sm disabled:opacity-50 ${
                isTripStarted
                  ? 'bg-blue-100 text-blue-800 border border-blue-200'
                  : 'bg-blue-700 hover:bg-blue-800 text-white'
              }`}
            >
              <UserCheck className="w-4 h-4 shrink-0" />
              <span>
                {pickupCommandBusy
                  ? 'Updating...'
                  : isTripStarted
                    ? 'Picked Up'
                    : 'Pick Up'}
              </span>
            </button>

            {/* 3. START TRIP (Green Destination Navigation) / END TRIP when in progress */}
            {!isTripStarted ? (
              <button
                type="button"
                disabled={tripActionBusy || pickupCommandBusy}
                onClick={onStartTrip}
                className="min-h-[48px] px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors shadow-sm disabled:opacity-60"
              >
                {tripActionBusy ? (
                  <RefreshCw className="w-4 h-4 shrink-0 animate-spin" />
                ) : (
                  <Play className="w-4 h-4 shrink-0" />
                )}
                <span>{tripActionBusy ? 'Starting...' : 'Start Trip'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={tripActionBusy}
                onClick={onCompleteTrip}
                className="min-h-[48px] px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-colors shadow-sm disabled:opacity-60"
              >
                <span>{tripActionBusy ? 'Ending...' : 'End Trip'}</span>
              </button>
            )}
          </div>

          {/* External Turn-by-Turn Google Maps Fallback Link (using real-time Origin -> Target Coords) */}
          {googleDirectionsUrl && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
              <span className="text-slate-600">
                {isTripStarted
                  ? `Destination: ${activeTrip.dropoffName}`
                  : `Pickup: ${activeTrip.pickupName}`}
              </span>
              <a
                href={googleDirectionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-bold text-blue-700 hover:text-blue-900 underline underline-offset-2"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Open Turn-by-Turn in Google Maps</span>
              </a>
            </div>
          )}

          {!isTripStarted && pickupLandmarks.length > 0 && (
            <div className="text-[11px] bg-white border border-blue-100 rounded-xl px-2.5 py-1.5 text-slate-700">
              <span className="font-bold text-blue-800">Map Landmarks on Route:</span>{' '}
              {pickupLandmarks.join(' → ')}
            </div>
          )}
        </div>
      )}

      {/* Passenger Info & Direct Call */}
      <div className="flex items-center justify-between gap-2.5 bg-blue-50/50 border border-blue-200 rounded-xl p-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src={activeTrip.customerPhoto || DEFAULT_DRIVER_PHOTO}
            alt={activeTrip.customerName}
            referrerPolicy="no-referrer"
            className={`w-12 h-12 rounded-full object-cover border-2 shrink-0 ${
              isTripStarted ? 'border-emerald-600' : 'border-blue-600'
            }`}
          />
          <div className="min-w-0">
            <div className="text-sm font-extrabold text-slate-900 truncate">
              {activeTrip.customerName}
            </div>
            <div className="text-xs font-mono text-slate-600 truncate">
              {activeTrip.customerPhone}
            </div>
          </div>
        </div>
        <a
          href={`tel:${activeTrip.customerPhone}`}
          className={`min-h-[40px] px-3 rounded-xl font-bold text-xs flex items-center gap-1.5 shrink-0 transition-colors ${
            isTripStarted
              ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
              : 'bg-blue-700 hover:bg-blue-800 text-white'
          }`}
        >
          <RealIcon name="phone" alt="Call Client" className="w-4 h-4" />
          Call Client
        </a>
      </div>

      {/* Integrated Legacy Navigation Directions & Turn-by-Turn Voice Card */}
      {!isCompleted && (
        <NavigationDirectionsCard
          isTripStarted={isTripStarted}
          title={
            isTripStarted
              ? 'En Route to Destination · Live Green Navigation'
              : 'Pick Up Customer · Live Blue Navigation'
          }
          subtitle={
            isTripStarted
              ? `${activeTrip?.dropoffName || 'Destination'} · ${safeDistText} km · ~${activeEtaMins} ${activeEtaMins === 1 ? 'min' : 'mins'}`
              : `~${activeEtaMins} ${activeEtaMins === 1 ? 'min' : 'mins'} away (${safeDistText} km) · ${activeTrip?.pickupName || 'Pickup Location'}`
          }
          destinationName={
            isTripStarted
              ? activeTrip?.dropoffName || 'Destination'
              : activeTrip?.pickupName || 'Pickup Location'
          }
          destinationCoords={activeTargetCoords}
          userLocation={driverCoords}
          steps={routeMetrics?.steps ?? []}
          routeSource={routeMetrics?.source}
          autoStartActive={true}
          suppressAutoStartSpeech={true}
          disableAutoArrivalEnd={!isTripStarted}
          allowAutoVoice={true}
          autoStartSignal={navStartSignal}
          autoEndSignal={navEndSignal}
          onArrived={() => {
            if (isTripStarted) {
              onCompleteTrip();
            }
          }}
          onConfirmArrival={onCompleteTrip}
          onCancelRide={onCancelTrip}
          actionBusy={tripActionBusy}
          onNavigationStateChange={onNavigationStateChange}
        />
      )}

      {/* Route Summary */}
      <div className="text-xs space-y-1 bg-slate-50 border border-blue-100 rounded-xl p-2.5">
        <div>
          <span className="font-bold text-blue-700">Pickup (Blue):</span> {activeTrip.pickupName}
          {!isTripStarted && !isCompleted && (
            <span className="ml-1.5 font-mono font-extrabold text-blue-900">
              (~{activeEtaMins} {activeEtaMins === 1 ? 'min' : 'mins'} away)
            </span>
          )}
        </div>
        <div>
          <span className="font-bold text-emerald-700">Destination (Green):</span>{' '}
          {activeTrip.dropoffName}
        </div>
      </div>

      {/* Permanent Cancel Trip Control */}
      {!isCompleted && (
        <button
          type="button"
          disabled={tripActionBusy}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onCancelTrip();
          }}
          className="w-full min-h-[44px] bg-red-600 hover:bg-red-700 text-white font-extrabold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
        >
          <XCircle className="w-4 h-4 shrink-0" />
          <span>{tripActionBusy ? 'Cancelling Ride...' : 'Cancel Ride Permanently'}</span>
        </button>
      )}

      {/* Post-Completion Payment Confirmation */}
      {isCompleted && !activeTrip.paidMarkedByDriver && (
        <div className="space-y-2 pt-1">
          <p className="text-xs font-bold text-blue-950">
            Collect K{activeTrip.priceZmw} directly from customer &amp; mark payment:
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onMarkPaid('cash')}
              className="min-h-[44px] bg-blue-900 hover:bg-blue-950 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5"
            >
              <RealIcon name="cash" alt="Cash" className="w-5 h-5" />
              Paid - Cash
            </button>
            <button
              type="button"
              onClick={() => onMarkPaid('momo')}
              className="min-h-[44px] bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5"
            >
              <RealIcon name="phone" alt="MoMo" className="w-5 h-5" />
              Paid - MoMo
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
