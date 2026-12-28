import type { RouteStep } from '../types';
import {
  speakDriverRideAccepted,
  speakNavigationEnd,
  speakPickupStarted,
  startDriverRideRingtone,
  stopDriverRideRingtone,
  stopVoiceNavigation,
  unlockVoiceNavigationAudio,
} from './voiceNavigation';

export type DriverAudioEvent =
  | {
      type: 'incoming_offer';
      rideId: string;
      customerName?: string | null;
      priceZmw?: number | null;
      pickupName?: string | null;
      dropoffName?: string | null;
      customerPhoto?: string | null;
      onNotificationOpen?: () => void;
    }
  | {
      type: 'ride_accepted';
      customerName?: string | null;
      pickupName?: string | null;
      etaMins?: number | null;
    }
  | {
      type: 'pickup_started';
      vehicleLabel?: string | null;
      dropoffName?: string | null;
      firstStep?: RouteStep;
    }
  | {
      type: 'trip_completed';
      destinationName?: string | null;
      arrived?: boolean;
    }
  | {
      type: 'silence_offer';
    }
  | {
      type: 'stop_all';
    };

let channelOnline = false;
let ringtoneMuted = false;
let activeOfferNotification: Notification | null = null;
let keepAliveIntervalId: number | null = null;
let lifecycleListenersAttached = false;
let keepAliveAudioCtx: AudioContext | null = null;

function safeCloseActiveNotification(): void {
  if (!activeOfferNotification) return;
  try {
    activeOfferNotification.close();
  } catch {
    // Non-fatal
  }
  activeOfferNotification = null;
}

function resumeBackgroundAudioContext(): void {
  if (typeof window === 'undefined') return;
  try {
    unlockVoiceNavigationAudio();
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!keepAliveAudioCtx) {
      keepAliveAudioCtx = new AudioCtx();
    }
    if (keepAliveAudioCtx.state === 'suspended') {
      keepAliveAudioCtx.resume().catch(() => {});
    }
  } catch {
    // Ignore autoplay / sandbox restrictions
  }
}

/**
 * Emits a 1-sample near-silent keep-alive pulse so mobile WebViews and backgrounded tabs
 * keep the Web Audio pipeline unlocked while the driver is actively online.
 */
function runSilentAudioKeepAlivePulse(): void {
  if (!channelOnline || typeof window === 'undefined') return;
  try {
    resumeBackgroundAudioContext();
    if (!keepAliveAudioCtx || keepAliveAudioCtx.state !== 'running') return;
    const buffer = keepAliveAudioCtx.createBuffer(1, 1, 22050);
    const source = keepAliveAudioCtx.createBufferSource();
    source.buffer = buffer;
    const gain = keepAliveAudioCtx.createGain();
    gain.gain.value = 0.0001;
    source.connect(gain);
    gain.connect(keepAliveAudioCtx.destination);
    source.start(0);
  } catch {
    // Non-fatal
  }
}

function handleUserInteractionUnlock(): void {
  if (!channelOnline) return;
  resumeBackgroundAudioContext();
}

function handleVisibilityOrFocusResume(): void {
  if (!channelOnline) return;
  resumeBackgroundAudioContext();
}

function attachBackgroundLifecycleListeners(): void {
  if (lifecycleListenersAttached || typeof window === 'undefined') return;
  lifecycleListenersAttached = true;
  window.addEventListener('pointerdown', handleUserInteractionUnlock, { passive: true });
  window.addEventListener('touchstart', handleUserInteractionUnlock, { passive: true });
  window.addEventListener('keydown', handleUserInteractionUnlock, { passive: true });
  window.addEventListener('focus', handleVisibilityOrFocusResume);
  document.addEventListener('visibilitychange', handleVisibilityOrFocusResume);
}

function detachBackgroundLifecycleListeners(): void {
  if (!lifecycleListenersAttached || typeof window === 'undefined') return;
  lifecycleListenersAttached = false;
  window.removeEventListener('pointerdown', handleUserInteractionUnlock);
  window.removeEventListener('touchstart', handleUserInteractionUnlock);
  window.removeEventListener('keydown', handleUserInteractionUnlock);
  window.removeEventListener('focus', handleVisibilityOrFocusResume);
  document.removeEventListener('visibilitychange', handleVisibilityOrFocusResume);
}

/**
 * Manages the driver's independent background audio/voice channel lifecycle.
 * Call with `true` while the approved driver is ONLINE so audio unlocks and stays warm
 * across tab/visibility changes; call with `false` on offline or unmount.
 */
