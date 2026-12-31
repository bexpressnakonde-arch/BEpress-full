import {
  speakApproachingDriver,
  speakDriverNearbyAtPickup,
  unlockVoiceNavigationAudio,
} from './voiceNavigation';
import {
  hasCustomerAnnouncedAcceptance,
  markCustomerAnnouncedAcceptance,
} from './rideSessionManager';

/**
 * Designated pickup zone radius (in meters).
 * Once the assigned driver enters this zone (or marks 'arriving'), the passenger's
 * device triggers a high-priority OS push notification + audible ring/chime even in background.
 */
export const PICKUP_ZONE_RADIUS_METERS = 250;

const DELIVERED_PROXIMITY_ALERTS_KEY = 'bexpress_passenger_proximity_alerts_v1';
const deliveredProximityAlertIds = new Set<string>();

let trackingActive = false;
let silentKeepAliveAudio: HTMLAudioElement | null = null;
let silentKeepAliveUrl: string | null = null;
let arrivalRingAudio: HTMLAudioElement | null = null;
let arrivalRingUrl: string | null = null;
let ringTimeoutId: number | null = null;
let ringBurstsRemaining = 0;
let activeProximityNotification: Notification | null = null;
let lifecycleAttached = false;

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, cb: () => void) => void;
};
let passengerWakeLock: WakeLockSentinelLike | null = null;

function getNotificationPermissionSafe(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  try {
    return Notification.permission;
  } catch {
    return 'unsupported';
  }
}

function hydrateDeliveredProximityAlerts(): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.sessionStorage?.getItem(DELIVERED_PROXIMITY_ALERTS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === 'string' && id) deliveredProximityAlertIds.add(id);
      }
    }
  } catch {
    // Non-fatal
  }
}

export function hasDeliveredPassengerProximityAlert(rideId: string): boolean {
  const safeId = String(rideId || '').trim();
  if (!safeId) return false;
  if (deliveredProximityAlertIds.has(safeId)) return true;
  hydrateDeliveredProximityAlerts();
  return deliveredProximityAlertIds.has(safeId);
}

function recordDeliveredPassengerProximityAlert(rideId: string): void {
  const safeId = String(rideId || '').trim();
  if (!safeId) return;
  deliveredProximityAlertIds.add(safeId);
  if (deliveredProximityAlertIds.size > 100) {
    const trimmed = Array.from(deliveredProximityAlertIds).slice(-80);
    deliveredProximityAlertIds.clear();
    for (const id of trimmed) deliveredProximityAlertIds.add(id);
  }
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage?.setItem(
        DELIVERED_PROXIMITY_ALERTS_KEY,
        JSON.stringify(Array.from(deliveredProximityAlertIds))
      );
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Generates an in-memory 1-second silent 8kHz mono PCM WAV Blob URL to keep the
 * mobile background audio session warm while a passenger is waiting for driver arrival.
 */
function getPassengerKeepAliveWavUrl(): string | null {
  if (silentKeepAliveUrl) return silentKeepAliveUrl;
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return null;
  try {
    const sampleRate = 8000;
    const numSamples = sampleRate;
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);
    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i += 1) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples, true);
    new Uint8Array(buffer, 44).fill(128);
    silentKeepAliveUrl = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
    return silentKeepAliveUrl;
  } catch {
    return null;
  }
}

/**
 * Generates a bright, unmistakable passenger "Driver Nearby" triple-chime ring WAV
 * completely offline in memory so HTML5 <audio> rings even in background tabs/lock screen.
 */
