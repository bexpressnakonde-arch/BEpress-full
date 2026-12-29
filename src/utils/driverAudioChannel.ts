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
      rideId?: string;
    }
  | {
      type: 'stop_all';
    };

export interface DriverBackgroundStatus {
  enabled: boolean;
  notificationPermission: NotificationPermission | 'unsupported';
  swReady: boolean;
  wakeLockActive: boolean;
  keepAliveAudioPlaying: boolean;
  isStandalonePwa: boolean;
}

const BG_STANDBY_STORAGE_KEY = 'bexpress_driver_bg_standby_v1';

let channelOnline = false;
let ringtoneMuted = false;
let activeOfferNotification: Notification | null = null;
let activeOfferTag: string | null = null;
let keepAliveIntervalId: number | null = null;
let lifecycleListenersAttached = false;
let keepAliveAudioCtx: AudioContext | null = null;

// HTML5 <audio> background session + loud WAV ringtone (works in mobile background & lock screen)
let silentKeepAliveAudio: HTMLAudioElement | null = null;
let silentKeepAliveUrl: string | null = null;
let ringtoneAudioEl: HTMLAudioElement | null = null;
let ringtoneWavUrl: string | null = null;
let ringtoneLoopTimeoutId: number | null = null;
let ringtoneBurstsRemaining = 0;

// Screen Wake Lock (prevents mobile OS from suspending live Firestore socket while driver waits)
type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, cb: () => void) => void;
};
let wakeLockSentinel: WakeLockSentinelLike | null = null;
let swReadyFlag = false;
let keepAlivePlayingFlag = false;
let bgStandbyEnabled = readSavedStandbyPref();

const statusListeners = new Set<(status: DriverBackgroundStatus) => void>();

function readSavedStandbyPref(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const saved = window.localStorage.getItem(BG_STANDBY_STORAGE_KEY);
    if (saved === 'false') return false;
    if (saved === 'true') return true;
  } catch {
    // Non-fatal
  }
  // Default ON so drivers are protected as soon as they interact & grant permission
  return true;
}

function saveStandbyPref(val: boolean): void {
  bgStandbyEnabled = val;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BG_STANDBY_STORAGE_KEY, val ? 'true' : 'false');
  } catch {
    // Non-fatal
  }
}

function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

function getNotificationPermissionSafe(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  try {
    return Notification.permission;
  } catch {
    return 'unsupported';
  }
}

export function getDriverBackgroundStatus(): DriverBackgroundStatus {
  return {
    enabled: bgStandbyEnabled,
    notificationPermission: getNotificationPermissionSafe(),
    swReady: swReadyFlag,
    wakeLockActive: Boolean(wakeLockSentinel && !wakeLockSentinel.released),
    keepAliveAudioPlaying: keepAlivePlayingFlag,
    isStandalonePwa: detectStandalonePwa(),
  };
}

function notifyStatusChange(): void {
  const snap = getDriverBackgroundStatus();
  for (const listener of statusListeners) {
    try {
      listener(snap);
    } catch {
      // Non-fatal
    }
  }
}

export function subscribeDriverBackgroundStatus(
  listener: (status: DriverBackgroundStatus) => void
): () => void {
  statusListeners.add(listener);
  // Check SW readiness asynchronously once subscribed
  void probeServiceWorkerReady();
  listener(getDriverBackgroundStatus());
  return () => {
    statusListeners.delete(listener);
  };
}

async function probeServiceWorkerReady(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) {
      swReadyFlag = true;
      notifyStatusChange();
      return existing;
    }
    const ready = await Promise.race<ServiceWorkerRegistration | null>([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1500)),
    ]);
    if (ready) {
      swReadyFlag = true;
      notifyStatusChange();
      return ready;
    }
  } catch {
    // Non-fatal
  }
  return null;
}

/**
 * Generates an in-memory 1-second silent 8kHz mono PCM WAV Blob URL.
 * Used with a low-volume looping <audio> + MediaSession to keep Android/iOS background audio warm.
 */
