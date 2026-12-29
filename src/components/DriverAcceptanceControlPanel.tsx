import {
  CheckCircle2,
  Clock,
  Compass,
  Flag,
  MapPin,
  Navigation,
  Phone,
  Play,
  UserCheck,
  Volume2,
  XCircle,
} from 'lucide-react';
import { DEFAULT_DRIVER_PHOTO } from '../data/nakondePlaces';
import type { LatLngLiteral, RideRecord, RouteMetrics, VehicleType } from '../types';
import {
  computeSafeDriveMetrics,
  safeFormatCoords,
  safeFormatNumber,
} from '../utils/rideSessionManager';
import { NavigationDirectionsCard } from './NavigationDirectionsCard';

interface DriverAcceptanceControlPanelProps {
  ride: RideRecord;
  driverCoords: LatLngLiteral | null;
  customerCoords: LatLngLiteral | null;
  dropoffCoords: LatLngLiteral | null;
  routeMetrics: RouteMetrics | null;
  vehicleType?: VehicleType;
  navAutoStartSignal: number;
  actionBusy: boolean;
  onNavigate: () => void;
  onPickUp: () => void;
  onStartTrip: () => void;
  onCompleteTrip: () => void;
  onCancelRide: () => void;
  onNavigationStateChange?: (active: boolean) => void;
}