function getPassengerArrivalRingWavUrl(): string | null {
  if (arrivalRingUrl) return arrivalRingUrl;
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return null;
  try {
    const sampleRate = 16000;
    const durationSec = 1.9;
    const numSamples = Math.floor(sampleRate * durationSec);
    const dataBytes = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i += 1) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    // Ascending bright arrival bell triad (E5 -> G#5 -> B5 -> E6)
    const notes = [
      { start: 0.02, end: 0.34, f1: 659.25, f2: 1318.51 },
      { start: 0.38, end: 0.70, f1: 830.61, f2: 1661.22 },
      { start: 0.74, end: 1.38, f1: 987.77, f2: 1975.53 },
    ];

    for (let i = 0; i < numSamples; i += 1) {
      const t = i / sampleRate;
      let sample = 0;
      for (const n of notes) {
        if (t >= n.start && t <= n.end) {
          const localT = t - n.start;
          const dur = n.end - n.start;
          const fadeIn = Math.min(1, localT / 0.018);
          const fadeOut = Math.min(1, (dur - localT) / 0.06);
          const bellDecay = Math.exp(-localT * 2.1);
          const env = fadeIn * fadeOut * (0.55 + 0.45 * bellDecay);
          sample =
            (0.62 * Math.sin(2 * Math.PI * n.f1 * t) +
              0.38 * Math.sin(2 * Math.PI * n.f2 * t)) *
            env *
            0.88;
          break;
        }
      }
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }

    arrivalRingUrl = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
    return arrivalRingUrl;
  } catch {
    return null;
  }
}

function startPassengerKeepAliveAudio(): void {
  if (typeof window === 'undefined' || !trackingActive) return;
  const url = getPassengerKeepAliveWavUrl();
  if (!url) return;
  try {
    if (!silentKeepAliveAudio) {
      silentKeepAliveAudio = new Audio(url);
      silentKeepAliveAudio.loop = true;
      silentKeepAliveAudio.preload = 'auto';
      silentKeepAliveAudio.volume = 0.001;
      silentKeepAliveAudio.setAttribute('playsinline', 'true');
      silentKeepAliveAudio.setAttribute('webkit-playsinline', 'true');
    }
    if (silentKeepAliveAudio.paused) {
      const p = silentKeepAliveAudio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            try {
              if (typeof MediaMetadata !== 'undefined') {
                navigator.mediaSession.metadata = new MediaMetadata({
                  title: 'B-Express Ride Active',
                  artist: 'Tracking Driver Arrival',
                  album: 'Nakonde Live Dispatch',
                  artwork: [
                    { src: './pwa-192x192.png', sizes: '192x192', type: 'image/png' },
                  ],
                });
              }
              navigator.mediaSession.playbackState = 'playing';
            } catch {
              // Non-fatal
            }
          }
        }).catch(() => {
          // Will unlock on next user tap
        });
      }
    }
  } catch {
    // Non-fatal
  }
}

function stopPassengerKeepAliveAudio(): void {
  if (silentKeepAliveAudio) {
    try {
      silentKeepAliveAudio.pause();
      silentKeepAliveAudio.currentTime = 0;
    } catch {
      // Non-fatal
    }
  }
}

async function acquirePassengerWakeLock(): Promise<void> {
  if (!trackingActive || typeof navigator === 'undefined') return;
  const navWithWake = navigator as Navigator & {
    wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
  };
  if (!navWithWake.wakeLock) return;
  if (passengerWakeLock && !passengerWakeLock.released) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  try {
    const sentinel = await navWithWake.wakeLock.request('screen');
    passengerWakeLock = sentinel;
    sentinel.addEventListener?.('release', () => {
      if (passengerWakeLock === sentinel) passengerWakeLock = null;
    });
  } catch {
    // Non-fatal
  }
}

async function releasePassengerWakeLock(): Promise<void> {
  if (!passengerWakeLock) return;
  const current = passengerWakeLock;
  passengerWakeLock = null;
  try {
    await current.release();
  } catch {
    // Non-fatal
  }
}

function handlePassengerUnlock(): void {
  if (!trackingActive) return;
  unlockVoiceNavigationAudio();
  startPassengerKeepAliveAudio();
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void acquirePassengerWakeLock();
  }
}

function attachPassengerLifecycle(): void {
  if (lifecycleAttached || typeof window === 'undefined') return;
  lifecycleAttached = true;
  window.addEventListener('pointerdown', handlePassengerUnlock, { passive: true });
  window.addEventListener('touchstart', handlePassengerUnlock, { passive: true });
  document.addEventListener('visibilitychange', handlePassengerUnlock);
}

function detachPassengerLifecycle(): void {
  if (!lifecycleAttached || typeof window === 'undefined') return;
  lifecycleAttached = false;
  window.removeEventListener('pointerdown', handlePassengerUnlock);
  window.removeEventListener('touchstart', handlePassengerUnlock);
  document.removeEventListener('visibilitychange', handlePassengerUnlock);
}