function getSilentKeepAliveWavUrl(): string | null {
  if (silentKeepAliveUrl) return silentKeepAliveUrl;
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return null;
  try {
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1.0s
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);

    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true); // byte rate
    view.setUint16(32, 1, true); // block align
    view.setUint16(34, 8, true); // 8-bit unsigned
    writeStr(36, 'data');
    view.setUint32(40, numSamples, true);
    // 128 = exact zero amplitude in unsigned 8-bit PCM
    new Uint8Array(buffer, 44).fill(128);

    const blob = new Blob([buffer], { type: 'audio/wav' });
    silentKeepAliveUrl = URL.createObjectURL(blob);
    return silentKeepAliveUrl;
  } catch {
    return null;
  }
}

/**
 * Generates an unmistakable, loud dual-tone phone ring WAV (2.1s: ring-ring + pause)
 * completely offline in memory so HTML5 <audio> can ring even when Web Audio is suspended.
 */
function getPhoneRingtoneWavUrl(): string | null {
  if (ringtoneWavUrl) return ringtoneWavUrl;
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return null;
  try {
    const sampleRate = 16000;
    const durationSec = 2.1;
    const numSamples = Math.floor(sampleRate * durationSec);
    const dataBytes = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);

    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    const pulses = [
      { start: 0.02, end: 0.42, f1: 784.0, f2: 987.77, f3: 1568.0 }, // G5 + B5 + G6
      { start: 0.52, end: 0.96, f1: 880.0, f2: 1174.66, f3: 1760.0 }, // A5 + D6 + A6
    ];

    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      let sample = 0;
      for (const p of pulses) {
        if (t >= p.start && t <= p.end) {
          const localT = t - p.start;
          const dur = p.end - p.start;
          const fadeIn = Math.min(1, localT / 0.02);
          const fadeOut = Math.min(1, (dur - localT) / 0.04);
          // Classic 18Hz phone-bell warble modulation
          const tremolo = 0.78 + 0.22 * Math.sin(2 * Math.PI * 18 * localT);
          const env = fadeIn * fadeOut * tremolo;
          const wave =
            0.46 * Math.sin(2 * Math.PI * p.f1 * t) +
            0.38 * Math.sin(2 * Math.PI * p.f2 * t) +
            0.16 * Math.sin(2 * Math.PI * p.f3 * t);
          sample = wave * env * 0.85;
          break;
        }
      }
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }

    const blob = new Blob([buffer], { type: 'audio/wav' });
    ringtoneWavUrl = URL.createObjectURL(blob);
    return ringtoneWavUrl;
  } catch {
    return null;
  }
}

function updateMediaSessionMetadata(active: boolean): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    if (active) {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: 'B-Express Driver Online',
          artist: 'Background Ride Alerts Active',
          album: 'Nakonde Dispatch',
          artwork: [
            { src: './pwa-192x192.png', sizes: '192x192', type: 'image/png' },
            { src: './pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          ],
        });
      }
      navigator.mediaSession.playbackState = 'playing';
    } else {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    }
  } catch {
    // Non-fatal
  }
}

function startSilentBackgroundMediaKeepAlive(): void {
  if (typeof window === 'undefined' || !channelOnline || !bgStandbyEnabled) return;
  const url = getSilentKeepAliveWavUrl();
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
          keepAlivePlayingFlag = true;
          updateMediaSessionMetadata(true);
          notifyStatusChange();
        }).catch(() => {
          // Will unlock automatically on the next driver tap
        });
      }
    } else {
      keepAlivePlayingFlag = true;
      updateMediaSessionMetadata(true);
    }
  } catch {
    // Non-fatal
  }
}

function stopSilentBackgroundMediaKeepAlive(): void {
  keepAlivePlayingFlag = false;
  if (silentKeepAliveAudio) {
    try {
      silentKeepAliveAudio.pause();
      silentKeepAliveAudio.currentTime = 0;
    } catch {
      // Non-fatal
    }
  }
  updateMediaSessionMetadata(false);
  notifyStatusChange();
}

