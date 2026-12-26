import type { RideStatus } from '../types';

export type DispatchDecision = 'Confirmed' | 'Reassigning';

export type DispatchRideState =
  | 'Searching'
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
  firestoreStatus: 'accepted' | 'in_progress';
  navigationEnabled: boolean;
  navigationTarget: 'pickup' | 'dropoff';
  passengerNotification: PassengerDispatchNotification;
}

/**
 * Automated ride dispatch response controller.
 * Strictly enforces:
 * - input === 'accept' -> 'Confirmed'
 * - input === 'deny'   -> 'Reassigning'
 * - any other input    -> 'Reassigning' (default)
 */
export function evaluateDriverDispatchResponse(input: unknown): DispatchDecision {
  if (typeof input !== 'string') {
    return 'Reassigning';
  }
  const normalized = input.trim().toLowerCase();
  if (normalized === 'accept') {
    return 'Confirmed';
  }
  if (normalized === 'deny') {
    return 'Reassigning';
  }
  return 'Reassigning';
}

/**
 * Maps persisted ride status to the human-readable automated dispatch state.
 */
export function getDispatchRideState(status: RideStatus | string | undefined): DispatchRideState {
  if (status === 'accepted' || status === 'arriving') {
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
 * - State -> "En Route to Pickup"
 * - Triggers passenger notification including the driver's name
 * - Enables live navigation to the pickup location
 */
export function buildAcceptDispatchTransition(params: {
  driverName: string;
  pickupName: string;
  etaMins?: number;
}): DispatchTransitionResult {
  const safeDriverName = (params.driverName || 'Your Driver').trim() || 'Your Driver';
  const safePickup = (params.pickupName || 'Pickup Location').trim() || 'Pickup Location';
  const safeMins =
    typeof params.etaMins === 'number' && Number.isFinite(params.etaMins) && params.etaMins > 0
      ? Math.max(1, Math.round(params.etaMins))
      : 1;
  const minsLabel = safeMins === 1 ? '1 minute' : `${safeMins} minutes`;

  return {
    dispatchState: 'En Route to Pickup',
    firestoreStatus: 'accepted',
    navigationEnabled: true,
    navigationTarget: 'pickup',
    passengerNotification: {
      title: `Congratulations! ${safeDriverName} is coming now`,
      body: `Congratulations! Your driver ${safeDriverName} is coming now. Please wait about ${minsLabel} to be picked up at ${safePickup}.`,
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
  const safeDriverName = (params.driverName || 'Your Driver').trim() || 'Your Driver';
  const safeDropoff = (params.dropoffName || 'Destination').trim() || 'Destination';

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
  try {
    new Notification(notification.title, {
      body: notification.body,
      icon: icon || undefined,
      tag,
    });
  } catch {
    // Non-fatal in sandboxed/iframe contexts
  }
}
