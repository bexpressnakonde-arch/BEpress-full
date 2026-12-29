import { useState } from 'react';
import {
  BellRing,
  CheckCircle2,
  Clock,
  Compass,
  Flag,
  Lock,
  MapPin,
  Navigation,
  Phone,
  Play,
  UserCheck,
  Volume2,
  XCircle,
} from 'lucide-react';
import { DEFAULT_DRIVER_PHOTO, haversineKm } from '../data/nakondePlaces';
import type { LatLngLiteral, RideRecord, RouteMetrics, VehicleType } from '../types';
import { PICKUP_ZONE_RADIUS_METERS } from '../utils/passengerAlertChannel';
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
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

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

  const pickupDistanceMeters =
    !isTripStarted && driverCoords && customerCoords
      ? Math.round(haversineKm(driverCoords, customerCoords) * 1000)
      : null;
  const insidePickupZone =
    !isTripStarted &&
    (isArrivingAtPickup ||
      (pickupDistanceMeters !== null && pickupDistanceMeters <= PICKUP_ZONE_RADIUS_METERS));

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

  const themeBorder = isTripStarted
    ? 'border-emerald-500'
    : insidePickupZone
      ? 'border-amber-500'
      : 'border-blue-600';
  const themeHeaderBg = isTripStarted
    ? 'bg-emerald-700 text-white'
    : insidePickupZone
      ? 'bg-amber-600 text-white'
      : 'bg-blue-700 text-white';
  const themeSubBg = isTripStarted
    ? 'bg-emerald-50/70 border-emerald-200'
    : insidePickupZone
      ? 'bg-amber-50/70 border-amber-200'
      : 'bg-blue-50/70 border-blue-200';

  const safePrice =
    typeof ride?.priceZmw === 'number' && Number.isFinite(ride.priceZmw)
      ? Math.round(ride.priceZmw)
      : 0;

  return (
    <div
      className={`rounded-2xl border-2 ${themeBorder} bg-white shadow-md overflow-hidden transition-colors`}
    >
      {/* Top Persistent HUD Header — Blue for Pickup (Locked until Pickup Confirmed), Green for Drop-off */}
      <div className={`${themeHeaderBg} px-4 py-3 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
            {isTripStarted ? (
              <Navigation className="w-4 h-4 text-amber-300" />
            ) : insidePickupZone ? (
              <BellRing className="w-4 h-4 text-amber-200" />
            ) : (
              <UserCheck className="w-4 h-4 text-amber-300" />
            )}
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-white/90 flex items-center gap-1.5">
              <Lock className="w-3 h-3 shrink-0" />
              <span>
                {isTripStarted
                  ? 'Active Drop-off Navigation HUD · Green Route'
                  : insidePickupZone
                    ? 'Pickup HUD Locked · Inside Pickup Zone'
                    : 'Persistent Pickup Navigation HUD · Blue Route'}
              </span>
            </div>
            <div className="text-sm font-extrabold truncate">
              {isTripStarted
                ? `Drop-off: ${ride?.dropoffName || 'Destination'}`
                : `Pick Up ${ride?.customerName || 'Passenger'} at ${ride?.pickupName || 'Pickup'}`}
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
                <span className="font-bold text-emerald-700">Drop-off:</span>{' '}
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

        {/* Pickup Zone & Passenger Voiceover Sync Status */}
        {!isTripStarted && (
          <div
            className={`rounded-xl border px-3 py-2 flex items-center gap-2 text-xs ${
              insidePickupZone
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-blue-50 border-blue-200 text-blue-950'
            }`}
          >
            {insidePickupZone ? (
              <BellRing className="w-4 h-4 text-amber-700 shrink-0" />
            ) : (
              <Volume2 className="w-4 h-4 text-blue-700 shrink-0" />
            )}
            <span className="font-semibold">
              {insidePickupZone ? (
                <>
                  <strong>Inside Pickup Zone</strong> — High-priority arrival alert &amp; ring sent to{' '}
                  {ride?.customerName || 'passenger'}. Confirm pickup below to switch immediately to drop-off navigation.
                </>
              ) : (
                <>
                  Passenger notified:{' '}
                  <span className="font-extrabold">
                    &ldquo;Driver accepted your request, arriving in {customerVoiceEtaText}.&rdquo;
                  </span>{' '}
                  Pickup HUD remains locked until pickup is confirmed.
                </>
              )}
            </span>
          </div>
        )}

        {/* Real-Time Telemetry: Live Driver & Target Coordinates + Calculated Drive Time & Distance */}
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
              {isTripStarted ? 'Drop-off Coords' : 'Pickup Coords'}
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
              {displayEtaText} ·{' '}
              {pickupDistanceMeters !== null && pickupDistanceMeters < 1000 && !isTripStarted
                ? `${pickupDistanceMeters} m`
                : `${safeFormatNumber(liveMetrics.distanceKm, 1, '0.1')} km`}
            </div>
          </div>
        </div>

        {/* Direct Actionable Controls: Confirm Pickup -> Immediate Drop-off Hand-off, Focus Map, Ring Nearby, Complete, Explicit Cancel */}
        <div className="space-y-2">
          {!isTripStarted ? (
            <button
              type="button"
              disabled={actionBusy}
              onClick={onStartTrip}
              className="w-full min-h-[50px] px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-60"
            >
              <Play className="w-4 h-4 shrink-0 fill-white" />
              <span>
                {actionBusy
                  ? 'Switching to Drop-off...'
                  : `Confirm Pickup · Navigate to ${ride?.dropoffName || 'Drop-off'}`}
              </span>
            </button>
          ) : (
            <button
              type="button"
              disabled={actionBusy}
              onClick={onCompleteTrip}
              className="w-full min-h-[50px] px-4 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 active:bg-amber-500 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-60"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{actionBusy ? 'Completing...' : 'Arrived at Destination · Complete Trip'}</span>
            </button>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <button
              type="button"
              disabled={actionBusy}
              onClick={onNavigate}
              className={`min-h-[42px] px-3 py-2 rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-xs transition-colors disabled:opacity-60 ${
                isTripStarted
                  ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                  : 'bg-blue-700 hover:bg-blue-800 text-white'
              }`}
            >
              <Navigation className="w-4 h-4 shrink-0" />
              <span>{isTripStarted ? 'Focus Drop-off Map' : 'Focus Pickup Map'}</span>
            </button>

            {!isTripStarted && (
              <button
                type="button"
                disabled={actionBusy || isArrivingAtPickup}
                onClick={onPickUp}
                className={`min-h-[42px] px-3 py-2 rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 border-2 transition-colors disabled:opacity-75 ${
                  isArrivingAtPickup
                    ? 'bg-amber-500 border-amber-600 text-slate-950'
                    : 'bg-blue-50 hover:bg-blue-100 border-blue-600 text-blue-950'
                }`}
              >
                <BellRing className="w-4 h-4 shrink-0" />
                <span>{isArrivingAtPickup ? 'Nearby Alert Sent' : 'Alert Passenger Nearby'}</span>
              </button>
            )}

            {!confirmCancelOpen ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => setConfirmCancelOpen(true)}
                className={`${
                  isTripStarted ? 'sm:col-span-2' : ''
                } min-h-[42px] px-3 py-2 rounded-xl bg-red-50 hover:bg-red-600 text-red-700 hover:text-white border border-red-200 font-extrabold text-xs flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60`}
              >
                <XCircle className="w-4 h-4 shrink-0" />
                <span>Cancel Ride</span>
              </button>
            ) : (
              <div
                className={`${
                  isTripStarted ? 'sm:col-span-2' : ''
                } flex items-center gap-1.5 bg-red-50 border border-red-300 rounded-xl p-1`}
              >
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setConfirmCancelOpen(false);
                    onCancelRide();
                  }}
                  className="flex-1 min-h-[34px] px-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold text-[11px] transition-colors disabled:opacity-60"
                >
                  {actionBusy ? 'Cancelling...' : 'Confirm Cancel'}
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => setConfirmCancelOpen(false)}
                  className="min-h-[34px] px-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 font-bold text-[11px] transition-colors"
                >
                  Keep
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Persistent Non-Dismissible Turn-by-Turn Navigation System */}
        <NavigationDirectionsCard
          isTripStarted={isTripStarted}
          title={
            isTripStarted
              ? 'Drop-off Destination Navigation (Green)'
              : 'Pickup Zone Navigation (Blue)'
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
          persistentHud={true}
          suppressAutoStartSpeech={true}
          disableAutoArrivalEnd={!isTripStarted}
          allowAutoVoice={true}
          onConfirmArrival={isTripStarted ? onCompleteTrip : undefined}
          actionBusy={actionBusy}
          onNavigationStateChange={onNavigationStateChange}
        />

        {isTripStarted && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-[11px] font-semibold text-emerald-900 flex items-center gap-1.5">
            <Flag className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            <span>
              Pickup confirmed — navigating live to <strong>{ride?.dropoffName || 'destination'}</strong>.
              Active tracking persists until you complete the trip at destination or explicitly cancel.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