function stopHtml5BackgroundRingtone(): void {
  ringtoneBurstsRemaining = 0;
  if (ringtoneLoopTimeoutId !== null && typeof window !== 'undefined') {
    window.clearTimeout(ringtoneLoopTimeoutId);
    ringtoneLoopTimeoutId = null;
  }
  if (ringtoneAudioEl) {
    try {
      ringtoneAudioEl.pause();
      ringtoneAudioEl.currentTime = 0;
    } catch {
      // Non-fatal
    }
  }
}

function startHtml5BackgroundRingtone(maxBursts = 4): void {
  if (typeof window === 'undefined' || ringtoneMuted) return;
  stopHtml5BackgroundRingtone();
  const url = getPhoneRingtoneWavUrl();
  if (!url) return;

  try {
    if (!ringtoneAudioEl) {
      ringtoneAudioEl = new Audio(url);
      ringtoneAudioEl.preload = 'auto';
      ringtoneAudioEl.setAttribute('playsinline', 'true');
      ringtoneAudioEl.setAttribute('webkit-playsinline', 'true');
    }
    ringtoneAudioEl.volume = 1.0;
    ringtoneBurstsRemaining = Math.max(1, maxBursts);

    const playBurst = () => {
      if (ringtoneMuted || ringtoneBurstsRemaining <= 0 || !ringtoneAudioEl) {
        stopHtml5BackgroundRingtone();
        return;
      }
      ringtoneBurstsRemaining -= 1;
      try {
        ringtoneAudioEl.currentTime = 0;
        const p = ringtoneAudioEl.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {});
        }
      } catch {
        // Non-fatal
      }

      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate([450, 140, 450, 140, 500]);
        } catch {
          // Non-fatal
        }
      }

      if (ringtoneBurstsRemaining > 0) {
        ringtoneLoopTimeoutId = window.setTimeout(playBurst, 2250);
      }
    };

    playBurst();
  } catch {
    // Non-fatal
  }
}

async function acquireScreenWakeLock(): Promise<void> {
  if (!channelOnline || !bgStandbyEnabled) return;
  if (typeof navigator === 'undefined') return;
  const navWithWake = navigator as Navigator & {
    wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
  };
  if (!navWithWake.wakeLock) return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

  try {
    const sentinel = await navWithWake.wakeLock.request('screen');
    wakeLockSentinel = sentinel;
    sentinel.addEventListener?.('release', () => {
      if (wakeLockSentinel === sentinel) {
        wakeLockSentinel = null;
        notifyStatusChange();
      }
    });
    notifyStatusChange();
  } catch {
    // Wake lock can fail if battery saver is active or tab not visible
  }
}

async function releaseScreenWakeLock(): Promise<void> {
  if (!wakeLockSentinel) return;
  const current = wakeLockSentinel;
  wakeLockSentinel = null;
  try {
    await current.release();
  } catch {
    // Non-fatal
  }
  notifyStatusChange();
}

function safeCloseActiveNotification(specificTag?: string): void {
  const tagToClose = specificTag || activeOfferTag || undefined;
  if (activeOfferNotification) {
    try {
      activeOfferNotification.close();
    } catch {
      // Non-fatal
    }
    activeOfferNotification = null;
  }
  if (!specificTag) {
    activeOfferTag = null;
  }

  // Also dismiss Service Worker OS notifications on Android/Desktop
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistration()
      .then((reg) => {
        if (!reg) return;
        if (reg.active) {
          try {
            reg.active.postMessage({
              type: 'CLOSE_DRIVER_RIDE_ALERT',
              tag: tagToClose || '',
            });
          } catch {
            // Non-fatal
          }
        }
        if (typeof reg.getNotifications === 'function') {
          return reg
            .getNotifications(tagToClose ? { tag: tagToClose } : undefined)
            .then((list) => {
              for (const n of list) {
                if (!tagToClose && n.tag && !n.tag.startsWith('bexpress-ride-')) continue;
                try {
                  n.close();
                } catch {
                  // Non-fatal
                }
              }
            });
        }
      })
      .catch(() => {});
  }
}

