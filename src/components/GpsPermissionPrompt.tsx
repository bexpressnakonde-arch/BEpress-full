import React from 'react';
import { Crosshair, MapPin, ShieldAlert, X } from 'lucide-react';
import type { PhoneLocationPermissionState } from '../utils/phoneLocation';

interface GpsPermissionPromptProps {
  role: 'customer' | 'driver' | 'admin';
  permissionState: PhoneLocationPermissionState;
  gpsStatus: 'scanning' | 'active' | 'off' | 'outside_nakonde';
  failureReason?: string | null;
  onEnableContinuousGps: () => void;
  onManualOption?: () => void;
  onDismiss?: () => void;
}

export const GpsPermissionPrompt: React.FC<GpsPermissionPromptProps> = ({
  role,
  permissionState,
  gpsStatus,
  failureReason,
  onEnableContinuousGps,
  onManualOption,
  onDismiss,
}) => {
  const isDenied = permissionState === 'denied';
  const isUnsupported = permissionState === 'unsupported';
  const isScanning = gpsStatus === 'scanning';

  const roleHeading =
    role === 'driver'
      ? isDenied
        ? 'Location Permission Blocked — Enable Continuous Driver GPS'
        : 'Allow Continuous GPS Updates for Live Fleet Tracking'
      : role === 'admin'
        ? isDenied
          ? 'Location Permission Blocked — Enable Admin Live GPS'
          : 'Enable Continuous Live GPS Updates'
        : isDenied
          ? 'Location Permission Blocked — Turn On GPS for Live Pickup'
          : 'Allow Continuous GPS Updates for Live Tracking';

  const roleDescription =
    role === 'driver'
      ? isDenied
        ? 'Turn ON Location permission for this site in your browser or phone settings, then tap Retry GPS so your live latitude, longitude, and movement stream continuously to passengers and dispatch.'
        : 'Grant GPS permission to continuously stream your live coordinates and timestamps whenever your vehicle moves, keeping your position synced in real time.'
      : role === 'admin'
        ? isDenied
          ? 'Location access is currently blocked. Enable Location in your browser settings and tap Retry GPS to continuously sync your live position.'
          : 'Grant GPS permission to keep your map synced continuously as your device moves.'
        : isDenied
          ? 'Location access is currently blocked in your browser. Enable Location permission in settings and tap Retry GPS, or enter your pickup manually.'
          : 'Grant GPS permission to continuously track your live coordinates and timestamps as you move so your driver can pinpoint your exact pickup.';

  return (
    <div
      className={`rounded-2xl p-4 flex flex-col gap-3 shadow-sm border ${
        isDenied || isUnsupported
          ? 'bg-amber-50 border-amber-300 text-amber-950'
          : 'bg-blue-900 border-blue-800 text-white'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
              isDenied || isUnsupported ? 'bg-amber-200/80 text-amber-900' : 'bg-blue-800 text-emerald-300'
            }`}
          >
            {isDenied || isUnsupported ? (
              <ShieldAlert className="w-5 h-5" />
            ) : (
              <MapPin className="w-5 h-5" />
            )}
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-extrabold leading-snug">{roleHeading}</h3>
            <p
              className={`text-xs mt-0.5 leading-relaxed ${
                isDenied || isUnsupported ? 'text-amber-900/90' : 'text-blue-100'
              }`}
            >
              {failureReason && gpsStatus === 'off' ? failureReason : roleDescription}
            </p>
          </div>
        </div>

        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss GPS prompt"
            className={`p-1 rounded-lg transition-colors shrink-0 ${
              isDenied || isUnsupported
                ? 'text-amber-700 hover:bg-amber-200/60'
                : 'text-blue-200 hover:text-white hover:bg-blue-800'
            }`}
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <div
        className={`grid gap-2 ${
          onManualOption ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
        }`}
      >
        <button
          type="button"
          onClick={onEnableContinuousGps}
          disabled={isUnsupported || isScanning}
          className={`w-full min-h-[44px] font-extrabold text-xs sm:text-sm rounded-xl transition-colors flex items-center justify-center gap-2 px-3 disabled:opacity-60 ${
            isDenied || isUnsupported
              ? 'bg-blue-700 hover:bg-blue-800 text-white'
              : 'bg-white hover:bg-emerald-50 text-emerald-950'
          }`}
        >
          <Crosshair className={`w-4 h-4 shrink-0 ${isScanning ? 'animate-spin' : ''}`} />
          <span>
            {isScanning
              ? 'Requesting Continuous GPS...'
              : isDenied
                ? 'Retry Continuous GPS Permission'
                : 'Allow Continuous GPS Updates'}
          </span>
        </button>

        {onManualOption && (
          <button
            type="button"
            onClick={onManualOption}
            className={`w-full min-h-[44px] font-bold text-xs sm:text-sm rounded-xl transition-colors px-3 border ${
              isDenied || isUnsupported
                ? 'bg-white hover:bg-amber-100 border-amber-300 text-amber-950'
                : 'bg-blue-800 hover:bg-blue-700 border-blue-600 text-white'
            }`}
          >
            Enter Pickup Manually
          </button>
        )}
      </div>
    </div>
  );
};
