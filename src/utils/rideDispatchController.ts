import type { RideStatus } from '../types';

export type DispatchDecision = 'Confirmed' | 'Cancelled';

export type DispatchRideState =
  | 'Searching'
  | 'Accepted'
  | 'En Route to Pickup'
  | 'En Route to Destination'
  | 'Completed'
  | 'Cancelled';

export interface PassengerDispatchNotification {
  title: string;
  body: string;
  driverName: string;
}

export interface DispatchTransitionResult {
  dispatchState: DispatchRideState;
  firestoreStatus: 'accepted' | 'arriving' | 'in_progress';
  navigationEnabled: boolean;
  navigationTarget: 'pickup' | 'dropoff';
  passengerNotification: PassengerDispatchNotification;
}

/**
 * Automated ride dispatch response controller.
 * Strictly enforces:
 * - input === 'accept' -> 'Confirmed'
 * - input === 'deny' (or any other input) -> 'Cancelled' (permanently cancels the ride)
 */
export function evaluateDriverDispatchResponse(input: unknown): DispatchDecision {
  if (typeof input !== 'string') {
    return 'Cancelled';
  }
  const normalized = input.trim().toLowerCase();
  if (normalized === 'accept') {
    return 'Confirmed';
  }
  return 'Cancelled';
}

/**
 * Formats the exact customer acceptance & pickup arrival sentence based on calculated minutes.
 * Examples:
 * - 1 -> "Driver accepted your request, arriving in 1 minute."
 * - 2 -> "Driver accepted your request, arriving in 2 minutes."
 * - 4 -> "Driver accepted your request, arriving in 4 minutes."
 */
export function formatDriverArrivalCountdownMessage(etaMins?: number | null): string {
  const safeMins =
    typeof etaMins === 'number' && Number.isFinite(etaMins) && etaMins > 0
      ? Math.max(1, Math.round(etaMins))
      : 1;
  const unit = safeMins === 1 ? 'minute' : 'minutes';
  return `Driver accepted your request, arriving in ${safeMins} ${unit}.`;
}

/**
 * Maps persisted ride status to the human-readable automated dispatch state.
 */
export function getDispatchRideState(status: RideStatus | string | undefined): DispatchRideState {
  if (status === 'accepted') {
    return 'Accepted';
  }
  if (status === 'arriving') {
    return 'En Route to Pickup';
  }
  if (status === 'in_progress') {
    return 'En Route to Destination';
  }
  if (status === 'completed') {
    return 'Completed';
  }
  if (status === 'cancelled') {
    return 'Cancelled';
  }
  return 'Searching';
}

/**
 * Automated transition when a driver accepts a ride request:
 * - Opens the dedicated driver acceptance control panel
 * - Prepares pickup notification with exact calculated arrival minutes
 */
export function buildAcceptDispatchTransition(params: {
  driverName: string;
  pickupName: string;
  etaMins?: number;
}): DispatchTransitionResult {
  const safeDriverName = (params?.driverName || 'Your Driver').trim() || 'Your Driver';
  const arrivalSentence = formatDriverArrivalCountdownMessage(params?.etaMins);

  return {
    dispatchState: 'En Route to Pickup',
    firestoreStatus: 'accepted',
    navigationEnabled: true,
    navigationTarget: 'pickup',
    passengerNotification: {
      title: `${safeDriverName} accepted your request`,
      body: arrivalSentence,
      driverName: safeDriverName,
    },
  };
}

/**
 * Transition when the driver activates pickup navigation from the Driver Acceptance Control Panel
 * after recalculating real-time coordinates & embedded custom-map roads.
 */
export function buildPickupEnRouteTransition(params: {
  driverName: string;
  pickupName: string;
  etaMins: number;
  distanceKm?: number;
}): DispatchTransitionResult {
  const safeDriverName = (params?.driverName || 'Your Driver').trim() || 'Your Driver';
  const safeMins =
    typeof params?.etaMins === 'number' && Number.isFinite(params.etaMins) && params.etaMins > 0
      ? Math.max(1, Math.round(params.etaMins))
      : 1;
  const arrivalSentence = formatDriverArrivalCountdownMessage(safeMins);

  return {
    dispatchState: 'En Route to Pickup',
    firestoreStatus: 'arriving',
    navigationEnabled: true,
    navigationTarget: 'pickup',
    passengerNotification: {
      title: `${safeDriverName} accepted your request`,
      body: arrivalSentence,
      driverName: safeDriverName,
    },
  };
}

/**
 * Automated transition when the driver confirms passenger pickup:
 * - State -> "En Route to Destination"
 * - Enables live navigation to the drop-off location
 */
export function buildPickupConfirmedTransition(params: {
  driverName: string;
  dropoffName: string;
}): DispatchTransitionResult {
  const safeDriverName = (params?.driverName || 'Your Driver').trim() || 'Your Driver';
  const safeDropoff = (params?.dropoffName || 'Destination').trim() || 'Destination';

  return {
    dispatchState: 'En Route to Destination',
    firestoreStatus: 'in_progress',
    navigationEnabled: true,
    navigationTarget: 'dropoff',
    passengerNotification: {
      title: 'En Route to Destination',
      body: `Pickup confirmed with ${safeDriverName}. Live navigation enabled to ${safeDropoff}.`,
      driverName: safeDriverName,
    },
  };
}

/**
 * Safely dispatches an OS/browser notification to the passenger when permission is granted.
 * Prefers ServiceWorkerRegistration.showNotification() so Android Chrome & installed PWAs work reliably.
 */
export function triggerPassengerBrowserNotification(
  notification: PassengerDispatchNotification,
  tag: string,
  icon?: string
): void {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    Notification.permission !== 'granted'
  ) {
    return;
  }
  const fallbackDirect = () => {
    try {
      new Notification(notification.title, {
        body: notification.body,
        icon: icon || './pwa-192x192.png',
        tag,
      });
    } catch {
      // Non-fatal in sandboxed/iframe contexts
    }
  };

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    void navigator.serviceWorker
      .getRegistration()
      .then((reg) => {
        if (reg && typeof reg.showNotification === 'function') {
          return reg.showNotification(notification.title, {
            body: notification.body,
            icon: icon || './pwa-192x192.png',
            badge: './pwa-192x192.png',
            tag,
            vibrate: [250, 100, 250],
          } as NotificationOptions);
        }
        fallbackDirect();
      })
      .catch(() => {
        fallbackDirect();
      });
    return;
  }
  fallbackDirect();
}