function showSystemRideNotification(params: {
  rideId: string;
  title: string;
  body: string;
  icon?: string;
  tag: string;
  renotify?: boolean;
  onNotificationOpen?: () => void;
}): void {
  if (typeof window === 'undefined' || getNotificationPermissionSafe() !== 'granted') {
    return;
  }

  activeOfferTag = params.tag;
  const allowRenotify = Boolean(params.renotify);

  const fallbackDirectNotification = () => {
    try {
      safeCloseActiveNotification();
      const notif = new Notification(params.title, {
        body: params.body,
        icon: params.icon || './pwa-192x192.png',
        badge: './pwa-192x192.png',
        tag: params.tag,
        requireInteraction: true,
        renotify: allowRenotify,
      } as NotificationOptions);
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus restrictions
        }
        try {
          params.onNotificationOpen?.();
        } catch {
          // Non-fatal
        }
        safeCloseActiveNotification(params.tag);
      };
      activeOfferNotification = notif;
      activeOfferTag = params.tag;
    } catch {
      // Non-fatal on browsers that require ServiceWorkerRegistration.showNotification
    }
  };

  // Prefer Service Worker showNotification — REQUIRED on Android Chrome & installed PWAs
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
          swReadyFlag = true;
          activeReg.active.postMessage({
            type: 'SHOW_DRIVER_RIDE_ALERT',
            rideId: params.rideId,
            title: params.title,
            body: params.body,
            icon: params.icon || './pwa-192x192.png',
            tag: params.tag,
            renotify: allowRenotify,
            requireInteraction: true,
            vibrate: [500, 150, 500, 150, 700, 200, 500],
          });
          return;
        }

        if (activeReg && typeof activeReg.showNotification === 'function') {
          swReadyFlag = true;
          await activeReg.showNotification(params.title, {
            body: params.body,
            icon: params.icon || './pwa-192x192.png',
            badge: './pwa-192x192.png',
            tag: params.tag,
            renotify: allowRenotify,
            requireInteraction: true,
            vibrate: [500, 150, 500, 150, 700, 200, 500],
            data: {
              rideId: params.rideId,
              url: params.rideId
                ? `./?rideId=${encodeURIComponent(params.rideId)}#driver`
                : './#driver',
            },
          } as NotificationOptions);
          return;
        }

        fallbackDirectNotification();
      })
      .catch(() => {
        fallbackDirectNotification();
      });
    return;
  }

  fallbackDirectNotification();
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
    if (bgStandbyEnabled) {
      startSilentBackgroundMediaKeepAlive();
    }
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

function primeRingtoneElementInGesture(): void {
  if (typeof window === 'undefined') return;
  try {
    const ringUrl = getPhoneRingtoneWavUrl();
    if (ringUrl && !ringtoneAudioEl) {
      ringtoneAudioEl = new Audio(ringUrl);
      ringtoneAudioEl.preload = 'auto';
      ringtoneAudioEl.setAttribute('playsinline', 'true');
      ringtoneAudioEl.setAttribute('webkit-playsinline', 'true');
    }
  } catch {
    // Non-fatal
  }
}

function handleUserInteractionUnlock(): void {
  if (!channelOnline) return;
  resumeBackgroundAudioContext();
  primeRingtoneElementInGesture();
  if (bgStandbyEnabled) {
    startSilentBackgroundMediaKeepAlive();
    void acquireScreenWakeLock();
  }
}

function handleVisibilityOrFocusResume(): void {
  if (!channelOnline) return;
  resumeBackgroundAudioContext();
  if (bgStandbyEnabled) {
    startSilentBackgroundMediaKeepAlive();
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void acquireScreenWakeLock();
    }
  }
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
 * Manages the driver's independent background audio/voice, MediaSession, and Wake Lock lifecycle.
 * Call with `true` while the approved driver is ONLINE so alerts ring reliably even when
 * the phone screen locks or the driver switches to another app; call with `false` on offline.
 */