export function stopPassengerArrivalRingtone(): void {
  ringBurstsRemaining = 0;
  if (ringTimeoutId !== null && typeof window !== 'undefined') {
    window.clearTimeout(ringTimeoutId);
    ringTimeoutId = null;
  }
  if (arrivalRingAudio) {
    try {
      arrivalRingAudio.pause();
      arrivalRingAudio.currentTime = 0;
    } catch {
      // Non-fatal
    }
  }
}

function startPassengerArrivalRingtone(bursts = 3): void {
  if (typeof window === 'undefined') return;
  stopPassengerArrivalRingtone();
  const url = getPassengerArrivalRingWavUrl();
  if (!url) return;
  try {
    if (!arrivalRingAudio) {
      arrivalRingAudio = new Audio(url);
      arrivalRingAudio.preload = 'auto';
      arrivalRingAudio.setAttribute('playsinline', 'true');
      arrivalRingAudio.setAttribute('webkit-playsinline', 'true');
    }
    arrivalRingAudio.volume = 1.0;
    ringBurstsRemaining = Math.max(1, bursts);

    const playBurst = () => {
      if (ringBurstsRemaining <= 0 || !arrivalRingAudio) {
        stopPassengerArrivalRingtone();
        return;
      }
      ringBurstsRemaining -= 1;
      try {
        arrivalRingAudio.currentTime = 0;
        const p = arrivalRingAudio.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Non-fatal
      }
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate([450, 140, 450, 140, 600]);
        } catch {
          // Non-fatal
        }
      }
      if (ringBurstsRemaining > 0) {
        ringTimeoutId = window.setTimeout(playBurst, 2100);
      }
    };

    playBurst();
  } catch {
    // Non-fatal
  }
}

/**
 * Call inside a direct passenger gesture (e.g. "Request Ride") to request OS Notification
 * permission and prime background audio playback so proximity alerts ring reliably even in background.
 */
export async function enablePassengerBackgroundAlerts(): Promise<NotificationPermission | 'unsupported'> {
  unlockVoiceNavigationAudio();
  const ringUrl = getPassengerArrivalRingWavUrl();
  if (ringUrl && !arrivalRingAudio) {
    arrivalRingAudio = new Audio(ringUrl);
    arrivalRingAudio.preload = 'auto';
    arrivalRingAudio.setAttribute('playsinline', 'true');
    arrivalRingAudio.setAttribute('webkit-playsinline', 'true');
  }

  let perm = getNotificationPermissionSafe();
  if (typeof window !== 'undefined' && 'Notification' in window && perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      // Non-fatal
    }
  }
  return perm;
}

/**
 * Keeps the passenger's background alert audio pipeline & wake lock active while
 * waiting for an accepted driver to enter the pickup zone.
 */
export function setPassengerTrackingActive(active: boolean): void {
  trackingActive = Boolean(active);
  if (typeof window === 'undefined') return;
  if (trackingActive) {
    attachPassengerLifecycle();
    startPassengerKeepAliveAudio();
    void acquirePassengerWakeLock();
  } else {
    detachPassengerLifecycle();
    stopPassengerArrivalRingtone();
    stopPassengerKeepAliveAudio();
    void releasePassengerWakeLock();
  }
}

export function closePassengerProximityNotification(rideId?: string): void {
  const tag = rideId ? `bexpress-nearby-${rideId}` : undefined;
  if (activeProximityNotification) {
    try {
      activeProximityNotification.close();
    } catch {
      // Non-fatal
    }
    activeProximityNotification = null;
  }
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistration()
      .then((reg) => {
        if (!reg) return;
        if (reg.active) {
          try {
            reg.active.postMessage({
              type: 'CLOSE_PASSENGER_ARRIVAL_ALERT',
              tag: tag || '',
            });
          } catch {
            // Non-fatal
          }
        }
      })
      .catch(() => {});
  }
}

export interface PassengerProximityAlertParams {
  rideId: string;
  driverName?: string | null;
  driverCar?: string | null;
  driverPlate?: string | null;
  pickupName?: string | null;
  distanceMeters?: number | null;
  driverPhoto?: string | null;
  alertKey?: string | number | null;
  onNotificationOpen?: () => void;
}