export function setDriverAudioChannelOnline(isOnline: boolean): void {
  channelOnline = Boolean(isOnline);

  if (typeof window === 'undefined') return;

  if (channelOnline) {
    attachBackgroundLifecycleListeners();
    resumeBackgroundAudioContext();
    if (keepAliveIntervalId === null) {
      keepAliveIntervalId = window.setInterval(() => {
        runSilentAudioKeepAlivePulse();
      }, 25_000);
    }
  } else {
    if (keepAliveIntervalId !== null) {
      window.clearInterval(keepAliveIntervalId);
      keepAliveIntervalId = null;
    }
    detachBackgroundLifecycleListeners();
    stopDriverRideRingtone();
    safeCloseActiveNotification();
  }
}

/**
 * Updates mute preference for incoming ride ringtones independently of ride data state.
 */
export function setDriverAudioMuted(muted: boolean): void {
  ringtoneMuted = Boolean(muted);
  if (ringtoneMuted) {
    try {
      stopDriverRideRingtone();
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Requests browser Notification permission safely in the background without blocking ride logic.
 */
export function primeDriverAudioChannel(): void {
  resumeBackgroundAudioContext();
}

function processDriverAudioEvent(event: DriverAudioEvent): void {
  try {
    switch (event.type) {
      case 'incoming_offer': {
        resumeBackgroundAudioContext();
        const safeCustomer = String(event?.customerName || 'Passenger').trim() || 'Passenger';
        const safePickup = String(event?.pickupName || 'Pickup Location').trim() || 'Pickup Location';
        const safeDropoff = String(event?.dropoffName || 'Destination').trim() || 'Destination';
        const safePrice =
          typeof event?.priceZmw === 'number' && Number.isFinite(event.priceZmw)
            ? event.priceZmw
            : 0;

        if (!ringtoneMuted) {
          startDriverRideRingtone(safeCustomer);
        }

        if (
          typeof window !== 'undefined' &&
          'Notification' in window &&
          Notification.permission === 'granted'
        ) {
          try {
            safeCloseActiveNotification();
            const notif = new Notification(`Incoming Ride (60s): ${safeCustomer}`, {
              body: `K${safePrice} · Pickup: ${safePickup} → ${safeDropoff}`,
              icon: event?.customerPhoto || undefined,
              tag: `bexpress-ride-${event?.rideId || 'offer'}`,
              renotify: false,
            } as NotificationOptions);
            notif.onclick = () => {
              try {
                window.focus();
              } catch {
                // Ignore focus restrictions
              }
              try {
                event?.onNotificationOpen?.();
              } catch {
                // Non-fatal
              }
              safeCloseActiveNotification();
            };
            activeOfferNotification = notif;
          } catch {
            // Non-fatal in iframe / sandboxed contexts
          }
        }
        return;
      }

      case 'ride_accepted': {
        stopDriverRideRingtone();
        safeCloseActiveNotification();
        resumeBackgroundAudioContext();
        const safeCustomer = String(event?.customerName || 'Passenger');
        const safePickup = String(event?.pickupName || 'Pickup Location');
        const safeEta =
          typeof event?.etaMins === 'number' && Number.isFinite(event.etaMins) && event.etaMins > 0
            ? Math.max(1, Math.round(event.etaMins))
            : undefined;
        speakDriverRideAccepted(safeCustomer, safePickup, true, safeEta);
        return;
      }

      case 'pickup_started': {
        stopDriverRideRingtone();
        safeCloseActiveNotification();
        resumeBackgroundAudioContext();
        const safeVehicle = String(event?.vehicleLabel || 'taxi car');
        const safeDropoff = String(event?.dropoffName || 'Destination');
        speakPickupStarted(safeVehicle, safeDropoff, event?.firstStep, true);
        return;
      }

      case 'trip_completed': {
        stopDriverRideRingtone();
        safeCloseActiveNotification();
        resumeBackgroundAudioContext();
        const safeDest = String(event?.destinationName || 'Destination');
        speakNavigationEnd(safeDest, event?.arrived ?? true, true);
        return;
      }

      case 'silence_offer': {
        stopDriverRideRingtone();
        safeCloseActiveNotification();
        return;
      }

      case 'stop_all': {
        stopDriverRideRingtone();
        safeCloseActiveNotification();
        stopVoiceNavigation();
        return;
      }
    }
  } catch (err) {
    // Audio & speech notifications must NEVER break ride state or throw uncaught errors
    console.warn('Driver background audio notification skipped:', err);
  }
}

/**
 * Decoupled asynchronous dispatcher for driver alert sounds, speech synthesis, and OS notifications.
 * Schedules playback off the ride-data execution stack so audio/speech runs reliably in the
 * background and can never delay or crash ride acceptance or state updates.
 */
export function emitDriverAudioEvent(event: DriverAudioEvent): void {
  if (typeof window === 'undefined') return;
  window.setTimeout(() => {
    processDriverAudioEvent(event);
  }, 0);
}