export function setDriverAudioChannelOnline(isOnline: boolean): void {
  channelOnline = Boolean(isOnline);

  if (typeof window === 'undefined') return;

  if (channelOnline) {
    attachBackgroundLifecycleListeners();
    resumeBackgroundAudioContext();
    void probeServiceWorkerReady();
    if (bgStandbyEnabled) {
      startSilentBackgroundMediaKeepAlive();
      void acquireScreenWakeLock();
    }
    if (keepAliveIntervalId === null) {
      keepAliveIntervalId = window.setInterval(() => {
        runSilentAudioKeepAlivePulse();
      }, 20_000);
    }
    notifyStatusChange();
  } else {
    if (keepAliveIntervalId !== null) {
      window.clearInterval(keepAliveIntervalId);
      keepAliveIntervalId = null;
    }
    detachBackgroundLifecycleListeners();
    stopDriverRideRingtone();
    stopHtml5BackgroundRingtone();
    stopSilentBackgroundMediaKeepAlive();
    void releaseScreenWakeLock();
    safeCloseActiveNotification();
    notifyStatusChange();
  }
}

/**
 * Enables Background Driver Standby Mode from a direct user tap:
 * 1. Requests OS Notification permission (for Android/iOS/Desktop background banners & vibration)
 * 2. Unlocks both Web Audio & HTML5 <audio> MediaSession keep-alive so ringing works in background
 * 3. Acquires Screen Wake Lock so the phone stays connected to live ride offers
 */
export async function enableDriverBackgroundStandby(): Promise<DriverBackgroundStatus> {
  saveStandbyPref(true);
  resumeBackgroundAudioContext();

  if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch {
      // Non-fatal
    }
  }

  // Prime both HTML5 <audio> elements directly inside this user gesture
  const ringUrl = getPhoneRingtoneWavUrl();
  if (ringUrl && !ringtoneAudioEl) {
    ringtoneAudioEl = new Audio(ringUrl);
    ringtoneAudioEl.preload = 'auto';
    ringtoneAudioEl.setAttribute('playsinline', 'true');
    ringtoneAudioEl.setAttribute('webkit-playsinline', 'true');
  }

  channelOnline = true;
  attachBackgroundLifecycleListeners();
  startSilentBackgroundMediaKeepAlive();
  await Promise.allSettled([probeServiceWorkerReady(), acquireScreenWakeLock()]);
  notifyStatusChange();
  return getDriverBackgroundStatus();
}

/**
 * Disables Background Driver Standby keep-alive & Screen Wake Lock while keeping normal foreground alerts.
 */
export async function disableDriverBackgroundStandby(): Promise<DriverBackgroundStatus> {
  saveStandbyPref(false);
  stopSilentBackgroundMediaKeepAlive();
  await releaseScreenWakeLock();
  notifyStatusChange();
  return getDriverBackgroundStatus();
}

/**
 * Plays a short 1-burst test phone ring & fires a real system notification so the driver
 * can verify background ringing & alerts directly on their phone.
 */
export async function testDriverBackgroundRing(): Promise<DriverBackgroundStatus> {
  const status = await enableDriverBackgroundStandby();
  startHtml5BackgroundRingtone(1);
  if (status.notificationPermission === 'granted') {
    showSystemRideNotification({
      rideId: '',
      title: 'B-Express Background Ring Test',
      body: 'Phone alerts & ringtone are active. New rides will ring automatically even in the background.',
      tag: 'bexpress-ride-test',
    });
  }
  return status;
}

/**
 * Updates mute preference for incoming ride ringtones independently of ride data state.
 */
export function setDriverAudioMuted(muted: boolean): void {
  ringtoneMuted = Boolean(muted);
  if (ringtoneMuted) {
    try {
      stopDriverRideRingtone();
      stopHtml5BackgroundRingtone();
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Unlocks audio & warms the background channel on any direct driver button tap.
 */
export function primeDriverAudioChannel(): void {
  resumeBackgroundAudioContext();
  primeRingtoneElementInGesture();
  if (channelOnline && bgStandbyEnabled) {
    startSilentBackgroundMediaKeepAlive();
    void acquireScreenWakeLock();
  }
}

const DELIVERED_OFFER_ALERTS_KEY = 'bexpress_delivered_offer_alerts_v1';
const deliveredOfferAlertIds = new Set<string>();

function hasDeliveredOfferAlert(rideId: string): boolean {
  if (!rideId) return false;
  if (deliveredOfferAlertIds.has(rideId)) return true;
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage?.getItem(DELIVERED_OFFER_ALERTS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item) deliveredOfferAlertIds.add(item);
          }
        }
      }
    } catch {
      // Ignore storage access restrictions
    }
  }
  return deliveredOfferAlertIds.has(rideId);
}