/**
 * Fires a high-priority proximity/arrival alert (OS Service Worker push notification,
 * phone vibration, background ringtone WAV, and voiceover) when the driver enters the pickup zone
 * or taps "Pick Up Client" to alert the passenger at pickup.
 */
export function triggerPassengerDriverNearbyAlert(params: PassengerProximityAlertParams): boolean {
  const safeRideId = String(params?.rideId || '').trim();
  const safeAlertKey =
    params?.alertKey !== undefined && params?.alertKey !== null && String(params.alertKey).trim() !== ''
      ? `${safeRideId}_alert_${String(params.alertKey).trim()}`
      : safeRideId;
  if (!safeRideId || hasDeliveredPassengerProximityAlert(safeAlertKey)) {
    return false;
  }
  recordDeliveredPassengerProximityAlert(safeAlertKey);

  const safeDriver = String(params.driverName || 'Your B-Express driver').trim() || 'Your B-Express driver';
  const safeCar = String(params.driverCar || '').trim();
  const safePlate = String(params.driverPlate || '').trim();
  const safePickup = String(params.pickupName || 'your pickup point').trim() || 'your pickup point';
  const safeMeters =
    typeof params.distanceMeters === 'number' && Number.isFinite(params.distanceMeters)
      ? Math.max(0, Math.round(params.distanceMeters))
      : null;

  const vehicleSummary = [safeCar, safePlate].filter(Boolean).join(' · ');
  const distText =
    safeMeters !== null && safeMeters > 0 ? ` (~${safeMeters}m away)` : '';
  const title = `Your driver has arrived · ${safeDriver}`;
  const body = `Your driver has arrived. ${safeDriver}${vehicleSummary ? ` (${vehicleSummary})` : ''} has reached your pickup point at ${safePickup}${distText}.`;
  const tag = `bexpress-nearby-${safeRideId}`;
  const isManualAlert = safeAlertKey !== safeRideId;

  // 1. Local client-side trigger: device ringtone + vibration + exact voiceover "Your driver has arrived."
  startPassengerArrivalRingtone(4);
  speakDriverNearbyAtPickup(safeDriver, safePickup, safeMeters ?? undefined, true);

  // 2. High-priority OS push notification via Service Worker (works in background/lock screen)
  if (typeof window !== 'undefined' && getNotificationPermissionSafe() === 'granted') {
    const showFallbackNotification = () => {
      try {
        const notif = new Notification(title, {
          body,
          icon: params.driverPhoto || './pwa-192x192.png',
          badge: './pwa-192x192.png',
          tag,
          requireInteraction: true,
          renotify: isManualAlert,
        } as NotificationOptions);
        notif.onclick = () => {
          try {
            window.focus();
          } catch {
            // Non-fatal
          }
          try {
            params.onNotificationOpen?.();
          } catch {
            // Non-fatal
          }
          notif.close();
        };
        activeProximityNotification = notif;
      } catch {
        // Non-fatal
      }
    };

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker
        .getRegistration()
        .then(async (reg) => {
          const activeReg =
            reg ||
            (await Promise.race<ServiceWorkerRegistration | null>([
              navigator.serviceWorker.ready,
              new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 900)),
            ]));

          if (activeReg?.active) {
            activeReg.active.postMessage({
              type: 'SHOW_PASSENGER_ARRIVAL_ALERT',
              rideId: safeRideId,
              title,
              body,
              icon: params.driverPhoto || './pwa-192x192.png',
              tag,
              requireInteraction: true,
              vibrate: [500, 150, 500, 150, 650],
            });
            return;
          }

          if (activeReg && typeof activeReg.showNotification === 'function') {
            await activeReg.showNotification(title, {
              body,
              icon: params.driverPhoto || './pwa-192x192.png',
              badge: './pwa-192x192.png',
              tag,
              requireInteraction: true,
              renotify: isManualAlert,
              vibrate: [500, 150, 500, 150, 650],
              data: {
                rideId: safeRideId,
                targetView: 'customer',
                url: `./?view=customer&rideId=${encodeURIComponent(safeRideId)}#customer`,
              },
            } as NotificationOptions);
            return;
          }

          showFallbackNotification();
        })
        .catch(() => {
          showFallbackNotification();
        });
    } else {
      showFallbackNotification();
    }
  }

  return true;
}