export function DriverAcceptanceControlPanel({
  ride,
  driverCoords,
  customerCoords,
  dropoffCoords,
  routeMetrics,
  vehicleType,
  navAutoStartSignal,
  actionBusy,
  onNavigate,
  onPickUp,
  onStartTrip,
  onCompleteTrip,
  onCancelRide,
  onNavigationStateChange,
}: DriverAcceptanceControlPanelProps) {
  const isTripStarted = ride?.status === 'in_progress';
  const isArrivingAtPickup = ride?.status === 'arriving';

  const activeTargetCoords = isTripStarted ? dropoffCoords : customerCoords;
  const activeTargetName = isTripStarted
    ? ride?.dropoffName || 'Destination'
    : ride?.pickupName || 'Customer Pickup';

  const liveMetrics = computeSafeDriveMetrics(
    driverCoords,
    activeTargetCoords,
    routeMetrics,
    vehicleType
  );

  const syncedEtaMins =
    !isTripStarted &&
    typeof ride?.pickupEtaMins === 'number' &&
    Number.isFinite(ride.pickupEtaMins) &&
    ride.pickupEtaMins > 0
      ? Math.max(1, Math.round(ride.pickupEtaMins))
      : liveMetrics.etaMins;

  const displayEtaMins = isTripStarted ? liveMetrics.etaMins : liveMetrics.etaMins || syncedEtaMins;
  const displayEtaText = displayEtaMins === 1 ? '1 min' : `${displayEtaMins} mins`;
  const customerVoiceEtaText =
    syncedEtaMins === 1 ? '1 minute' : `${syncedEtaMins} minutes`;

  const themeBorder = isTripStarted ? 'border-emerald-500' : 'border-blue-600';
  const themeHeaderBg = isTripStarted
    ? 'bg-emerald-700 text-white'
    : 'bg-blue-700 text-white';
  const themeSubBg = isTripStarted
    ? 'bg-emerald-50/70 border-emerald-200'
    : 'bg-blue-50/70 border-blue-200';

  const safePrice =
    typeof ride?.priceZmw === 'number' && Number.isFinite(ride.priceZmw)
      ? Math.round(ride.priceZmw)
      : 0;

  return (
    <div
      className={`rounded-2xl border-2 ${themeBorder} bg-white shadow-md overflow-hidden transition-colors`}
    >
      {/* Top Phase Header — Blue for Pickup, Green for Active Trip */}
      <div className={`${themeHeaderBg} px-4 py-3 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
            {isTripStarted ? (
              <Navigation className="w-4 h-4 text-amber-300" />
            ) : (
              <UserCheck className="w-4 h-4 text-amber-300" />
            )}
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-white/85">
              Driver Acceptance Control Panel ·{' '}
              {isTripStarted
                ? 'Green Destination Route'
                : isArrivingAtPickup
                  ? 'Blue Pickup En Route'
                  : 'Ride Accepted'}
            </div>
            <div className="text-sm font-extrabold truncate">
              {isTripStarted
                ? `Heading to ${ride?.dropoffName || 'Destination'}`
                : `Pick Up ${ride?.customerName || 'Passenger'}`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="px-2.5 py-1 rounded-lg bg-white/15 font-mono text-xs font-extrabold">
            K{safePrice}
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-mono text-xs font-extrabold inline-flex items-center gap-1">
            <Clock className="w-3.5 h-3.5" />
            {displayEtaText}
          </span>
        </div>
      </div>

      <div className="p-3.5 sm:p-4 space-y-3.5">
        {/* Passenger Card & Direct Call */}
        <div
          className={`rounded-xl border ${themeSubBg} p-3 flex flex-wrap items-center justify-between gap-3`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src={ride?.customerPhoto || DEFAULT_DRIVER_PHOTO}
              alt={ride?.customerName || 'Passenger'}
              referrerPolicy="no-referrer"
              className={`w-11 h-11 rounded-xl object-cover border-2 shrink-0 ${
                isTripStarted ? 'border-emerald-600' : 'border-blue-600'
              }`}
            />
            <div className="min-w-0">
              <div className="text-sm font-extrabold text-blue-950 truncate">
                {ride?.customerName || 'Nakonde Passenger'}
              </div>
              <div className="text-xs text-slate-600 truncate">
                <span className="font-bold text-blue-700">Pickup:</span>{' '}
                {ride?.pickupName || 'Customer Location'}
              </div>
              <div className="text-xs text-slate-600 truncate">
                <span className="font-bold text-emerald-700">Dropoff:</span>{' '}
                {ride?.dropoffName || 'Destination'}
              </div>
            </div>
          </div>

          {ride?.customerPhone ? (
            <a
              href={`tel:${ride.customerPhone.replace(/\s+/g, '')}`}
              className="min-h-[38px] px-3 py-1.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-extrabold inline-flex items-center gap-1.5 shrink-0 transition-colors"
            >
              <Phone className="w-3.5 h-3.5" />
              <span>Call {ride.customerPhone}</span>
            </a>
          ) : null}
        </div>

        {/* Customer Voiceover Sync Confirmation */}
        {!isTripStarted && (
          <div className="rounded-xl bg-blue-50 border border-blue-200 px-3 py-2 flex items-center gap-2 text-xs text-blue-950">
            <Volume2 className="w-4 h-4 text-blue-700 shrink-0" />
            <span className="font-semibold">
              Customer voiceover sent:{' '}
              <span className="font-extrabold">
                &ldquo;Driver accepted your request, arriving in {customerVoiceEtaText}.&rdquo;
              </span>
            </span>
          </div>
        )}

        {/* Real-Time Telemetry: Live Driver & Customer Coordinates + Calculated Drive Time & Distance */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1">
              <Compass className="w-3 h-3 text-blue-600" />
              Live Driver Coords
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {safeFormatCoords(driverCoords, 5)}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1">
              <MapPin
                className={`w-3 h-3 ${isTripStarted ? 'text-emerald-600' : 'text-blue-600'}`}
              />
              {isTripStarted ? 'Destination Coords' : 'Customer Coords'}
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {safeFormatCoords(activeTargetCoords, 5)}
            </div>
          </div>

          <div
            className={`rounded-xl border p-2.5 ${
              isTripStarted
                ? 'border-emerald-300 bg-emerald-50/80'
                : 'border-blue-300 bg-blue-50/80'
            }`}
          >
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-600 flex items-center gap-1">
              <Clock className="w-3 h-3 text-emerald-700" />
              Live Drive Time &amp; Dist
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {displayEtaText} · {safeFormatNumber(liveMetrics.distanceKm, 1, '0.1')} km
            </div>
          </div>
        </div>

        {/* Direct Actionable Controls: Navigate, Pick Up Customer (Blue), Start Destination Navigation (Green), Complete, Cancel */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <button
            type="button"
            disabled={actionBusy}
            onClick={onNavigate}
            className={`min-h-[44px] px-3 py-2 rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition-colors disabled:opacity-60 ${
              isTripStarted
                ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                : 'bg-blue-700 hover:bg-blue-800 text-white'
            }`}
          >
            <Navigation className="w-4 h-4 shrink-0" />
            <span>Navigate</span>
          </button>

          {!isTripStarted ? (
            <>
              <button
                type="button"
                disabled={actionBusy}
                onClick={onPickUp}
                className={`min-h-[44px] px-3 py-2 rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 border-2 transition-colors disabled:opacity-60 ${
                  isArrivingAtPickup
                    ? 'bg-blue-600 hover:bg-blue-700 border-blue-700 text-white shadow-xs'
                    : 'bg-blue-50 hover:bg-blue-100 border-blue-600 text-blue-950'
                }`}
              >
                <UserCheck className="w-4 h-4 shrink-0" />
                <span>{isArrivingAtPickup ? 'Pick Up Customer · Active' : 'Pick Up Customer'}</span>
              </button>

              <button
                type="button"
                disabled={actionBusy}
                onClick={onStartTrip}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition-colors disabled:opacity-60"
              >
                <Play className="w-4 h-4 shrink-0 fill-white" />
                <span>Start Destination Navigation</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={actionBusy}
              onClick={onCompleteTrip}
              className="sm:col-span-2 min-h-[44px] px-3 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition-colors disabled:opacity-60"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{actionBusy ? 'Completing...' : 'Arrived · Complete Trip'}</span>
            </button>
          )}

          <button
            type="button"
            disabled={actionBusy}
            onClick={onCancelRide}
            className="min-h-[44px] px-3 py-2 rounded-xl bg-red-50 hover:bg-red-600 text-red-700 hover:text-white border border-red-200 font-extrabold text-xs flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
          >
            <XCircle className="w-4 h-4 shrink-0" />
            <span>{actionBusy ? 'Cancelling...' : 'Cancel Ride'}</span>
          </button>
        </div>

        {/* Integrated Legacy Turn-by-Turn Navigation System */}
        <NavigationDirectionsCard
          isTripStarted={isTripStarted}
          title={
            isTripStarted
              ? 'Active Trip Navigation (Green)'
              : 'Customer Pickup Navigation (Blue)'
          }
          subtitle={`${safeFormatNumber(liveMetrics.distanceKm, 1, '0.1')} km · ~${displayEtaText}`}
          originLabel="Driver Live GPS"
          destinationName={activeTargetName}
          destinationCoords={activeTargetCoords}
          userLocation={driverCoords}
          steps={routeMetrics?.steps ?? []}
          routeSource={liveMetrics.source}
          autoStartSignal={navAutoStartSignal}
          autoStartActive={true}
          suppressAutoStartSpeech={true}
          disableAutoArrivalEnd={!isTripStarted}
          allowAutoVoice={true}
          onConfirmArrival={isTripStarted ? onCompleteTrip : undefined}
          onCancelRide={onCancelRide}
          actionBusy={actionBusy}
          onNavigationStateChange={onNavigationStateChange}
        />

        {isTripStarted && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-[11px] font-semibold text-emerald-900 flex items-center gap-1.5">
            <Flag className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            <span>
              Trip is live in Green navigation mode. Tap <strong>Complete Trip</strong> when you drop off{' '}
              {ride?.customerName || 'the passenger'}.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