function recordDeliveredOfferAlert(rideId: string): void {
  if (!rideId) return;
  deliveredOfferAlertIds.add(rideId);
  if (deliveredOfferAlertIds.size > 150) {
    const trimmed = Array.from(deliveredOfferAlertIds).slice(-120);
    deliveredOfferAlertIds.clear();
    for (const id of trimmed) deliveredOfferAlertIds.add(id);
  }
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage?.setItem(
        DELIVERED_OFFER_ALERTS_KEY,
        JSON.stringify(Array.from(deliveredOfferAlertIds))
      );
    } catch {
      // Ignore storage restrictions
    }
  }
}

function processDriverAudioEvent(event: DriverAudioEvent): void {
  try {
    switch (event.type) {
      case 'incoming_offer': {
        const safeRideId = String(event?.rideId || '').trim();
        // Hard one-shot deduplication guard: a given ride offer can NEVER ring or notify twice
        if (safeRideId && hasDeliveredOfferAlert(safeRideId)) {
          return;
        }
        if (safeRideId) {
          recordDeliveredOfferAlert(safeRideId);
        }

        resumeBackgroundAudioContext();
        const safeCustomer = String(event?.customerName || 'Passenger').trim() || 'Passenger';
        const safePickup = String(event?.pickupName || 'Pickup Location').trim() || 'Pickup Location';
        const safeDropoff = String(event?.dropoffName || 'Destination').trim() || 'Destination';
        const safePrice =
          typeof event?.priceZmw === 'number' && Number.isFinite(event.priceZmw)
            ? event.priceZmw
            : 0;

        if (!ringtoneMuted) {
          // Play HTML5 <audio> loud WAV ringtone (works in mobile background!) + Web Audio/speech prompt
          startHtml5BackgroundRingtone(4);
          startDriverRideRingtone(safeCustomer);
        }

        // Send high-priority Service Worker OS notification ONCE (renotify: false prevents repeat alerts)
        showSystemRideNotification({
          rideId: safeRideId,
          title: `New Ride from ${safeCustomer} (K${safePrice})`,
          body: `Pickup: ${safePickup} → ${safeDropoff}. Tap to Accept or Decline now!`,
          icon: event?.customerPhoto || './pwa-192x192.png',
          tag: `bexpress-ride-${safeRideId || 'offer'}`,
          renotify: false,
          onNotificationOpen: event?.onNotificationOpen,
        });
        return;
      }

      case 'ride_accepted': {
        stopDriverRideRingtone();
        stopHtml5BackgroundRingtone();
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
        stopHtml5BackgroundRingtone();
        safeCloseActiveNotification();
        resumeBackgroundAudioContext();
        const safeVehicle = String(event?.vehicleLabel || 'taxi car');
        const safeDropoff = String(event?.dropoffName || 'Destination');
        speakPickupStarted(safeVehicle, safeDropoff, event?.firstStep, true);
        return;
      }

      case 'trip_completed': {
        stopDriverRideRingtone();
        stopHtml5BackgroundRingtone();
        safeCloseActiveNotification();
        resumeBackgroundAudioContext();
        const safeDest = String(event?.destinationName || 'Destination');
        speakNavigationEnd(safeDest, event?.arrived ?? true, true);
        return;
      }

      case 'silence_offer': {
        if (event.rideId) {
          recordDeliveredOfferAlert(String(event.rideId).trim());
        }
        stopDriverRideRingtone();
        stopHtml5BackgroundRingtone();
        safeCloseActiveNotification(event.rideId ? `bexpress-ride-${event.rideId}` : undefined);
        return;
      }

      case 'stop_all': {
        stopDriverRideRingtone();
        stopHtml5BackgroundRingtone();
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