export interface PassengerRideAcceptedAlertParams {
  rideId: string;
  driverName?: string | null;
  driverCar?: string | null;
  driverPlate?: string | null;
  vehicleLabel?: string | null;
  pickupName?: string | null;
  etaMins?: number | null;
  driverPhoto?: string | null;
  onNotificationOpen?: () => void;
}

/**
 * Fires a high-priority once-per-ride notification + voiceover when a driver accepts
 * a passenger's ride request, explicitly stating the driver's name and remaining arrival minutes
 * (works even when the passenger's tab is in the background).
 */
export function triggerPassengerRideAcceptedAlert(
  params: PassengerRideAcceptedAlertParams
): boolean {
  const safeRideId = String(params?.rideId || '').trim();
  if (!safeRideId || hasCustomerAnnouncedAcceptance(safeRideId)) {
    return false;
  }
  markCustomerAnnouncedAcceptance(safeRideId);

  const safeDriver =
    String(params.driverName || 'your B-Express driver').trim() || 'your B-Express driver';
  const safeCar = String(params.driverCar || '').trim();
  const safePlate = String(params.driverPlate || '').trim();
  const safeVehicleLabel = String(params.vehicleLabel || 'ride').trim() || 'ride';
  const safeMins = Math.max(
    1,
    Math.round(
      typeof params.etaMins === 'number' && Number.isFinite(params.etaMins) && params.etaMins > 0
        ? params.etaMins
        : 3
    )
  );
  const minsUnit = safeMins === 1 ? 'minute' : 'minutes';
  const vehicleSummary = [safeCar, safePlate].filter(Boolean).join(' · ');

  const title = `Driver accepted your request (${safeMins} ${minsUnit})`;
  const body = `Driver accepted your request, arriving in ${safeMins} ${minsUnit}.${
    vehicleSummary ? ` ${safeDriver} (${vehicleSummary}).` : ` ${safeDriver}.`
  }`;
  const tag = `bexpress-accepted-${safeRideId}`;

  // 1. Audible voiceover + short alert chime + vibration
  try {
    startPassengerArrivalRingtone(1);
  } catch {
    // Non-fatal
  }
  speakApproachingDriver(safeVehicleLabel, safeDriver, safeMins, true);

  // 2. OS / Service Worker notification so the passenger is notified even in background
  if (typeof window !== 'undefined' && getNotificationPermissionSafe() === 'granted') {
    const showFallbackNotification = () => {
      try {
        const notif = new Notification(title, {
          body,
          icon: params.driverPhoto || './pwa-192x192.png',
          badge: './pwa-192x192.png',
          tag,
          requireInteraction: true,
          renotify: false,
        } as NotificationOptions);
        notif.onclick = () => {
          try {
            window.focus();
          } catch {
            // Non-fatal
          }
          try {
            params.onNotificationOpen?.();
          } catch {
            // Non-fatal
          }
          notif.close();
        };
      } catch {
        // Non-fatal
      }
    };

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker
        .getRegistration()
        .then(async (reg) => {
          const activeReg =
            reg ||
            (await Promise.race<ServiceWorkerRegistration | null>([
              navigator.serviceWorker.ready,
              new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 900)),
            ]));

          if (activeReg?.active) {
            activeReg.active.postMessage({
              type: 'SHOW_PASSENGER_ARRIVAL_ALERT',
              rideId: safeRideId,
              title,
              body,
              icon: params.driverPhoto || './pwa-192x192.png',
              tag,
              requireInteraction: true,
              vibrate: [350, 120, 350],
            });
            return;
          }

          if (activeReg && typeof activeReg.showNotification === 'function') {
            await activeReg.showNotification(title, {
              body,
              icon: params.driverPhoto || './pwa-192x192.png',
              badge: './pwa-192x192.png',
              tag,
              requireInteraction: true,
              renotify: false,
              vibrate: [350, 120, 350],
              data: {
                rideId: safeRideId,
                targetView: 'customer',
                url: `./?view=customer&rideId=${encodeURIComponent(safeRideId)}#customer`,
              },
            } as NotificationOptions);
            return;
          }

          showFallbackNotification();
        })
        .catch(() => {
          showFallbackNotification();
        });
    } else {
      showFallbackNotification();
    }
  }

  return true;
}
