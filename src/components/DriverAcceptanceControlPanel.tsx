import { useState } from 'react';
import {
  BellRing,
  CheckCircle2,
  Clock,
  Compass,
  ExternalLink,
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
import { DEFAULT_DRIVER_PHOTO } from '../data/nakondePlaces';
import type { LatLngLiteral, RideRecord, RouteMetrics, VehicleType } from '../types';
import { computeGeodeticDistanceMeters } from '../utils/geodetic';
import { PICKUP_ZONE_RADIUS_METERS } from '../utils/passengerAlertChannel';
import {
  computeSafeDriveMetrics,
  safeFormatCoords,
  safeFormatNumber,
} from '../utils/rideSessionManager';
import { isDropoffPhaseStatus } from '../utils/rideStateEngine';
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
  onConfirmPickup: () => void;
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
  onConfirmPickup,
  onStartTrip,
  onCompleteTrip,
  onCancelRide,
  onNavigationStateChange,
}: DriverAcceptanceControlPanelProps) {
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  // Strict 3-Stage Driver State Machine:
  // 1) Pickup Lock: assigned | accepted | arriving (Blue/Amber pickup HUD)
  // 2) Pickup Confirmed: picked_up (Green drop-off route shown; ready for Start Trip)
  // 3) Active Drop-off Navigation: in_progress (Green turn-by-turn navigation until End Trip)
  const isDropoffPhase = isDropoffPhaseStatus(ride?.status);
  const isPickupConfirmedAwaitingNav = ride?.status === 'picked_up';
  const isNavigatingDropoff = ride?.status === 'in_progress';
  const isArrivingAtPickup = ride?.status === 'arriving';

  const activeTargetCoords = isDropoffPhase ? dropoffCoords : customerCoords;
  const activeTargetName = isDropoffPhase
    ? ride?.dropoffName || 'Destination'
    : ride?.pickupName || 'Customer Pickup';

  // Exact drive time & distance computed from Google Routes API when available or exact WGS-84 geodetic distance
  const liveMetrics = computeSafeDriveMetrics(
    driverCoords,
    activeTargetCoords,
    routeMetrics,
    vehicleType,
    { allowZeroPickupEta: !isDropoffPhase, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
  );

  const pickupDistanceMeters =
    driverCoords && customerCoords
      ? Math.round(computeGeodeticDistanceMeters(driverCoords, customerCoords))
      : null;
  const dropoffDistanceMeters =
    driverCoords && dropoffCoords
      ? Math.round(computeGeodeticDistanceMeters(driverCoords, dropoffCoords))
      : null;
  const insidePickupZone =
    !isDropoffPhase &&
    (isArrivingAtPickup ||
      (pickupDistanceMeters !== null && pickupDistanceMeters <= PICKUP_ZONE_RADIUS_METERS));

  const syncedEtaMins =
    !isDropoffPhase &&
    typeof ride?.pickupEtaMins === 'number' &&
    Number.isFinite(ride.pickupEtaMins) &&
    ride.pickupEtaMins >= 0
      ? Math.max(0, Math.round(ride.pickupEtaMins))
      : liveMetrics.etaMins;

  const displayEtaMins = insidePickupZone
    ? 0
    : isDropoffPhase
      ? liveMetrics.etaMins
      : liveMetrics.etaMins || syncedEtaMins;
  const displayEtaText =
    displayEtaMins === 0 ? '0 mins (Arrived)' : displayEtaMins === 1 ? '1 min' : `${displayEtaMins} mins`;
  const customerVoiceMins = Math.max(1, syncedEtaMins || liveMetrics.etaMins || 1);
  const customerVoiceEtaText =
    customerVoiceMins === 1 ? '1 minute' : `${customerVoiceMins} minutes`;

  const externalDirectionsUrl =
    driverCoords && activeTargetCoords
      ? `https://www.google.com/maps/dir/?api=1&origin=${driverCoords.lat.toFixed(6)},${driverCoords.lng.toFixed(6)}&destination=${activeTargetCoords.lat.toFixed(6)},${activeTargetCoords.lng.toFixed(6)}&travelmode=driving`
      : null;

  const themeBorder = isDropoffPhase
    ? 'border-emerald-500'
    : insidePickupZone
      ? 'border-amber-500'
      : 'border-blue-600';
  const themeHeaderBg = isDropoffPhase
    ? 'bg-emerald-700 text-white'
    : insidePickupZone
      ? 'bg-amber-600 text-white'
      : 'bg-blue-700 text-white';
  const themeSubBg = isDropoffPhase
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
      {/* Top Dedicated Acceptance Control Panel Header */}
      <div className={`${themeHeaderBg} px-4 py-3 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
            {isNavigatingDropoff ? (
              <Navigation className="w-4 h-4 text-amber-300" />
            ) : isPickupConfirmedAwaitingNav ? (
              <CheckCircle2 className="w-4 h-4 text-amber-300" />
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
                {isNavigatingDropoff
                  ? 'Driver Control Panel · Active Trip Navigation'
                  : isPickupConfirmedAwaitingNav
                    ? 'Driver Control Panel · Passenger Picked Up'
                    : insidePickupZone
                      ? 'Driver Control Panel · At Pickup Zone'
                      : 'Driver Acceptance Control Panel · En Route to Customer'}
              </span>
            </div>
            <div className="text-sm font-extrabold truncate">
              {isDropoffPhase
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
                isDropoffPhase ? 'border-emerald-600' : 'border-blue-600'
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

        {/* Stage Status & Customer Voiceover Confirmation */}
        {!isDropoffPhase ? (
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
                  <strong>Inside Pickup Zone</strong> — Passenger phone rung with{' '}
                  <span className="font-extrabold">&ldquo;Your driver has arrived.&rdquo;</span> Tap{' '}
                  <strong>Pick Up</strong> or <strong>Start Trip</strong> below once boarded.
                </>
              ) : (
                <>
                  Customer voiceover sent:{' '}
                  <span className="font-extrabold">
                    &ldquo;Driver accepted your request, arriving in {customerVoiceEtaText}.&rdquo;
                  </span>
                </>
              )}
            </span>
          </div>
        ) : isPickupConfirmedAwaitingNav ? (
          <div className="rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 flex items-center gap-2 text-xs text-emerald-950">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span className="font-semibold">
              <strong>Passenger Picked Up.</strong> Route to{' '}
              <strong>{ride?.dropoffName || 'destination'}</strong> is live. Tap{' '}
              <strong>Start Trip</strong> below to begin turn-by-turn drop-off navigation.
            </span>
          </div>
        ) : null}

        {/* Real-Time Driver & Customer Coordinates + Exact Calculated Drive Time */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1">
              <Compass className="w-3 h-3 text-blue-600" />
              Real-Time Driver Coords
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {safeFormatCoords(driverCoords, 5)}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5">
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1">
              <MapPin className="w-3 h-3 text-blue-600" />
              Real-Time Customer Coords
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {safeFormatCoords(customerCoords, 5)}
            </div>
            {isDropoffPhase && dropoffCoords && (
              <div className="text-[10px] font-mono text-emerald-700 font-bold mt-1 truncate">
                Dest: {safeFormatCoords(dropoffCoords, 5)}
              </div>
            )}
          </div>

          <div
            className={`rounded-xl border p-2.5 ${
              isDropoffPhase
                ? 'border-emerald-300 bg-emerald-50/80'
                : 'border-blue-300 bg-blue-50/80'
            }`}
          >
            <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-600 flex items-center justify-between gap-1">
              <span className="inline-flex items-center gap-1">
                <Clock className="w-3 h-3 text-emerald-700" />
                Exact Drive Time
              </span>
              <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-white/80 text-slate-700">
                {liveMetrics.source === 'google_routes' ? 'Road ETA' : 'Geodetic'}
              </span>
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-950 mt-1 tabular-nums">
              {displayEtaText} ·{' '}
              {!isDropoffPhase && pickupDistanceMeters !== null && pickupDistanceMeters < 1000
                ? `${pickupDistanceMeters} m`
                : isDropoffPhase && dropoffDistanceMeters !== null && dropoffDistanceMeters < 1000
                  ? `${dropoffDistanceMeters} m`
                  : `${safeFormatNumber(liveMetrics.distanceKm, 1, '0.1')} km`}
            </div>
          </div>
        </div>

        {/* Dedicated Actionable Control Buttons: Navigate · Pick Up · Start Trip (+ Complete & Cancel) */}
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {/* 1. Navigate */}
            <button
              type="button"
              disabled={actionBusy}
              onClick={onNavigate}
              className={`min-h-[48px] px-3 py-2.5 rounded-xl font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-60 ${
                isDropoffPhase
                  ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                  : 'bg-blue-700 hover:bg-blue-800 text-white'
              }`}
            >
              <Navigation className="w-4 h-4 shrink-0" />
              <span>Navigate</span>
            </button>

            {/* 2. Pick Up */}
            <button
              type="button"
              disabled={actionBusy || isDropoffPhase}
              onClick={onConfirmPickup}
              className={`min-h-[48px] px-3 py-2.5 rounded-xl font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-70 ${
                isDropoffPhase
                  ? 'bg-emerald-100 text-emerald-900 border border-emerald-300'
                  : 'bg-amber-400 hover:bg-amber-300 active:bg-amber-500 text-slate-950'
              }`}
            >
              <UserCheck className="w-4 h-4 shrink-0" />
              <span>
                {isDropoffPhase
                  ? 'Picked Up'
                  : actionBusy
                    ? 'Updating...'
                    : 'Pick Up'}
              </span>
            </button>

            {/* 3. Start Trip (transitions cleanly to Complete Trip once in_progress) */}
            {!isNavigatingDropoff ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={onStartTrip}
                className="min-h-[48px] px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-60"
              >
                <Play className="w-4 h-4 shrink-0 fill-white" />
                <span>{actionBusy ? 'Starting...' : 'Start Trip'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={actionBusy}
                onClick={onCompleteTrip}
                className="min-h-[48px] px-3 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 active:bg-amber-500 text-slate-950 font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-60"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{actionBusy ? 'Finishing...' : 'End Trip'}</span>
              </button>
            )}
          </div>

          {/* Secondary Utility Row: Alert Nearby (pickup phase) · Open Google Maps Route · Cancel Ride */}
          <div className="flex flex-wrap items-center gap-2">
            {!isDropoffPhase && (
              <button
                type="button"
                disabled={actionBusy || isArrivingAtPickup}
                onClick={onPickUp}
                className={`min-h-[38px] px-3 py-1.5 rounded-xl font-extrabold text-xs flex items-center justify-center gap-1.5 border transition-colors disabled:opacity-75 ${
                  isArrivingAtPickup
                    ? 'bg-amber-100 border-amber-400 text-amber-950'
                    : 'bg-blue-50 hover:bg-blue-100 border-blue-300 text-blue-950'
                }`}
              >
                <BellRing className="w-3.5 h-3.5 shrink-0" />
                <span>{isArrivingAtPickup ? 'Arrival Alert Sent' : 'Alert Customer Nearby'}</span>
              </button>
            )}

            {externalDirectionsUrl && (
              <a
                href={externalDirectionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span>Google Maps Route</span>
              </a>
            )}

            {!confirmCancelOpen ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => setConfirmCancelOpen(true)}
                className="ml-auto min-h-[38px] px-3 py-1.5 rounded-xl bg-red-50 hover:bg-red-600 text-red-700 hover:text-white border border-red-200 font-extrabold text-xs flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
              >
                <XCircle className="w-3.5 h-3.5 shrink-0" />
                <span>Cancel Ride</span>
              </button>
            ) : (
              <div className="ml-auto flex items-center gap-1.5 bg-red-50 border border-red-300 rounded-xl p-1">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setConfirmCancelOpen(false);
                    onCancelRide();
                  }}
                  className="min-h-[32px] px-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold text-[11px] transition-colors disabled:opacity-60"
                >
                  {actionBusy ? 'Cancelling...' : 'Confirm Cancel'}
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => setConfirmCancelOpen(false)}
                  className="min-h-[32px] px-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 font-bold text-[11px] transition-colors"
                >
                  Keep
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Integrated Legacy Turn-by-Turn Navigation System from Repository (NavigationDirectionsCard) */}
        <NavigationDirectionsCard
          isTripStarted={isDropoffPhase}
          title={
            isNavigatingDropoff
              ? 'Drop-off Destination Navigation (Green)'
              : isPickupConfirmedAwaitingNav
                ? 'Drop-off Road Route Ready · Press Start Trip'
                : 'Pickup Turn-by-Turn Navigation (Blue)'
          }
          subtitle={`${safeFormatNumber(liveMetrics.distanceKm, 1, '0.1')} km · ~${displayEtaText}`}
          originLabel="Driver Live GPS"
          destinationName={activeTargetName}
          destinationCoords={activeTargetCoords}
          userLocation={driverCoords}
          steps={routeMetrics?.steps ?? []}
          routeSource={liveMetrics.source}
          autoStartSignal={navAutoStartSignal}
          autoStartActive={!isPickupConfirmedAwaitingNav}
          persistentHud={true}
          suppressAutoStartSpeech={true}
          disableAutoArrivalEnd={true}
          allowAutoVoice={!isPickupConfirmedAwaitingNav}
          onConfirmArrival={isNavigatingDropoff ? onCompleteTrip : undefined}
          actionBusy={actionBusy}
          onNavigationStateChange={onNavigationStateChange}
        />

        {isNavigatingDropoff && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-[11px] font-semibold text-emerald-900 flex items-center gap-1.5">
            <Flag className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            <span>
              Active drop-off navigation to <strong>{ride?.dropoffName || 'destination'}</strong>.
              Tap <strong>End Trip</strong> when you arrive at the destination.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
