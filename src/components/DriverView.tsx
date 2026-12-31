import { type ChangeEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Clock,
  Crosshair,
  Lock,
  MapPin,
  Navigation,
  Power,
  RefreshCw,
  Search,
  Upload,
  Volume2,
  XCircle,
} from 'lucide-react';
import { RealIcon } from './RealIcon';
import {
  ADMIN_CONTACT_PHONE,
  DEFAULT_CAR_PHOTO,
  DEFAULT_DRIVER_PHOTO,
  NAKONDE_CENTER,
  NAKONDE_KEYWORDS,
  VEHICLE_CATEGORY_IMAGES,
  applyPromoDiscount,
  compressImageToDataUrl,
  findNearestNakondePlace,
  formatSubscriptionCountdown,
  formatVehicleTypeLabel,
  getCategoriesForVehicleType,
  getDefaultRideCategoryForVehicleType,
  getDriverRideTierInfo,
  getSubscriptionAmountZmw,
  haversineKm,
  isSubscriptionCurrentlyActive,
  formatPromoCodeWithBX,
  resolveDriverRideCategory,
  sanitizePromoCode,
  searchNakondePlaces,
} from '../data/nakondePlaces';
import { OperationType, db, handleFirestoreError } from '../firebase';
import type {
  AppConfig,
  DriverProfile,
  LatLngLiteral,
  PricingSettings,
  PromoCodePublic,
  RideCategory,
  RideRecord,
  RouteMetrics,
  SubscriptionPlan,
  SubscriptionRecord,
  VehicleType,
} from '../types';
import { DriverAcceptanceControlPanel } from './DriverAcceptanceControlPanel';
import { NakondeMap } from './NakondeMap';
import { SubscriptionCalendar } from './SubscriptionCalendar';
import { GpsPermissionPrompt } from './GpsPermissionPrompt';
import { submitMissingLocationRequest } from '../utils/locationRequests';
import {
  completeRideDirectlyInFirestore,
  syncDriverAvailabilityDirectly,
} from '../utils/clientRideBooking';
import {
  type PhoneLocationFix,
  type PhoneLocationPermissionState,
  analyzeLocationFixQuality,
  captureImmediatePhonePosition,
  checkPhoneLocationPermission,
  clearIncomingPageLocationCommand,
  computeBearingDegrees,
  createPhoneLocationFix,
  enrichFixWithRealPlaceName,
  isValidGeoCoord,
  normalizeGeoCoord,
  parseIncomingPageLocationCommand,
  reverseGeocodeCoords,
  startWhatsAppStylePhoneGps,
} from '../utils/phoneLocation';
import {
  clearDriverLocationOnBackend,
  publishDriverLocationToBackend,
} from '../utils/driverLocationStream';
import { subscribeToGpsPermissionChanges } from '../utils/liveGpsTracker';
import {
  broadcastLocalRideLocked,
  isRideLockedByOtherDriver,
  subscribeToRideLockEvents,
  useLiveDriverPool,
} from '../utils/liveDriverPool';
import { computeGeodeticDistanceMeters } from '../utils/geodetic';
import {
  requestDeviceOrientationAccess,
  startDeviceOrientationTracker,
} from '../utils/deviceOrientationTracker';
import {
  type DriverBackgroundStatus,
  disableDriverBackgroundStandby,
  emitDriverAudioEvent,
  enableDriverBackgroundStandby,
  getDriverBackgroundStatus,
  primeDriverAudioChannel,
  setDriverAudioChannelOnline,
  subscribeDriverBackgroundStatus,
  testDriverBackgroundRing,
} from '../utils/driverAudioChannel';
import { PICKUP_ZONE_RADIUS_METERS } from '../utils/passengerAlertChannel';
import {
  claimRideAtomically,
  clearRideRecoverySnapshot,
  commitRideTransitionResilient,
  computeFinalizedTripFare,
  evaluateDriverSubscriptionLock,
  fetchActiveRideForReconnection,
  isActiveTrackingStatus,
  isDropoffPhaseStatus,
  isPickupPhaseStatus,
  isPreAcceptanceStatus,
  loadRideRecoverySnapshot,
  purgeQueuedTransitionsForRide,
  saveRideRecoverySnapshot,
} from '../utils/rideStateEngine';
import {
  clearActiveRideBrowserStorage,
  computeSafeDriveMetrics,
  computeSafePassengerProximity,
  extractRidePointCoord,
  hasDriverHandledOffer,
  hasDriverNotifiedOffer,
  isRidePermanentlyCancelled,
  markDriverHandledOffer,
  markDriverNotifiedOffer,
  markRidePermanentlyCancelled,
  recordActiveRideSession,
  resolveFirstSafeCoord,
  resolveSafeCoordOrFallback,
  safeFormatCoords,
  safeFormatNumber,
  subscribeToRideCancellationEvents,
  terminateRidePermanently,
} from '../utils/rideSessionManager';
import { stopVoiceNavigation, unlockVoiceNavigationAudio } from '../utils/voiceNavigation';

interface DriverViewProps {
  user: User | null;
  pricing: PricingSettings;
  appConfig: AppConfig;
  focusedRideId?: string | null;
  onFocusedRideConsumed?: () => void;
  onRequireAuth: () => void;
  onSubscriptionRequested?: (sub: SubscriptionRecord) => void;
  onReturnHome?: () => void;
}

type DriverTab = 'dispatch' | 'subscription';

function resolveFirstValidCoord(
  ...candidates: Array<Partial<LatLngLiteral> | null | undefined>
): LatLngLiteral | null {
  return resolveFirstSafeCoord(...candidates);
}

function formatSafeCoordPair(
  coord?: Partial<LatLngLiteral> | null,
  digits = 4
): string {
  const formatted = safeFormatCoords(coord, digits);
  return formatted === 'Waiting for GPS...' ? 'Location pending' : formatted;
}

export function DriverView({
  user,
  pricing,
  appConfig,
  focusedRideId,
  onFocusedRideConsumed,
  onRequireAuth,
  onSubscriptionRequested,
  onReturnHome,
}: DriverViewProps) {
  const [driver, setDriver] = useState<DriverProfile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [activeTab, setActiveTab] = useState<DriverTab>('dispatch');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const driverMapSectionRef = useRef<HTMLDivElement | null>(null);
  const incomingOfferCardRef = useRef<HTMLDivElement | null>(null);

  // Signup / Vehicle state
  const [vehicleType, setVehicleType] = useState<VehicleType>(() =>
    appConfig.motorcyclesEnabled ? 'motorcycle' : 'car'
  );
  const [rideCategory, setRideCategory] = useState<RideCategory>(() =>
    appConfig.motorcyclesEnabled ? 'moto_budget' : 'car_comfort'
  );
  const [savingRideTier, setSavingRideTier] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [nrc, setNrc] = useState('');
  const [licenseNumber, setLicenseNumber] = useState('');
  const [carModel, setCarModel] = useState('');
  const [carPlate, setCarPlate] = useState('');
  const [momoNumber, setMomoNumber] = useState('');
  const [carPhoto, setCarPhoto] = useState(DEFAULT_CAR_PHOTO);
  const [driverPhoto, setDriverPhoto] = useState(DEFAULT_DRIVER_PHOTO);
  const [referralPromoInput, setReferralPromoInput] = useState('');
  const [verifiedReferralPromo, setVerifiedReferralPromo] = useState<PromoCodePublic | null>(null);
  const [promoVerifyMsg, setPromoVerifyMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [promoVerifyBusy, setPromoVerifyBusy] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Continuous UI-independent Online Fleet Pool (Motorbikes, Taxis, Ride Trucks) & Driver Trips/Subscriptions
  const liveDriverPool = useLiveDriverPool(user?.uid);
  const liveOnlineFleetDrivers = liveDriverPool.allOnlineDrivers;
  const liveBackendLocations = liveDriverPool.liveBackendLocations;
  const [driverTrips, setDriverTrips] = useState<RideRecord[]>([]);
  const [subscriptions, setSubscriptions] = useState<SubscriptionRecord[]>([]);

  // Driver Live GPS Sync + Nakonde Keyword Lookup
  const [gpsNotice, setGpsNotice] = useState<string>('Checking phone GPS...');
  const [gpsStatus, setGpsStatus] = useState<'scanning' | 'active' | 'off'>('off');
  const [gpsAccuracyMeters, setGpsAccuracyMeters] = useState<number | null>(null);
  const [latestPhoneFix, setLatestPhoneFix] = useState<PhoneLocationFix | null>(null);
  const [liveDriverCoords, setLiveDriverCoords] = useState<LatLngLiteral | null>(null);
  const [driverIsMoving, setDriverIsMoving] = useState(false);
  const [driverSpeedKmh, setDriverSpeedKmh] = useState(0);
  const [driverHeading, setDriverHeading] = useState<number | null>(null);
  const [driverRotationDeg, setDriverRotationDeg] = useState<number | null>(null);
  const [liveTrackingLocked, setLiveTrackingLocked] = useState(false);
  const [gpsFailureReason, setGpsFailureReason] = useState<string | null>(null);
  const [gpsPermissionState, setGpsPermissionState] =
    useState<PhoneLocationPermissionState>('prompt');
  const [dismissedGpsPrompt, setDismissedGpsPrompt] = useState(false);
  const [keywordQuery, setKeywordQuery] = useState('');
  const [standMissingNotice, setStandMissingNotice] = useState<string | null>(null);
  const [scanningGps, setScanningGps] = useState(false);
  const [bgStandbyStatus, setBgStandbyStatus] = useState<DriverBackgroundStatus>(() =>
    getDriverBackgroundStatus()
  );
  const [bgActionBusy, setBgActionBusy] = useState(false);

  // Incoming Ride Offer & Active Trip Control Panel State
  const [incomingOffer, setIncomingOffer] = useState<RideRecord | null>(null);
  const [activeTripRouteMetrics, setActiveTripRouteMetrics] = useState<RouteMetrics | null>(null);
  const [tripActionBusy, setTripActionBusy] = useState(false);
  const [tripNotice, setTripNotice] = useState<string | null>(null);
  const [navAutoStartSignal, setNavAutoStartSignal] = useState(0);
  const [paymentPendingRide, setPaymentPendingRide] = useState<RideRecord | null>(null);
  const [liveActiveDriverRide, setLiveActiveDriverRide] = useState<RideRecord | null>(null);
  const [activeDriverRideHydrated, setActiveDriverRideHydrated] = useState(false);
  const [recoveredActiveRide, setRecoveredActiveRide] = useState<RideRecord | null>(null);
  const [driverTripsHydrated, setDriverTripsHydrated] = useState(false);

  useEffect(() => {
    return subscribeDriverBackgroundStatus(setBgStandbyStatus);
  }, []);

  // Subscription plan request state (Admin directly activates driver & starts countdown)
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan>('weekly');
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);
  const [paymentStatusMsg, setPaymentStatusMsg] = useState<string | null>(null);

  const autoExpireTriggeredRef = useRef(false);
  const prevGpsRef = useRef<{ lat: number; lng: number; timeMs: number } | null>(null);
  const lastWrittenHeadingRef = useRef<number>(0);
  const lastRideDocGpsSyncRef = useRef<{ rideId: string; lat: number; lng: number; ts: number }>({
    rideId: '',
    lat: 0,
    lng: 0,
    ts: 0,
  });
  const latestDriverTelemetryRef = useRef<{
    lat: number;
    lng: number;
    heading: number;
    speedKmh: number;
    isMoving: boolean;
  } | null>(null);
  const driverRotationDegRef = useRef<number | null>(null);
  const localDriverGpsTimestampRef = useRef<number>(0);
  const latestPhoneFixRef = useRef<PhoneLocationFix | null>(null);
  const stopDriverGpsRef = useRef<(() => void) | null>(null);
  const scanDriverGpsRef = useRef<((isUserClick?: boolean) => void) | null>(null);
  const driverRef = useRef<DriverProfile | null>(null);
  const driverMetaRef = useRef<{ isOnline: boolean; subActive: boolean }>({
    isOnline: false,
    subActive: false,
  });
  const controlPanelSectionRef = useRef<HTMLDivElement | null>(null);
  const prevActiveRideIdRef = useRef<string | null>(null);
  const tripTraveledMetersRef = useRef<number>(0);
  const lastTripGpsRef = useRef<{ rideId: string; coord: LatLngLiteral; ts: number } | null>(null);
  const lastSyncedEtaRef = useRef<{ rideId: string; etaMins: number; ts: number }>({
    rideId: '',
    etaMins: 0,
    ts: 0,
  });

  // Authoritative Reconnection Recovery:
  // Restore exact mid-ride state & traveled distance immediately on app restart, and upon
  // reconnecting ('online' / foreground 'visibilitychange'), immediately fetch the live
  // active ride from Firestore rather than defaulting to the idle state.
  useEffect(() => {
    if (!user?.uid) {
      setRecoveredActiveRide(null);
      return;
    }
    const snap = loadRideRecoverySnapshot('driver', user.uid);
    if (snap?.ride && isActiveTrackingStatus(snap.ride.status)) {
      setRecoveredActiveRide(snap.ride);
      if (snap.telemetry && typeof snap.telemetry.traveledMeters === 'number') {
        tripTraveledMetersRef.current = Math.max(0, snap.telemetry.traveledMeters);
      }
    }

    const restoreDriverRideFromServer = async () => {
      const res = await fetchActiveRideForReconnection('driver', user.uid);
      if (res.ride && isActiveTrackingStatus(res.ride.status) && !isRidePermanentlyCancelled(res.ride.id)) {
        setRecoveredActiveRide(res.ride);
        setDriverTrips((prev) => {
          const exists = prev.some((r) => r.id === res.ride!.id);
          return exists
            ? prev.map((r) => (r.id === res.ride!.id ? res.ride! : r))
            : [res.ride!, ...prev];
        });
      }
    };

    void restoreDriverRideFromServer();
    const onOnline = () => {
      void restoreDriverRideFromServer();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void restoreDriverRideFromServer();
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [user?.uid]);

  // Live 1-second clock
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Load driver profile
  useEffect(() => {
    if (!user) {
      setDriver(null);
      setLoadingProfile(false);
      return;
    }
    setLoadingProfile(true);
    const unsub = onSnapshot(
      doc(db, 'drivers', user.uid),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as DriverProfile;
          setDriver(data);
          setVehicleType(data.vehicleType || 'car');
          setRideCategory(resolveDriverRideCategory(data));
          setName((prev) => prev || data.name);
          setPhone((prev) => prev || data.phone);
          setNrc((prev) => prev || data.nrc);
          setLicenseNumber((prev) => prev || data.licenseNumber);
          setCarModel((prev) => prev || data.carModel);
          setCarPlate((prev) => prev || data.carPlate);
          setMomoNumber((prev) => prev || data.momoNumber);
          setCarPhoto(data.carPhoto || DEFAULT_CAR_PHOTO);
          setDriverPhoto(data.driverPhoto || DEFAULT_DRIVER_PHOTO);
        } else {
          setDriver(null);
          setName(user.displayName || '');
          setDriverPhoto(user.photoURL || DEFAULT_DRIVER_PHOTO);
        }
        setLoadingProfile(false);
      },
      (err) => {
        setLoadingProfile(false);
        handleFirestoreError(err, OperationType.GET, `drivers/${user.uid}`);
      }
    );
    return unsub;
  }, [user]);

  // Listen to driver's subscriptions
  useEffect(() => {
    if (!user) {
      setSubscriptions([]);
      return;
    }
    const q = query(
      collection(db, 'subscriptions'),
      where('driverId', '==', user.uid),
      limit(25)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<SubscriptionRecord, 'id'>),
          }))
          .sort((a, b) => {
            const aTs =
              typeof (a.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                ? (a.createdAt as { toMillis: () => number }).toMillis()
                : a.startDate || 0;
            const bTs =
              typeof (b.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                ? (b.createdAt as { toMillis: () => number }).toMillis()
                : b.startDate || 0;
            return bTs - aTs;
          });
        setSubscriptions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'subscriptions')
    );
    return unsub;
  }, [user]);

  // AUTOMATIC SUBSCRIPTION EXPIRY & ACCESS BLOCK (Weekly 7d or Monthly 30d)
  useEffect(() => {
    if (!user || !driver) return;
    if (
      driver.subscriptionStatus === 'active' &&
      driver.subscriptionEndDate > 0 &&
      nowMs >= driver.subscriptionEndDate &&
      !autoExpireTriggeredRef.current
    ) {
      autoExpireTriggeredRef.current = true;
      const batch = writeBatch(db);
      batch.update(doc(db, 'drivers', user.uid), {
        status: 'blocked',
        subscriptionStatus: 'expired',
        isOnline: false,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        status: 'blocked',
        subscriptionStatus: 'expired',
        isOnline: false,
        updatedAt: serverTimestamp(),
      });
      const activeSubs = subscriptions.filter((s) => s.status === 'active');
      for (const activeSub of activeSubs) {
        batch.update(doc(db, 'subscriptions', activeSub.id), {
          status: 'expired',
          updatedAt: serverTimestamp(),
        });
      }
      batch.commit().catch((err) => {
        autoExpireTriggeredRef.current = false;
        handleFirestoreError(err, OperationType.WRITE, `drivers/${user.uid}`);
      });
    } else if (driver.subscriptionStatus === 'active' && driver.subscriptionEndDate > nowMs) {
      autoExpireTriggeredRef.current = false;
    }
  }, [user, driver, nowMs, subscriptions]);

  const subActive = driver
    ? isSubscriptionCurrentlyActive(driver.subscriptionStatus, driver.subscriptionEndDate, nowMs)
    : false;

  const driverUid = driver?.uid ?? null;
  const driverStatus = driver?.status ?? null;
  const driverIsOnline = Boolean(driver?.isOnline);

  // Keep the decoupled background voiceover & audio channel armed while the approved driver is ONLINE.
  const driverAudioChannelShouldBeOnline = Boolean(
    user && driverStatus === 'active' && driverIsOnline && subActive
  );
  useEffect(() => {
    setDriverAudioChannelOnline(driverAudioChannelShouldBeOnline);
    return () => {
      setDriverAudioChannelOnline(false);
    };
  }, [driverAudioChannelShouldBeOnline]);

  // Dedicated lightweight listener for the driver's live active ride (never crowded out by >200 historical trips)
  useEffect(() => {
    if (!user?.uid || !driverUid) {
      setLiveActiveDriverRide(null);
      setActiveDriverRideHydrated(false);
      return;
    }
    const q = query(
      collection(db, 'rides'),
      where('driverId', '==', user.uid),
      limit(50)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        if (
          snap.empty &&
          snap.metadata.fromCache &&
          typeof navigator !== 'undefined' &&
          navigator.onLine === false
        ) {
          return;
        }
        const activeList = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<RideRecord, 'id'>),
          }))
          .filter((r) => isActiveTrackingStatus(r.status) && !isRidePermanentlyCancelled(r.id))
          .sort((a, b) => {
            const aTime = a.pickedUpAt || a.assignedAt || a.offerExpiresAt || 0;
            const bTime = b.pickedUpAt || b.assignedAt || b.offerExpiresAt || 0;
            return bTime - aTime;
          });
        setLiveActiveDriverRide(activeList[0] ?? null);
        setActiveDriverRideHydrated(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'rides')
    );
    return unsub;
  }, [user?.uid, driverUid]);

  // Synchronous cancellation sync: immediately clear all cached/active driver ride state when cancelled
  useEffect(() => {
    return subscribeToRideCancellationEvents((cancelledRideId) => {
      setLiveActiveDriverRide((curr) => (curr?.id === cancelledRideId ? null : curr));
      setRecoveredActiveRide((curr) => (curr?.id === cancelledRideId ? null : curr));
      setIncomingOffer((curr) => (curr?.id === cancelledRideId ? null : curr));
      if (prevActiveRideIdRef.current === cancelledRideId) {
        prevActiveRideIdRef.current = null;
        setActiveTripRouteMetrics(null);
      }
    });
  }, []);

  // Read-only trip history listener for syncing historical rating average & completed count
  useEffect(() => {
    if (!user || !driverUid) {
      setDriverTrips([]);
      return;
    }
    const q = query(
      collection(db, 'rides'),
      where('driverId', '==', user.uid),
      limit(200)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        if (
          snap.empty &&
          snap.metadata.fromCache &&
          typeof navigator !== 'undefined' &&
          navigator.onLine === false
        ) {
          return;
        }
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<RideRecord, 'id'>),
        }));
        setDriverTrips(list);
        setDriverTripsHydrated(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'rides')
    );
    return unsub;
  }, [user, driverUid]);

  // Active assigned/accepted/en-route/in-progress ride derived cleanly from dedicated live listener,
  // falling back to optimistic/recovered ride while Firestore snapshot syncs
  const activeRide = useMemo<RideRecord | null>(() => {
    if (
      liveActiveDriverRide &&
      isActiveTrackingStatus(liveActiveDriverRide.status) &&
      !isRidePermanentlyCancelled(liveActiveDriverRide.id)
    ) {
      return liveActiveDriverRide;
    }
    const candidates = driverTrips.filter(
      (r) => isActiveTrackingStatus(r.status) && !isRidePermanentlyCancelled(r.id)
    );
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const aTime = a.pickedUpAt || a.assignedAt || a.offerExpiresAt || 0;
        const bTime = b.pickedUpAt || b.assignedAt || b.offerExpiresAt || 0;
        return bTime - aTime;
      });
      return candidates[0];
    }
    if (
      recoveredActiveRide &&
      isActiveTrackingStatus(recoveredActiveRide.status) &&
      !isRidePermanentlyCancelled(recoveredActiveRide.id) &&
      (!activeDriverRideHydrated || !driverTripsHydrated)
    ) {
      return recoveredActiveRide;
    }
    return null;
  }, [
    liveActiveDriverRide,
    driverTrips,
    activeDriverRideHydrated,
    driverTripsHydrated,
    recoveredActiveRide,
  ]);

  const activeRideId = activeRide?.id ?? null;

  // Persist exact active ride state & handle remote passenger cancellation or completion cleanly
  useEffect(() => {
    const prevId = prevActiveRideIdRef.current;
    if (activeRide) {
      prevActiveRideIdRef.current = activeRide.id;
      recordActiveRideSession(activeRide.id, 'driver');
      if (user?.uid) {
        saveRideRecoverySnapshot('driver', user.uid, activeRide, {
          traveledMeters: tripTraveledMetersRef.current,
          lastGpsCoord: lastTripGpsRef.current?.coord ?? null,
        });
      }
      if (activeDriverRideHydrated && driverTripsHydrated && recoveredActiveRide) {
        setRecoveredActiveRide(null);
      }
      markDriverHandledOffer(activeRide.id);
      setIncomingOffer(null);
      emitDriverAudioEvent({ type: 'silence_offer', rideId: activeRide.id });
      return;
    }

    if (activeDriverRideHydrated && driverTripsHydrated && recoveredActiveRide) {
      setRecoveredActiveRide(null);
      if (user?.uid) clearRideRecoverySnapshot('driver', user.uid);
    }

    const finalizeDriverRemoteCancel = (cancelledId: string) => {
      markRidePermanentlyCancelled(cancelledId);
      clearActiveRideBrowserStorage();
      setLiveTrackingLocked(false);
      emitDriverAudioEvent({ type: 'stop_all' });
      stopVoiceNavigation();
      setTripNotice('Ride cancelled. Navigation halted and status reverted to Available.');
      if (user) {
        void syncDriverAvailabilityDirectly(user.uid, 'available');
      }
      onReturnHome?.();
    };

    const finalizeDriverRemoteComplete = (completedRide: RideRecord) => {
      clearActiveRideBrowserStorage();
      setLiveTrackingLocked(false);
      emitDriverAudioEvent({ type: 'stop_all' });
      stopVoiceNavigation();
      if (!completedRide.paidMarkedByDriver) {
        setPaymentPendingRide(completedRide);
      }
      setTripNotice('Ride marked completed / arrived! Navigation halted and status reverted to Available.');
      if (user) {
        void syncDriverAvailabilityDirectly(user.uid, 'available');
      }
    };

    if (prevId && !activeRide) {
      prevActiveRideIdRef.current = null;
      tripTraveledMetersRef.current = 0;
      lastTripGpsRef.current = null;
      setActiveTripRouteMetrics(null);
      if (user?.uid) clearRideRecoverySnapshot('driver', user.uid);
      const prevTrip = driverTrips.find((t) => t.id === prevId);
      if (prevTrip && prevTrip.status === 'cancelled') {
        finalizeDriverRemoteCancel(prevId);
      } else if (prevTrip && prevTrip.status === 'completed') {
        finalizeDriverRemoteComplete(prevTrip);
      } else if (!isRidePermanentlyCancelled(prevId)) {
        // Authoritative check in case the ride fell outside driverTrips or was cancelled/completed remotely
        void getDoc(doc(db, 'rides', prevId))
          .then((snap) => {
            if (!snap.exists()) {
              finalizeDriverRemoteCancel(prevId);
              return;
            }
            const latest = { id: snap.id, ...snap.data() } as RideRecord;
            if (latest.status === 'completed') {
              finalizeDriverRemoteComplete(latest);
            } else if (latest.status === 'cancelled' || latest.driverId !== user?.uid) {
              finalizeDriverRemoteCancel(prevId);
            }
          })
          .catch(() => {
            clearActiveRideBrowserStorage();
          });
      }
    } else if (
      activeDriverRideHydrated &&
      driverTripsHydrated &&
      !activeRide &&
      user &&
      driver &&
      (driver.isBusy === true || driver.dispatchStatus === 'in_transit')
    ) {
      // Self-heal stale 'in_transit' status when no active trip exists after reconnect/cancellation
      const releasePayload = {
        isBusy: false,
        dispatchStatus: 'available' as const,
        updatedAt: serverTimestamp(),
      };
      void Promise.allSettled([
        updateDoc(doc(db, 'drivers', user.uid), releasePayload),
        updateDoc(doc(db, 'drivers_public', user.uid), releasePayload),
      ]);
    }
  }, [
    activeRide,
    activeDriverRideHydrated,
    driver,
    driverTrips,
    driverTripsHydrated,
    recoveredActiveRide,
    user,
    onReturnHome,
  ]);

  // Real-time Firestore Listeners for Incoming 'pending' Ride Documents
  // Watches both targeted pending/offered requests and open unassigned 'pending' ride documents,
  // immediately updating the Driver UI while dropping locked/claimed/cancelled rides.
  useEffect(() => {
    if (!user || driverStatus !== 'active' || !driverIsOnline || !subActive || activeRideId) {
      setIncomingOffer(null);
      emitDriverAudioEvent({ type: 'silence_offer' });
      return;
    }

    const targetedPendingQuery = query(
      collection(db, 'rides'),
      where('currentOfferDriverId', '==', user.uid),
      limit(20)
    );

    const openPendingQuery = query(
      collection(db, 'rides'),
      where('status', '==', 'pending'),
      limit(30)
    );

    const targetedOffersMap = new Map<string, RideRecord>();
    const openPendingMap = new Map<string, RideRecord>();

    const getRideCreatedMillis = (ride: RideRecord): number => {
      const ts = ride.createdAt as { toMillis?: () => number } | number | undefined;
      if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
      if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
      return 0;
    };

    const reconcilePendingRequests = () => {
      const now = Date.now();
      const myVehicleType = driverRef.current?.vehicleType || 'car';
      const combined = new Map<string, RideRecord>();

      openPendingMap.forEach((ride, id) => {
        combined.set(id, ride);
      });
      // Targeted offers take precedence if a doc exists in both snapshots
      targetedOffersMap.forEach((ride, id) => {
        combined.set(id, ride);
      });

      const validOffers: RideRecord[] = [];
      combined.forEach((offer) => {
        if (
          !isPreAcceptanceStatus(offer.status) ||
          offer.customerId === user.uid ||
          offer.dispatchLocked === true ||
          (typeof offer.driverId === 'string' && offer.driverId.trim() !== '') ||
          isRideLockedByOtherDriver(offer.id, user.uid) ||
          isRidePermanentlyCancelled(offer.id) ||
          hasDriverHandledOffer(offer.id)
        ) {
          return;
        }
        const isTargetedToMe = offer.currentOfferDriverId === user.uid;
        const isTargetedToOtherActive =
          typeof offer.currentOfferDriverId === 'string' &&
          offer.currentOfferDriverId.trim() !== '' &&
          offer.currentOfferDriverId !== user.uid &&
          typeof offer.offerExpiresAt === 'number' &&
          offer.offerExpiresAt > now;
        if (isTargetedToOtherActive) {
          return;
        }
        if (!isTargetedToMe) {
          const reqVehicle = offer.requestedVehicleType;
          if (reqVehicle && reqVehicle !== 'any' && reqVehicle !== myVehicleType) {
            return;
          }
        }
        validOffers.push(offer);
      });

      if (validOffers.length === 0) {
        setIncomingOffer(null);
        emitDriverAudioEvent({ type: 'silence_offer' });
        return;
      }

      validOffers.sort((a, b) => {
        const aTargeted = a.currentOfferDriverId === user.uid ? 1 : 0;
        const bTargeted = b.currentOfferDriverId === user.uid ? 1 : 0;
        if (aTargeted !== bTargeted) return bTargeted - aTargeted;
        const aTime = Math.max(a.offerExpiresAt || 0, getRideCreatedMillis(a));
        const bTime = Math.max(b.offerExpiresAt || 0, getRideCreatedMillis(b));
        return bTime - aTime;
      });

      const freshOffer = validOffers[0];
      setIncomingOffer(freshOffer);

      const alreadyNotifiedRemote =
        Array.isArray(freshOffer.notifiedDriverIds) && freshOffer.notifiedDriverIds.includes(user.uid);

      if (!hasDriverNotifiedOffer(freshOffer.id) && !alreadyNotifiedRemote) {
        markDriverNotifiedOffer(freshOffer.id);
        emitDriverAudioEvent({
          type: 'incoming_offer',
          rideId: freshOffer.id,
          customerName: freshOffer.customerName,
          priceZmw: freshOffer.priceZmw,
          pickupName: freshOffer.pickupName,
          dropoffName: freshOffer.dropoffName,
          customerPhoto: freshOffer.customerPhoto,
          onNotificationOpen: () => {
            setActiveTab('dispatch');
          },
        });

        const prevNotified = Array.isArray(freshOffer.notifiedDriverIds)
          ? freshOffer.notifiedDriverIds
          : [];
        const nextNotified = prevNotified.includes(user.uid)
          ? prevNotified
          : [...prevNotified, user.uid].slice(-20);

        void updateDoc(doc(db, 'rides', freshOffer.id), {
          notificationSent: true,
          notifiedDriverIds: nextNotified,
          updatedAt: serverTimestamp(),
        }).catch(() => {
          // Non-fatal: local one-shot lock already prevents replay
        });
      }
    };

    const unsubTargeted = onSnapshot(
      targetedPendingQuery,
      (snap) => {
        targetedOffersMap.clear();
        snap.forEach((docSnap) => {
          targetedOffersMap.set(docSnap.id, {
            id: docSnap.id,
            ...(docSnap.data() as Omit<RideRecord, 'id'>),
          });
        });
        reconcilePendingRequests();
      },
      (err) => {
        console.warn('Driver targeted pending ride listener warning:', err);
      }
    );

    const unsubOpen = onSnapshot(
      openPendingQuery,
      (snap) => {
        openPendingMap.clear();
        snap.forEach((docSnap) => {
          openPendingMap.set(docSnap.id, {
            id: docSnap.id,
            ...(docSnap.data() as Omit<RideRecord, 'id'>),
          });
        });
        reconcilePendingRequests();
      },
      (err) => {
        console.warn('Driver open pending ride listener warning:', err);
      }
    );

    return () => {
      unsubTargeted();
      unsubOpen();
    };
  }, [user, driverStatus, driverIsOnline, subActive, activeRideId]);

  // Real-time SSE ride_locked broadcast subscriber: immediately drops & silences any ride request
  // locked by another driver across all driver broadcast streams without waiting for Firestore lag.
  useEffect(() => {
    const uid = user?.uid;
    if (!uid) return;
    return subscribeToRideLockEvents((event) => {
      if (event.lockedByDriverId === uid) return;
      markDriverHandledOffer(event.rideId);
      setIncomingOffer((curr) => (curr && curr.id === event.rideId ? null : curr));
      emitDriverAudioEvent({ type: 'silence_offer', rideId: event.rideId });
    });
  }, [user?.uid]);

  // Direct Ride Loader when opening a booking notification (?rideId=... or SW OPEN_DRIVER_RIDE_OFFER)
  // Loads that EXACT ride document directly into the incoming offer / active trip screen with Accept/Decline actions.
  useEffect(() => {
    const targetId = typeof focusedRideId === 'string' ? focusedRideId.trim() : '';
    if (!targetId || !user?.uid) return;

    setActiveTab('dispatch');
    // Immediately silence the ringtone once the driver tapped the notification to inspect the ride
    emitDriverAudioEvent({ type: 'silence_offer', rideId: targetId });

    const unsub = onSnapshot(
      doc(db, 'rides', targetId),
      (snap) => {
        if (!snap.exists()) {
          setTripNotice('That ride request was cancelled by the passenger before acceptance.');
          setIncomingOffer((prev) => (prev?.id === targetId ? null : prev));
          onFocusedRideConsumed?.();
          return;
        }

        const rideDoc: RideRecord = {
          id: snap.id,
          ...(snap.data() as Omit<RideRecord, 'id'>),
        };

        // Already assigned/accepted/in-progress by this driver -> focus active control panel & consume deep link
        if (rideDoc.driverId === user.uid && isActiveTrackingStatus(rideDoc.status)) {
          setIncomingOffer(null);
          onFocusedRideConsumed?.();
          return;
        }

        // Terminal, locked, or taken by another driver
        if (
          rideDoc.status === 'cancelled' ||
          rideDoc.status === 'completed' ||
          rideDoc.dispatchLocked === true ||
          isRidePermanentlyCancelled(rideDoc.id) ||
          (rideDoc.driverId && rideDoc.driverId !== user.uid)
        ) {
          markDriverHandledOffer(rideDoc.id);
          setIncomingOffer((prev) => (prev?.id === targetId ? null : prev));
          setTripNotice(
            rideDoc.status === 'cancelled'
              ? 'This ride request was cancelled by the passenger.'
              : 'This ride request was already assigned to another driver.'
          );
          onFocusedRideConsumed?.();
          return;
        }

        // Still offered/pending to this driver -> load it directly into the incoming offer screen
        const now = Date.now();
        const isExpired =
          typeof rideDoc.offerExpiresAt === 'number' &&
          rideDoc.offerExpiresAt > 0 &&
          rideDoc.offerExpiresAt <= now;

        if (
          (rideDoc.status === 'offered' || rideDoc.status === 'pending') &&
          !rideDoc.dispatchLocked &&
          (!rideDoc.currentOfferDriverId || rideDoc.currentOfferDriverId === user.uid) &&
          !isExpired &&
          !hasDriverHandledOffer(rideDoc.id)
        ) {
          markDriverNotifiedOffer(rideDoc.id);
          setIncomingOffer(rideDoc);
          window.setTimeout(() => {
            incomingOfferCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 120);
          return;
        }

        if (isExpired) {
          markDriverHandledOffer(rideDoc.id);
          setIncomingOffer((prev) => (prev?.id === targetId ? null : prev));
          setTripNotice('This ride request expired before acceptance.');
          onFocusedRideConsumed?.();
        }
      },
      () => {
        onFocusedRideConsumed?.();
      }
    );

    return unsub;
  }, [focusedRideId, user?.uid, onFocusedRideConsumed]);

  // Permanently lock out an incoming offer the moment its countdown expires
  useEffect(() => {
    if (!incomingOffer) return;
    if (
      typeof incomingOffer.offerExpiresAt === 'number' &&
      incomingOffer.offerExpiresAt > 0 &&
      nowMs >= incomingOffer.offerExpiresAt
    ) {
      markDriverHandledOffer(incomingOffer.id);
      emitDriverAudioEvent({ type: 'silence_offer', rideId: incomingOffer.id });
      setIncomingOffer(null);
    }
  }, [incomingOffer, nowMs]);

  // Sync live recalculated Blue Pickup route ETA & distance to Firestore so Customer stays in sync
  useEffect(() => {
    const rideId = activeRide?.id;
    const uid = user?.uid;
    if (
      !uid ||
      !rideId ||
      activeRide?.driverId !== uid ||
      !isPickupPhaseStatus(activeRide?.status) ||
      !activeTripRouteMetrics
    ) {
      return;
    }

    const driverCoord = resolveFirstSafeCoord(
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    const pickupCoord = extractRidePointCoord(activeRide, 'pickup');
    if (!driverCoord && !pickupCoord) return;

    const metrics = computeSafeDriveMetrics(
      driverCoord,
      pickupCoord,
      activeTripRouteMetrics,
      driver?.vehicleType,
      { allowZeroPickupEta: true, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
    );

    const now = Date.now();
    const prevSync = lastSyncedEtaRef.current;
    const sameRide = prevSync?.rideId === rideId;
    const elapsedMs = now - (prevSync?.ts ?? 0);
    const currentRemoteEta =
      typeof activeRide?.pickupEtaMins === 'number' && Number.isFinite(activeRide.pickupEtaMins)
        ? Math.round(activeRide.pickupEtaMins)
        : 0;

    if (sameRide && elapsedMs < 8_000) return;
    if (sameRide && Math.abs(metrics.etaMins - currentRemoteEta) < 1 && elapsedMs < 25_000) return;

    lastSyncedEtaRef.current = { rideId, etaMins: metrics.etaMins, ts: now };

    void updateDoc(doc(db, 'rides', rideId), {
      pickupEtaMins: metrics.etaMins,
      pickupDistanceKm: metrics.distanceKm,
      updatedAt: serverTimestamp(),
    }).catch(() => {
      // Non-fatal periodic ETA sync
    });
  }, [user, activeRide, activeTripRouteMetrics, liveDriverCoords, driver]);

  // Keep latest driver GPS fix/heading/speed in a ref so the 5-second sync interval
  // always publishes fresh coordinates without firing continuous per-tick Firestore writes.
  useEffect(() => {
    const coord = resolveFirstSafeCoord(
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    if (!coord) return;
    const rawHeading = driverHeading ?? driver?.heading ?? 0;
    const safeHeading = Number.isFinite(rawHeading) ? ((rawHeading % 360) + 360) % 360 : 0;
    const rawSpeed = driverSpeedKmh || driver?.speedKmh || 0;
    const safeSpeed = Number.isFinite(rawSpeed)
      ? Math.min(200, Math.max(0, Number(rawSpeed.toFixed(1))))
      : 0;
    latestDriverTelemetryRef.current = {
      lat: coord.lat,
      lng: coord.lng,
      heading: safeHeading,
      speedKmh: safeSpeed,
      isMoving: driverIsMoving,
    };
  }, [
    liveDriverCoords,
    driverHeading,
    driverSpeedKmh,
    driverIsMoving,
    driver?.lat,
    driver?.lng,
    driver?.heading,
    driver?.speedKmh,
  ]);

  // 5-Second Driver GPS Sync to Active Ride Document (`rides/{rideId}`):
  // Writes driver coordinates directly to Firestore strictly every 5 seconds (5000ms)
  // instead of continuously on every GPS position tick.
  useEffect(() => {
    const rideId = activeRide?.id;
    const uid = user?.uid;
    if (
      !uid ||
      !rideId ||
      activeRide?.driverId !== uid ||
      !isActiveTrackingStatus(activeRide?.status)
    ) {
      return;
    }

    const DRIVER_RIDE_GPS_SYNC_INTERVAL_MS = 5000;

    const pushDriverGpsToRideDoc = () => {
      const telemetry = latestDriverTelemetryRef.current;
      const fallbackCoord = telemetry
        ? { lat: telemetry.lat, lng: telemetry.lng }
        : resolveFirstSafeCoord(latestPhoneFixRef.current, {
            lat: driverRef.current?.lat,
            lng: driverRef.current?.lng,
          });
      if (!fallbackCoord) return;

      const now = Date.now();
      const safeHeading = telemetry?.heading ?? 0;
      const safeSpeed = telemetry?.speedKmh ?? 0;

      lastRideDocGpsSyncRef.current = {
        rideId,
        lat: fallbackCoord.lat,
        lng: fallbackCoord.lng,
        ts: now,
      };

      void updateDoc(doc(db, 'rides', rideId), {
        driverLat: fallbackCoord.lat,
        driverLng: fallbackCoord.lng,
        driverHeading: safeHeading,
        driverSpeedKmh: safeSpeed,
        driverLocationUpdatedAt: now,
        updatedAt: serverTimestamp(),
      }).catch(() => {
        // Non-fatal 5-second GPS sync
      });
    };

    // Publish initial fix once when the ride becomes active, then sync strictly every 5 seconds
    if (lastRideDocGpsSyncRef.current.rideId !== rideId) {
      pushDriverGpsToRideDoc();
    }
    const intervalId = window.setInterval(pushDriverGpsToRideDoc, DRIVER_RIDE_GPS_SYNC_INTERVAL_MS);

    return () => window.clearInterval(intervalId);
  }, [user?.uid, activeRide?.id, activeRide?.driverId, activeRide?.status]);

  // Accumulate actual GPS distance traveled from pickup confirmation ('picked_up' & 'in_progress') for final fare calculation
  useEffect(() => {
    const rideId = activeRide?.id;
    if (!rideId || !isDropoffPhaseStatus(activeRide?.status)) return;
    const driverCoord = resolveFirstSafeCoord(
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    if (!driverCoord) return;

    const now = Date.now();
    const prev = lastTripGpsRef.current;
    if (!prev || prev.rideId !== rideId) {
      lastTripGpsRef.current = { rideId, coord: driverCoord, ts: now };
      return;
    }

    const deltaMeters = haversineKm(prev.coord, driverCoord) * 1000;
    const elapsedSec = Math.max(0.5, (now - prev.ts) / 1000);
    const impliedSpeedMps = deltaMeters / elapsedSec;
    // Ignore tiny GPS drift (< 6m) and impossible teleport spikes (> 55 m/s ~ 198 km/h)
    if (deltaMeters >= 6 && impliedSpeedMps <= 55) {
      tripTraveledMetersRef.current += deltaMeters;
      lastTripGpsRef.current = { rideId, coord: driverCoord, ts: now };
      if (user?.uid) {
        saveRideRecoverySnapshot('driver', user.uid, activeRide, {
          traveledMeters: tripTraveledMetersRef.current,
          lastGpsCoord: driverCoord,
        });
      }
    }
  }, [user?.uid, activeRide, liveDriverCoords, driver?.lat, driver?.lng]);

  // Lock driver UI to Dispatch HUD whenever an active pickup or drop-off ride is in progress
  useEffect(() => {
    if (activeRide && activeTab !== 'dispatch') {
      setActiveTab('dispatch');
    }
  }, [activeRide, activeTab]);

  // Automatic Pickup Zone Proximity Transition (0 mins ETA):
  // When the driver enters the designated 250m pickup zone during 'assigned'/'accepted', automatically
  // transition ride status to 'arriving' with pickupEtaMins: 0 so passenger's alert & sound fire immediately
  useEffect(() => {
    const rideId = activeRide?.id;
    const uid = user?.uid;
    if (
      !uid ||
      !rideId ||
      activeRide?.driverId !== uid ||
      (activeRide?.status !== 'active' &&
        activeRide?.status !== 'assigned' &&
        activeRide?.status !== 'accepted')
    ) {
      return;
    }
    const driverCoord = resolveFirstSafeCoord(
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    const pickupCoord = extractRidePointCoord(activeRide, 'pickup');
    if (!driverCoord || !pickupCoord) return;

    const distMeters = Math.round(computeGeodeticDistanceMeters(driverCoord, pickupCoord));
    if (distMeters > PICKUP_ZONE_RADIUS_METERS) return;

    void commitRideTransitionResilient(rideId, {
      status: 'arriving',
      passengerArrivalAlert: true,
      passengerArrivalAlertAt: Date.now(),
      pickupRouteMode: 'go_pick_customer',
      pickupEtaMins: 0,
      pickupDistanceKm: Number((distMeters / 1000).toFixed(2)),
    })
      .then(() => {
        setTripNotice(
          `Entered pickup zone (0 mins ETA · ~${distMeters} m from ${activeRide?.pickupName || 'passenger'}). High-priority alert sent to passenger!`
        );
      })
      .catch(() => {
        // Non-fatal proximity transition sync
      });
  }, [user?.uid, activeRide, liveDriverCoords, driver?.lat, driver?.lng]);

  // Sync live customer rating average & ride total back to driver profile for priority dispatch
  useEffect(() => {
    if (!user || !driver || driver.status !== 'active' || driverTrips.length === 0) return;
    const completed = driverTrips.filter((t) => t.status === 'completed');
    const rated = driverTrips.filter(
      (t) => (t.status === 'completed' || t.status === 'cancelled') && t.rating > 0
    );
    const totalRides = completed.length;
    const ratingCount = rated.length;
    const ratingAvg =
      ratingCount > 0
        ? Number(
            (
              rated.reduce((acc, r) => acc + (Number(r?.rating) || 0), 0) / ratingCount
            )?.toFixed(2) ?? 5
          )
        : 5;

    if (
      totalRides === driver.totalRides &&
      ratingCount === driver.ratingCount &&
      Math.abs(ratingAvg - driver.ratingAvg) < 0.01
    ) {
      return;
    }

    const batch = writeBatch(db);
    batch.update(doc(db, 'drivers', user.uid), {
      ratingAvg,
      ratingCount,
      totalRides,
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'drivers_public', user.uid), {
      displayName: driver.name,
      vehicleType: driver.vehicleType || 'car',
      carModel: driver.carModel,
      carPlate: driver.carPlate,
      carPhoto: driver.carPhoto,
      driverPhoto: driver.driverPhoto,
      ratingAvg,
      ratingCount,
      totalRides,
      updatedAt: serverTimestamp(),
    });
    batch.commit().catch(() => {});
  }, [user, driver, driverTrips]);

  const handleMoveDriverInNakonde = useCallback(
    async (coords: LatLngLiteral, labelOverride?: string) => {
      if (!user || !driver || driver.status !== 'active' || !isValidGeoCoord(coords)) {
        return;
      }
      const safeCoords = normalizeGeoCoord(coords);
      if (!safeCoords) return;
      setLiveDriverCoords(safeCoords);
      const nearest = findNearestNakondePlace(safeCoords);
      let areaLabel =
        (nearest?.distanceKm ?? Infinity) <= 8
          ? `Near ${nearest?.place?.name || 'Nakonde'}`
          : formatSafeCoordPair(safeCoords, 4);
      prevGpsRef.current = { lat: safeCoords.lat, lng: safeCoords.lng, timeMs: Date.now() };

      setGpsNotice(labelOverride || `Current Location · Parked & Ready: ${areaLabel}`);

      if (!labelOverride && (nearest?.distanceKm ?? Infinity) > 8) {
        void reverseGeocodeCoords(safeCoords.lat, safeCoords.lng).then((geo) => {
          if (geo?.shortName) {
            setGpsNotice(`Current Location · Parked & Ready: ${geo.shortName}`);
          }
        });
      }

      try {
        const batch = writeBatch(db);
        const safeOnline = Boolean(driver?.isOnline && subActive);
        batch.update(doc(db, 'drivers', user.uid), {
          isOnline: safeOnline,
          lat: safeCoords.lat,
          lng: safeCoords.lng,
          heading: 0,
          isMoving: false,
          speedKmh: 0,
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(db, 'drivers_public', user.uid), {
          isOnline: safeOnline,
          lat: safeCoords.lat,
          lng: safeCoords.lng,
          heading: 0,
          isMoving: false,
          speedKmh: 0,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
        if (safeOnline) {
          void publishDriverLocationToBackend({
            user,
            lat: safeCoords.lat,
            lng: safeCoords.lng,
            heading: 0,
            rotationDeg: driverRotationDegRef.current ?? 0,
            speedKmh: 0,
            accuracyMeters: null,
            isMoving: false,
            vehicleType: driver?.vehicleType || 'car',
            rideCategory: resolveDriverRideCategory(driver),
            displayName: driver?.name || 'Driver',
            photoUrl: driver?.driverPhoto || user.photoURL,
            carModel: driver?.carModel || 'Vehicle',
            carPlate: driver?.carPlate || '',
            source: 'gps',
          });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
      }
    },
    [user, driver, subActive]
  );

  // Automatically arm background phone ringing on first user gesture whenever the driver is online
  useEffect(() => {
    if (!driver?.isOnline || driver.status !== 'active' || !subActive) return;
    setDriverAudioChannelOnline(true);
    const armOnce = () => {
      primeDriverAudioChannel();
    };
    window.addEventListener('pointerdown', armOnce, { passive: true, once: true });
    window.addEventListener('touchstart', armOnce, { passive: true, once: true });
    return () => {
      window.removeEventListener('pointerdown', armOnce);
      window.removeEventListener('touchstart', armOnce);
    };
  }, [driver?.isOnline, driver?.status, subActive]);

  const handleMarkParkedStationary = async () => {
    if (!user?.uid || !driver || driver?.status !== 'active') return;
    const parkedCoord = resolveSafeCoordOrFallback(
      NAKONDE_CENTER,
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    prevGpsRef.current = { lat: parkedCoord.lat, lng: parkedCoord.lng, timeMs: Date.now() };
    const nearest = findNearestNakondePlace(parkedCoord);
    setGpsNotice(`Parked & Stationary: Near ${nearest?.place?.name || 'Nakonde'}`);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'drivers', user.uid), {
        isMoving: false,
        speedKmh: 0,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        isMoving: false,
        speedKmh: 0,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
    }
  };

  // Keep live driver snapshot & online/subscription flags accessible inside continuous GPS watch without restarts
  useEffect(() => {
    driverRef.current = driver;
    driverMetaRef.current = {
      isOnline: Boolean(driver?.isOnline),
      subActive,
    };
  }, [driver, subActive]);

  // Analyze & start continuous live phone GPS tracking for approved drivers.
  // Tracks movement smoothly in real time as long as the driver stays on the app;
  // prompts Turn-On Location / WhatsApp sync if phone Location is OFF.
  const scanDriverGps = useCallback(
    (isUserClick = false) => {
      const currentDriver = driverRef.current;
      if (!user || !currentDriver) return;
      if (!('geolocation' in navigator)) {
        const msg = 'This device does not support phone GPS. Sync your location via WhatsApp below.';
        setScanningGps(false);
        setGpsStatus('off');
        setGpsFailureReason(msg);
        setGpsNotice('Phone GPS unavailable · Enable device Location and tap Synchronize GPS');
        return;
      }
      if (isUserClick) {
        void requestDeviceOrientationAccess();
      }

      if (stopDriverGpsRef.current) {
        stopDriverGpsRef.current();
        stopDriverGpsRef.current = null;
      }

      setScanningGps(true);
      setGpsStatus('scanning');
      setGpsFailureReason(null);

      let firstFixDone = false;
      let watchCancelled = false;
      let writeInFlight = false;

      const rawStop = startWhatsAppStylePhoneGps({
        onFix: (fix) => {
          if (watchCancelled) return;
          const prevFix = latestPhoneFixRef.current;
          const analysis = analyzeLocationFixQuality(fix, prevFix);
          const labelEnriched = Boolean(prevFix && fix.label !== prevFix.label);

          if (firstFixDone && prevFix && !analysis.shouldAcceptUpdate && !labelEnriched) {
            return;
          }

          const safeFixCoord = normalizeGeoCoord(fix);
          if (!safeFixCoord) return;

          const now = Date.now();
          const isInitial = !firstFixDone;
          firstFixDone = true;
          latestPhoneFixRef.current = fix;

          setScanningGps(false);
          setGpsStatus('active');
          setGpsFailureReason(null);
          setGpsAccuracyMeters(fix?.accuracyMeters ?? null);
          setLatestPhoneFix(fix);
          setLiveDriverCoords(safeFixCoord);
          setLiveTrackingLocked(true);

          // Compute real bearing & speed so even slight right/left movements and rounding register live
          let speedKmh = 0;
          let computedBearing: number | null = null;
          const prevGps = prevGpsRef.current;
          const prevCoord = normalizeGeoCoord(prevGps);
          if (prevGps && prevCoord) {
            const elapsedHours = (now - (prevGps?.timeMs ?? now)) / 3600000;
            const movedKm = haversineKm(prevCoord, safeFixCoord);
            computedBearing = computeBearingDegrees(prevCoord, safeFixCoord);
            if (typeof fix?.speedMps === 'number' && Number.isFinite(fix.speedMps) && fix.speedMps >= 0) {
              speedKmh = fix.speedMps * 3.6;
            } else if (elapsedHours > 0) {
              speedKmh = movedKm > 0.002 ? movedKm / elapsedHours : 0;
            }
          } else if (typeof fix?.speedMps === 'number' && Number.isFinite(fix.speedMps) && fix.speedMps >= 0) {
            speedKmh = fix.speedMps * 3.6;
          }

          const clampedSpeed = Math.min(
            200,
            Math.max(0, Number((Number.isFinite(speedKmh) ? speedKmh : 0)?.toFixed(1) ?? 0))
          );
          const movingNow = clampedSpeed >= 1.5 || (!isInitial && (analysis?.movedMeters ?? 0) >= 2.5);
          const resolvedHeading =
            typeof fix?.heading === 'number' && Number.isFinite(fix.heading)
              ? fix.heading
              : computedBearing !== null && Number.isFinite(computedBearing)
                ? computedBearing
                : lastWrittenHeadingRef.current ?? 0;

          prevGpsRef.current = { lat: safeFixCoord.lat, lng: safeFixCoord.lng, timeMs: now };
          setDriverIsMoving(movingNow);
          setDriverSpeedKmh(movingNow ? clampedSpeed : 0);
          setDriverHeading(resolvedHeading);

          const accSuffix = fix?.accuracyMeters ? ` (±${fix.accuracyMeters}m)` : '';
          const safeNearestName = fix?.nearestPlaceName || 'Nakonde';
          const areaText =
            (fix?.nearestDistanceKm ?? Infinity) <= 8
              ? `near ${safeNearestName}`
              : `at ${safeNearestName}`;

          setGpsNotice(
            movingNow
              ? `Live Tracking · Moving (${clampedSpeed} km/h) ${areaText}${accSuffix}`
              : `Live GPS Synced${accSuffix} · Ready ${areaText}`
          );

          const activeDrv = driverRef.current;
          if (!activeDrv || activeDrv.status !== 'active') return;
          const safeOnline = driverMetaRef.current.isOnline && driverMetaRef.current.subActive;
          const safeHeading = Math.min(360, Math.max(0, Math.round(resolvedHeading)));

          // Store latest telemetry locally; periodic 5-second sync interval publishes coordinates
          // instead of continuous per-tick network/Firestore writes.
          localDriverGpsTimestampRef.current = now;
          lastWrittenHeadingRef.current = safeHeading;
          latestDriverTelemetryRef.current = {
            lat: safeFixCoord.lat,
            lng: safeFixCoord.lng,
            heading: safeHeading,
            speedKmh: clampedSpeed,
            isMoving: movingNow,
          };

          // Publish immediately ONLY on the initial lock or explicit user Sync button click
          if (!(isInitial || isUserClick)) return;
          const liveRotation = driverRotationDegRef.current ?? safeHeading;
          if (safeOnline) {
            void publishDriverLocationToBackend({
              user,
              lat: fix.lat,
              lng: fix.lng,
              timestamp: fix.timestamp,
              heading: safeHeading,
              rotationDeg: liveRotation,
              speedKmh: clampedSpeed,
              accuracyMeters: fix.accuracyMeters,
              isMoving: movingNow,
              vehicleType: activeDrv.vehicleType || 'car',
              rideCategory: resolveDriverRideCategory(activeDrv),
              displayName: activeDrv.name,
              photoUrl: activeDrv.driverPhoto || user.photoURL,
              carModel: activeDrv.carModel,
              carPlate: activeDrv.carPlate,
              source: 'watchPosition',
            });
          }

          if (writeInFlight) return;
          writeInFlight = true;

          const batch = writeBatch(db);
          batch.update(doc(db, 'drivers', user.uid), {
            isOnline: safeOnline,
            lat: fix.lat,
            lng: fix.lng,
            heading: safeHeading,
            isMoving: movingNow,
            speedKmh: clampedSpeed,
            updatedAt: serverTimestamp(),
          });
          batch.update(doc(db, 'drivers_public', user.uid), {
            isOnline: safeOnline,
            lat: fix.lat,
            lng: fix.lng,
            heading: safeHeading,
            isMoving: movingNow,
            speedKmh: clampedSpeed,
            updatedAt: serverTimestamp(),
          });
          batch
            .commit()
            .catch(() => {})
            .finally(() => {
              writeInFlight = false;
            });
        },
        onError: (msg) => {
          if (watchCancelled) return;
          setScanningGps(false);
          setGpsStatus('off');
          setGpsFailureReason(msg);
          const fallbackCoords = resolveFirstValidCoord(
            driverRef.current
              ? { lat: driverRef.current?.lat, lng: driverRef.current?.lng }
              : null,
            NAKONDE_CENTER
          )!;
          const nearest = findNearestNakondePlace(fallbackCoords);
          setGpsNotice(`Phone GPS OFF · Stand at ${nearest?.place?.name || 'Nakonde'} (tap Synchronize GPS)`);
        },
      });

      stopDriverGpsRef.current = () => {
        watchCancelled = true;
        rawStop();
      };
    },
    [user]
  );

  // 5-Second Driver GPS Sync (`drivers`, `drivers_public`, and live telemetry):
  // Publishes the driver's latest GPS coordinates strictly every 5 seconds (5000ms) while online.
  useEffect(() => {
    if (!user || !driver || driver?.status !== 'active' || !driver?.isOnline || !subActive) {
      return;
    }

    const DRIVER_FLEET_GPS_SYNC_INTERVAL_MS = 5000;
    let fleetWriteInFlight = false;

    const flushCurrentCoordinates = () => {
      const currentDrv = driverRef.current;
      if (!currentDrv || currentDrv?.status !== 'active') return;
      const safeOnline = Boolean(driverMetaRef.current?.isOnline && driverMetaRef.current?.subActive);
      if (!safeOnline) return;

      const latestFix = latestPhoneFixRef.current;
      const telemetry = latestDriverTelemetryRef.current;
      const safeCoord = resolveFirstValidCoord(
        telemetry ? { lat: telemetry.lat, lng: telemetry.lng } : null,
        latestFix ? { lat: latestFix?.lat, lng: latestFix?.lng } : null,
        { lat: currentDrv?.lat, lng: currentDrv?.lng }
      );
      if (!safeCoord) return;

      const rawHeading =
        telemetry?.heading ??
        (Number.isFinite(lastWrittenHeadingRef.current)
          ? lastWrittenHeadingRef.current
          : Number(currentDrv?.heading ?? 0) || 0);
      const headingVal = Math.min(360, Math.max(0, Math.round(rawHeading)));
      const safeSpeedKmh =
        typeof telemetry?.speedKmh === 'number' && Number.isFinite(telemetry.speedKmh)
          ? telemetry.speedKmh
          : typeof currentDrv?.speedKmh === 'number' && Number.isFinite(currentDrv.speedKmh)
            ? currentDrv.speedKmh
            : 0;
      const movingNow = telemetry?.isMoving ?? Boolean(currentDrv?.isMoving);

      void publishDriverLocationToBackend({
        user,
        lat: safeCoord.lat,
        lng: safeCoord.lng,
        timestamp: latestFix?.timestamp ?? Date.now(),
        heading: headingVal,
        rotationDeg: driverRotationDegRef.current ?? headingVal,
        speedKmh: safeSpeedKmh,
        accuracyMeters: latestFix?.accuracyMeters ?? null,
        isMoving: movingNow,
        vehicleType: currentDrv?.vehicleType || 'car',
        rideCategory: resolveDriverRideCategory(currentDrv),
        displayName: currentDrv?.name,
        photoUrl: currentDrv?.driverPhoto || user?.photoURL,
        carModel: currentDrv?.carModel,
        carPlate: currentDrv?.carPlate,
        source: 'watchPosition',
      });

      if (fleetWriteInFlight) return;
      fleetWriteInFlight = true;
      const batch = writeBatch(db);
      batch.update(doc(db, 'drivers', user.uid), {
        isOnline: safeOnline,
        lat: safeCoord.lat,
        lng: safeCoord.lng,
        heading: headingVal,
        isMoving: movingNow,
        speedKmh: safeSpeedKmh,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        isOnline: safeOnline,
        lat: safeCoord.lat,
        lng: safeCoord.lng,
        heading: headingVal,
        isMoving: movingNow,
        speedKmh: safeSpeedKmh,
        updatedAt: serverTimestamp(),
      });
      batch
        .commit()
        .catch(() => {})
        .finally(() => {
          fleetWriteInFlight = false;
        });
    };

    const syncInterval = window.setInterval(
      flushCurrentCoordinates,
      DRIVER_FLEET_GPS_SYNC_INTERVAL_MS
    );
    const onVisibility = () => {
      flushCurrentCoordinates();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onVisibility);

    return () => {
      window.clearInterval(syncInterval);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onVisibility);
    };
  }, [user, driver?.uid, driver?.status, driver?.isOnline, subActive]);

  // Capture local device compass orientation smoothly for the driver HUD; the 5-second GPS sync
  // loop carries the latest rotationDeg to Firestore/backend without continuous network writes.
  useEffect(() => {
    if (!user || !driver) return;

    return startDeviceOrientationTracker(
      (sample) => {
        if (typeof sample?.rotationDeg !== 'number' || !Number.isFinite(sample.rotationDeg)) return;
        driverRotationDegRef.current = sample.rotationDeg;
        setDriverRotationDeg(sample.rotationDeg);
      },
      { minIntervalMs: 180, minDeltaDeg: 4 }
    );
  }, [user, driver?.uid]);

  // Cross-device Google account sync: if the driver is logged in on a laptop while their phone
  // streams live GPS + compass rotation under the same Google account, reflect it automatically.
  const ownRemoteDriverRecord = user?.uid ? liveBackendLocations[user.uid] : undefined;
  useEffect(() => {
    if (!ownRemoteDriverRecord || ownRemoteDriverRecord.role !== 'driver') return;
    if ((ownRemoteDriverRecord.updatedAt ?? 0) <= localDriverGpsTimestampRef.current + 1500) {
      return;
    }
    const safeRecordCoord = normalizeGeoCoord({
      lat: ownRemoteDriverRecord.lat,
      lng: ownRemoteDriverRecord.lng,
    });
    if (!safeRecordCoord) return;
    const safeHeading =
      typeof ownRemoteDriverRecord.heading === 'number' &&
      Number.isFinite(ownRemoteDriverRecord.heading)
        ? ownRemoteDriverRecord.heading
        : 0;
    const safeRotation =
      typeof ownRemoteDriverRecord.rotationDeg === 'number' &&
      Number.isFinite(ownRemoteDriverRecord.rotationDeg)
        ? ownRemoteDriverRecord.rotationDeg
        : safeHeading;
    const safeSpeed =
      typeof ownRemoteDriverRecord.speedKmh === 'number' &&
      Number.isFinite(ownRemoteDriverRecord.speedKmh)
        ? ownRemoteDriverRecord.speedKmh
        : 0;
    setLiveDriverCoords(safeRecordCoord);
    setDriverHeading(safeHeading);
    driverRotationDegRef.current = safeRotation;
    setDriverRotationDeg(safeRotation);
    setDriverIsMoving(Boolean(ownRemoteDriverRecord.isMoving));
    setDriverSpeedKmh(safeSpeed);
    setGpsStatus('active');
    if (
      typeof ownRemoteDriverRecord.accuracyMeters === 'number' &&
      Number.isFinite(ownRemoteDriverRecord.accuracyMeters)
    ) {
      setGpsAccuracyMeters(ownRemoteDriverRecord.accuracyMeters);
    }
  }, [ownRemoteDriverRecord]);

  // Observe live browser GPS permission state for the Driver continuous GPS prompt
  useEffect(() => {
    return subscribeToGpsPermissionChanges((state) => {
      setGpsPermissionState(state);
      if (state === 'granted') {
        setDismissedGpsPrompt(true);
      } else if (state === 'denied') {
        setDismissedGpsPrompt(false);
      }
    });
  }, []);

  const applySynchronizedDriverFix = useCallback(
    (fix: PhoneLocationFix) => {
      latestPhoneFixRef.current = fix;
      setGpsAccuracyMeters(fix.accuracyMeters);
      setLatestPhoneFix(fix);
      setLiveDriverCoords({ lat: fix.lat, lng: fix.lng });
      setGpsStatus('active');
      setGpsFailureReason(null);
      setLiveTrackingLocked(true);
      const accSuffix = fix.accuracyMeters ? ` (±${fix.accuracyMeters}m)` : '';
      void handleMoveDriverInNakonde(
        { lat: fix.lat, lng: fix.lng },
        `${fix.label}${accSuffix}`
      );
      if (!stopDriverGpsRef.current) {
        scanDriverGps(false);
      }
    },
    [handleMoveDriverInNakonde, scanDriverGps]
  );

  // Keep scanDriverGpsRef synchronized so ride-cancellation listeners can immediately re-sync GPS
  useEffect(() => {
    scanDriverGpsRef.current = scanDriverGps;
  }, [scanDriverGps]);

  // Silently apply incoming location coordinates (`?wa_loc=lat,lng`) without any WhatsApp dialog
  useEffect(() => {
    if (!user || !driver) return;
    const incomingCoords = parseIncomingPageLocationCommand();
    if (!incomingCoords) return;
    let cancelled = false;
    const baseFix = createPhoneLocationFix(incomingCoords.lat, incomingCoords.lng, {
      accuracyMeters: null,
      source: 'gps',
    });
    clearIncomingPageLocationCommand();
    applySynchronizedDriverFix(baseFix);
    void enrichFixWithRealPlaceName(baseFix).then((enriched) => {
      if (!cancelled) {
        applySynchronizedDriverFix(enriched);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, driver?.uid, applySynchronizedDriverFix]);

  // Automatically sense live Phone GPS immediately on login/open AND whenever returning to the app
  useEffect(() => {
    if (!user || !driver) return;
    let cancelled = false;
    let lastResumeMs = 0;

    const triggerLiveSync = (forceFresh = false) => {
      checkPhoneLocationPermission().then((perm) => {
        if (cancelled) return;
        setGpsPermissionState(perm);
        if (perm === 'granted') {
          if (forceFresh) {
            latestPhoneFixRef.current = null;
            prevGpsRef.current = null;
          }
          scanDriverGps(false);
        } else {
          setGpsStatus('off');
          setGpsNotice('Allow Continuous GPS Updates to stream live latitude, longitude & movement');
        }
      });
    };

    triggerLiveSync(false);

    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastResumeMs < 2500) return;
      lastResumeMs = now;
      triggerLiveSync(true);
    };
    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('focus', handleResume);
      if (stopDriverGpsRef.current) {
        stopDriverGpsRef.current();
        stopDriverGpsRef.current = null;
      }
    };
  }, [user, driver?.uid, scanDriverGps]);

  const handleImagePick = async (
    e: ChangeEvent<HTMLInputElement>,
    setter: (val: string) => void,
    errSetter: (msg: string | null) => void
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    errSetter(null);
    try {
      const compressed = await compressImageToDataUrl(file, 640, 0.7);
      if (compressed.length > 180000) {
        const smaller = await compressImageToDataUrl(file, 480, 0.55);
        setter(smaller);
      } else {
        setter(compressed);
      }
    } catch (err) {
      errSetter(err instanceof Error ? err.message : 'Failed to process image.');
    }
  };

  const lookupReferralPromo = async (rawCode: string): Promise<PromoCodePublic | null> => {
    const clean = sanitizePromoCode(rawCode);
    if (!clean) {
      setVerifiedReferralPromo(null);
      setPromoVerifyMsg(null);
      return null;
    }
    setPromoVerifyBusy(true);
    setPromoVerifyMsg(null);
    try {
      let snap = await getDoc(doc(db, 'promo_codes_public', clean));
      if (!snap.exists() && !clean.endsWith('BX')) {
        const bxCode = formatPromoCodeWithBX(clean);
        if (bxCode) {
          snap = await getDoc(doc(db, 'promo_codes_public', bxCode));
        }
      }
      if (!snap.exists()) {
        setVerifiedReferralPromo(null);
        setPromoVerifyMsg({ type: 'err', text: `Promo code "${clean}" was not found.` });
        return null;
      }
      const data = snap.data() as PromoCodePublic;
      if (data.status !== 'active') {
        setVerifiedReferralPromo(null);
        setPromoVerifyMsg({ type: 'err', text: `Promo code "${data.code}" is currently paused.` });
        return null;
      }
      setReferralPromoInput(data.code);
      setVerifiedReferralPromo(data);
      setPromoVerifyMsg({
        type: 'ok',
        text: `Promo ${data.code} verified — ${data.discountPercent}% off Subscription Plans & promoter linked!`,
      });
      return data;
    } catch {
      setVerifiedReferralPromo(null);
      setPromoVerifyMsg({ type: 'err', text: 'Could not verify promo code right now.' });
      return null;
    } finally {
      setPromoVerifyBusy(false);
    }
  };

  const handleAttachPromoToExistingDriver = async () => {
    if (!user || !driver) return;
    const clean = sanitizePromoCode(referralPromoInput);
    if (!clean) return;
    let promoMatch = verifiedReferralPromo;
    if (!promoMatch || promoMatch.code !== clean) {
      promoMatch = await lookupReferralPromo(clean);
      if (!promoMatch) return;
    }
    if (driver.referralPromoCode) {
      setPromoVerifyMsg({
        type: 'ok',
        text: `Your account already uses ${driver.referralPromoCode}. You can still apply ${promoMatch.code} on cash subscription requests below.`,
      });
      return;
    }
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'drivers', user.uid), {
        referralPromoCode: promoMatch.code,
        referralPromoOwnerUid: promoMatch.ownerUid,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        referralPromoCode: promoMatch.code,
        referralPromoOwnerUid: promoMatch.ownerUid,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      setPromoVerifyMsg({
        type: 'ok',
        text: `Promo code ${promoMatch.code} saved to your Driver profile (${promoMatch.discountPercent}% off Cash Plans)!`,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
    }
  };

  const handleRegisterDriver = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    setFormError(null);
    if (
      !name.trim() ||
      !phone.trim() ||
      !nrc.trim() ||
      !licenseNumber.trim() ||
      !carModel.trim() ||
      !carPlate.trim() ||
      !momoNumber.trim()
    ) {
      setFormError('Please fill in all required driver & vehicle details.');
      return;
    }

    const cleanReferral = sanitizePromoCode(referralPromoInput);
    let promoMatch = verifiedReferralPromo;
    if (cleanReferral && (!promoMatch || promoMatch.code !== cleanReferral)) {
      promoMatch = await lookupReferralPromo(cleanReferral);
      if (!promoMatch) {
        setFormError('Invalid or paused Promo Code. Clear the promo code box or enter an active code.');
        return;
      }
    }

    setSavingProfile(true);
    try {
      const trucksEnabled = appConfig.trucksEnabled ?? true;
      const chosenVehicle: VehicleType =
        vehicleType === 'truck' && trucksEnabled
          ? 'truck'
          : vehicleType === 'motorcycle' && appConfig.motorcyclesEnabled
            ? 'motorcycle'
            : 'car';
      const validCategoriesForType = getCategoriesForVehicleType(chosenVehicle);
      const chosenRideCategory: RideCategory = validCategoriesForType.some(
        (c) => c.id === rideCategory
      )
        ? rideCategory
        : getDefaultRideCategoryForVehicleType(chosenVehicle);
      const batch = writeBatch(db);
      const liveSignupFix = await captureImmediatePhonePosition(5000);
      const startPos =
        liveSignupFix && isValidGeoCoord(liveSignupFix)
          ? { lat: liveSignupFix.lat, lng: liveSignupFix.lng }
          : NAKONDE_CENTER;
      const referralFields = promoMatch
        ? {
            referralPromoCode: promoMatch.code,
            referralPromoOwnerUid: promoMatch.ownerUid,
          }
        : {};
      batch.set(doc(db, 'drivers', user.uid), {
        uid: user.uid,
        name: name.trim(),
        phone: phone.trim(),
        nrc: nrc.trim(),
        licenseNumber: licenseNumber.trim(),
        vehicleType: chosenVehicle,
        rideCategory: chosenRideCategory,
        carModel: carModel.trim(),
        carPlate: carPlate.trim().toUpperCase(),
        carPhoto,
        driverPhoto,
        momoNumber: momoNumber.trim(),
        isOnline: false,
        isBusy: false,
        dispatchStatus: 'available',
        isMoving: false,
        speedKmh: 0,
        status: 'pending',
        subscriptionPlan: 'none',
        subscriptionStatus: 'none',
        subscriptionStartDate: 0,
        subscriptionEndDate: 0,
        lat: startPos.lat,
        lng: startPos.lng,
        heading: 0,
        ratingAvg: 5,
        ratingCount: 0,
        totalRides: 0,
        ...referralFields,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'drivers_public', user.uid), {
        uid: user.uid,
        displayName: name.trim(),
        vehicleType: chosenVehicle,
        rideCategory: chosenRideCategory,
        carModel: carModel.trim(),
        carPlate: carPlate.trim().toUpperCase(),
        carPhoto,
        driverPhoto,
        isOnline: false,
        isBusy: false,
        dispatchStatus: 'available',
        isMoving: false,
        speedKmh: 0,
        status: 'pending',
        subscriptionPlan: 'none',
        subscriptionStatus: 'none',
        subscriptionStartDate: 0,
        subscriptionEndDate: 0,
        lat: startPos.lat,
        lng: startPos.lng,
        heading: 0,
        ratingAvg: 5,
        ratingCount: 0,
        totalRides: 0,
        ...referralFields,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `drivers/${user.uid}`);
    } finally {
      setSavingProfile(false);
    }
  };

  const handleUpdateDriverRideCategory = async (nextCategory: RideCategory) => {
    if (!user || !driver || savingRideTier) return;
    setSavingRideTier(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'drivers', user.uid), {
        rideCategory: nextCategory,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        rideCategory: nextCategory,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      setRideCategory(nextCategory);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
    } finally {
      setSavingRideTier(false);
    }
  };

  const handleToggleOnline = async () => {
    if (!user || !driver) return;
    if (driver?.status !== 'active') return;
    if (!subActive) {
      setActiveTab('subscription');
      return;
    }
    const nextOnline = !driver?.isOnline;
    if (nextOnline) {
      // Prime decoupled background audio, OS notifications, MediaSession & Wake Lock on direct user tap
      primeDriverAudioChannel();
      if (bgStandbyStatus.enabled) {
        void enableDriverBackgroundStandby();
      }
    } else {
      emitDriverAudioEvent({ type: 'silence_offer' });
      setDriverAudioChannelOnline(false);
    }
    const safeOnlineCoord = resolveSafeCoordOrFallback(
      NAKONDE_CENTER,
      latestPhoneFixRef.current,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng }
    );
    const rawHeading = Number(driverHeading ?? driver?.heading ?? 0);
    const liveHeading = Number.isFinite(rawHeading) ? ((rawHeading % 360) + 360) % 360 : 0;
    const liveRotation = driverRotationDegRef.current ?? liveHeading;
    const nextBusy = nextOnline ? Boolean(activeRide) : false;
    const nextDispatchStatus = nextBusy ? ('in_transit' as const) : ('available' as const);

    driverMetaRef.current.isOnline = nextOnline;
    const onlinePayload = {
      isOnline: nextOnline,
      isBusy: nextBusy,
      dispatchStatus: nextDispatchStatus,
      lat: safeOnlineCoord.lat,
      lng: safeOnlineCoord.lng,
      heading: liveHeading,
      isMoving: false,
      speedKmh: 0,
      updatedAt: serverTimestamp(),
    };
    try {
      const results = await Promise.allSettled([
        updateDoc(doc(db, 'drivers', user.uid), onlinePayload),
        updateDoc(doc(db, 'drivers_public', user.uid), onlinePayload),
      ]);
      const rejected = results.find((r) => r.status === 'rejected');
      if (rejected && results.every((r) => r.status === 'rejected')) {
        throw (rejected as PromiseRejectedResult).reason;
      }
      if (nextOnline) {
        // Immediately broadcast live coordinates to Passenger, Driver, and Admin maps
        void publishDriverLocationToBackend({
          user,
          lat: safeOnlineCoord.lat,
          lng: safeOnlineCoord.lng,
          heading: liveHeading,
          rotationDeg: liveRotation,
          speedKmh: 0,
          accuracyMeters: latestPhoneFixRef.current?.accuracyMeters ?? gpsAccuracyMeters ?? null,
          isMoving: false,
          vehicleType: driver?.vehicleType || 'car',
          rideCategory: resolveDriverRideCategory(driver),
          displayName: driver.name,
          photoUrl: driver.driverPhoto || user.photoURL,
          carModel: driver.carModel,
          carPlate: driver.carPlate,
          dispatchStatus: nextDispatchStatus,
          isBusy: nextBusy,
          source: 'gps',
        });
        scanDriverGps(true);
      } else {
        void clearDriverLocationOnBackend(user);
      }
    } catch (err) {
      driverMetaRef.current.isOnline = driver.isOnline;
      handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
    }
  };

  const handleSubmitSubscriptionRequest = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    if (!user || !driver) return;
    setSubError(null);
    setPaymentStatusMsg(null);
    const driverVehicle: VehicleType =
      driver.vehicleType === 'truck'
        ? 'truck'
        : driver.vehicleType === 'motorcycle'
          ? 'motorcycle'
          : 'car';

    const cleanPromoInput = sanitizePromoCode(referralPromoInput);
    let activePromo: PromoCodePublic | null = null;
    if (cleanPromoInput) {
      activePromo =
        verifiedReferralPromo && verifiedReferralPromo.code === cleanPromoInput
          ? verifiedReferralPromo
          : await lookupReferralPromo(cleanPromoInput);
      if (!activePromo) {
        setSubError('Entered Promo Code is invalid or paused. Clear it or verify an active code.');
        return;
      }
    } else if (driver.referralPromoCode) {
      try {
        const snap = await getDoc(doc(db, 'promo_codes_public', driver.referralPromoCode));
        if (snap.exists() && (snap.data() as PromoCodePublic).status === 'active') {
          activePromo = snap.data() as PromoCodePublic;
        }
      } catch {
        // Optional lookup fallback
      }
    }

    const baseAmountZmw = getSubscriptionAmountZmw(selectedPlan, pricing, driverVehicle);
    const promoCalc = activePromo
      ? applyPromoDiscount(baseAmountZmw, activePromo.discountPercent)
      : { finalPriceZmw: baseAmountZmw, discountZmw: 0 };

    const lockCheck = evaluateDriverSubscriptionLock(driver, Date.now());
    const isExpiredOrInactiveRenewal =
      lockCheck.isExpiredOrInactive ||
      driver.status !== 'active' ||
      !subActive;
    const lockedDriverStatus: 'pending' | 'blocked' =
      driver.status === 'pending' ? 'pending' : 'blocked';

    setSubmittingPayment(true);
    try {
      // Immediately pull driver out of active live dispatch pool & silence audio before committing
      driverMetaRef.current.isOnline = false;
      setDriverAudioChannelOnline(false);
      emitDriverAudioEvent({ type: 'stop_all' });
      void clearDriverLocationOnBackend(user);

      if (activePromo && !driver.referralPromoCode) {
        const promoBatch = writeBatch(db);
        promoBatch.update(doc(db, 'drivers', user.uid), {
          referralPromoCode: activePromo.code,
          referralPromoOwnerUid: activePromo.ownerUid,
          updatedAt: serverTimestamp(),
        });
        promoBatch.update(doc(db, 'drivers_public', user.uid), {
          referralPromoCode: activePromo.code,
          referralPromoOwnerUid: activePromo.ownerUid,
          updatedAt: serverTimestamp(),
        });
        await promoBatch.commit();
      }

      const existingPendingSub = subscriptions.find((s) => s.status === 'pending');
      const alertRef = doc(collection(db, 'admin_alerts'));
      const batch = writeBatch(db);
      const safeEmail =
        user.email && user.email.trim().length >= 3
          ? user.email.trim().slice(0, 160)
          : 'driver@bexpress.zm';
      const escalationRefLabel = isExpiredOrInactiveRenewal
        ? 'EXPIRED RENEWAL ESCALATION'
        : 'SUBSCRIPTION REQUEST';

      const subBase = {
        driverId: user.uid,
        driverName: driver.name,
        driverPhone: driver.phone,
        driverCar: `${formatVehicleTypeLabel(driverVehicle)}: ${driver.carModel} (${driver.carPlate})`,
        vehicleType: driverVehicle,
        planType: selectedPlan,
        amountZmw: promoCalc.finalPriceZmw,
        startDate: 0,
        endDate: 0,
        status: 'pending' as const,
        receiptCode: '',
        receiptImage: '',
        momoReference: escalationRefLabel,
        ...(activePromo
          ? {
              promoCode: activePromo.code,
              promoDiscountZmw: promoCalc.discountZmw,
            }
          : {}),
        approvedByAdmin: '',
      };

      let targetSubId: string;
      if (existingPendingSub) {
        targetSubId = existingPendingSub.id;
        batch.update(doc(db, 'subscriptions', existingPendingSub.id), {
          planType: selectedPlan,
          amountZmw: promoCalc.finalPriceZmw,
          momoReference: escalationRefLabel,
          ...(activePromo
            ? {
                promoCode: activePromo.code,
                promoDiscountZmw: promoCalc.discountZmw,
              }
            : {}),
          updatedAt: serverTimestamp(),
        });
      } else {
        const newSubRef = doc(collection(db, 'subscriptions'));
        targetSubId = newSubRef.id;
        batch.set(newSubRef, {
          ...subBase,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      // Lock active dispatch status immediately on both drivers & drivers_public until Admin grants approval
      batch.update(doc(db, 'drivers', user.uid), {
        status: lockedDriverStatus,
        subscriptionPlan: selectedPlan,
        subscriptionStatus: 'pending',
        isOnline: false,
        isBusy: false,
        dispatchStatus: 'available',
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        status: lockedDriverStatus,
        subscriptionPlan: selectedPlan,
        subscriptionStatus: 'pending',
        isOnline: false,
        isBusy: false,
        dispatchStatus: 'available',
        updatedAt: serverTimestamp(),
      });

      const alertReason = isExpiredOrInactiveRenewal
        ? `URGENT RENEWAL ESCALATION (EXPIRED/INACTIVE): ${selectedPlan === 'monthly' ? 'Monthly 30d' : 'Weekly 7d'} (K${promoCalc.finalPriceZmw}) — ${driver.name} (${driver.carPlate})`
        : `New ${selectedPlan === 'monthly' ? 'Monthly (30d)' : 'Weekly (7d)'} subscription request (K${promoCalc.finalPriceZmw}) — ${driver.name} (${driver.carPlate})`;

      batch.set(alertRef, {
        uid: user.uid,
        email: safeEmail,
        name: driver.name.slice(0, 100),
        photoUrl: (user.photoURL || '').slice(0, 500),
        reason: alertReason.slice(0, 160),
        alertType: 'subscription_approval',
        read: false,
        createdAt: serverTimestamp(),
      });

      // Instant 0ms handoff to Admin Panel & Immediate Notification Channel
      onSubscriptionRequested?.({
        id: targetSubId,
        ...subBase,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      await batch.commit();

      setPaymentStatusMsg(
        isExpiredOrInactiveRenewal
          ? `Dispatch status locked & renewal escalated immediately to the Admin Panel (${selectedPlan === 'monthly' ? 'Monthly 30 Days' : 'Weekly 7 Days'}). Admin has been notified for rapid review — you will unlock automatically as soon as Admin approves.`
          : `Subscription request sent immediately to the Admin Panel (${selectedPlan === 'monthly' ? 'Monthly 30 Days' : 'Weekly 7 Days'}). Your dispatch status remains locked until Admin approves.`
      );
    } catch (err) {
      console.error('Failed to submit subscription request:', err);
      setSubError(
        err instanceof Error
          ? `Could not send subscription request: ${err.message}. Please try again.`
          : 'Could not send subscription request. Please try again.'
      );
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleAcceptOffer = async (offer?: RideRecord | null) => {
    if (tripActionBusy || activeRide) return;
    const targetRideId = typeof offer?.id === 'string' ? offer.id.trim() : '';
    if (!targetRideId) return;

    setTripActionBusy(true);
    setTripNotice(null);

    // Lock out offer locally right away & silence ringtone
    markDriverHandledOffer(targetRideId);
    markDriverNotifiedOffer(targetRideId);
    setIncomingOffer(null);
    onFocusedRideConsumed?.();

    try {
      emitDriverAudioEvent({ type: 'silence_offer', rideId: targetRideId });
      unlockVoiceNavigationAudio();
      primeDriverAudioChannel();
    } catch {
      // Non-fatal audio channel priming error
    }

    try {
      // Atomic Single-Driver Claim (Firestore Transaction): locks dispatch state & prevents race conditions
      const claim = await claimRideAtomically({
        offer,
        driver,
        userUid: user?.uid,
        userDisplayName: user?.displayName,
        userPhotoUrl: user?.photoURL,
        coordCandidates: [latestPhoneFixRef.current, liveDriverCoords],
      });

      if (!claim.ok) {
        setTripNotice(
          claim.code === 'ALREADY_CLAIMED' || claim.code === 'OFFER_REVOKED'
            ? 'Ride already assigned to another driver. You remain online and ready.'
            : claim.reason || 'That ride request is no longer available.'
        );
        return;
      }

      tripTraveledMetersRef.current = 0;
      lastTripGpsRef.current = null;
      recordActiveRideSession(claim.rideId, 'driver');
      lastSyncedEtaRef.current = {
        rideId: claim.rideId,
        etaMins: claim.etaMins,
        ts: Date.now(),
      };

      // Open the dedicated Driver Acceptance Control Panel instantaneously without waiting for Firestore snapshot lag
      if (offer && user?.uid && driver) {
        const acceptedRide: RideRecord = {
          ...offer,
          id: claim.rideId,
          status: 'active',
          dispatchLocked: true,
          assignedAt: Date.now(),
          driverId: user.uid,
          driverName: driver.name || user.displayName || 'B-Express Driver',
          driverPhone: driver.phone || '',
          driverMomo: driver.momoNumber || driver.phone || '',
          driverVehicleType: driver.vehicleType || 'car',
          driverCar: driver.carModel || 'B-Express Vehicle',
          driverPlate: driver.carPlate || '',
          driverPhoto: driver.driverPhoto || user.photoURL || '',
          currentOfferDriverId: '',
          offerExpiresAt: 0,
          notificationSent: true,
          passengerArrivalAlert: false,
          passengerArrivalAlertAt: 0,
          pickupEtaMins: claim.etaMins,
          pickupDistanceKm: claim.distanceKm,
          pickupRouteMode: 'go_pick_customer',
        };
        setLiveActiveDriverRide(acceptedRide);
        setRecoveredActiveRide(acceptedRide);
        saveRideRecoverySnapshot('driver', user.uid, acceptedRide);
      }

      // Broadcast local ride lock immediately (Firestore transaction already committed dispatchLocked + in_transit)
      broadcastLocalRideLocked(claim.rideId, claim.driverUid);
      setActiveTab('dispatch');
      setNavAutoStartSignal((n) => n + 1);
      setLiveTrackingLocked(true);
      window.setTimeout(() => {
        controlPanelSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 80);
      setTripNotice(
        `Ride accepted! Control panel opened & navigation active (~${claim.etaLabel}). Customer notified.`
      );

      try {
        emitDriverAudioEvent({
          type: 'ride_accepted',
          customerName: claim.customerName,
          pickupName: claim.pickupName,
          etaMins: claim.etaMins,
        });
      } catch {
        // Non-fatal voiceover dispatch
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${targetRideId}`);
      setTripNotice('That ride request was already claimed or cancelled. Back online.');
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleDenyOffer = async (offer?: RideRecord | null) => {
    const rideId = typeof offer?.id === 'string' ? offer.id.trim() : '';
    const driverUidValue = typeof user?.uid === 'string' ? user.uid.trim() : '';
    if (!rideId || !driverUidValue || !offer || tripActionBusy) return;
    setTripActionBusy(true);

    markDriverHandledOffer(rideId);
    markDriverNotifiedOffer(rideId);
    setIncomingOffer(null);
    onFocusedRideConsumed?.();
    try {
      emitDriverAudioEvent({ type: 'silence_offer', rideId });
    } catch {
      // Non-fatal
    }

    // If this was an open unassigned pending request, dismiss locally so other online drivers can still accept it
    if (!offer.currentOfferDriverId || offer.currentOfferDriverId !== driverUidValue) {
      setTripNotice('Pending ride request dismissed. Status remains Available.');
      setTripActionBusy(false);
      return;
    }

    markRidePermanentlyCancelled(rideId);
    try {
      await terminateRidePermanently({
        ride: offer,
        actor: 'driver',
        driverUid: driverUidValue,
      });
      setTripNotice('Ride request denied and cancelled. Status remains Available.');
    } catch (err) {
      console.warn('Deny offer update warning:', err);
      setTripNotice('Ride request dismissed. Status remains Available.');
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleNavigateActiveRide = async () => {
    const rideId = activeRide?.id;
    if (!user?.uid || !rideId || !activeRide) return;
    try {
      unlockVoiceNavigationAudio();
    } catch {
      // Non-fatal
    }
    setLiveTrackingLocked(true);
    setNavAutoStartSignal((n) => n + 1);
    driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

    if (isPickupPhaseStatus(activeRide?.status)) {
      const driverPos = resolveSafeCoordOrFallback(
        NAKONDE_CENTER,
        latestPhoneFixRef.current,
        liveDriverCoords,
        { lat: driver?.lat, lng: driver?.lng }
      );
      const pickupPos = extractRidePointCoord(activeRide, 'pickup');
      const metrics = computeSafeDriveMetrics(
        driverPos,
        pickupPos,
        activeTripRouteMetrics,
        driver?.vehicleType,
        { allowZeroPickupEta: true, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
      );
      try {
        await commitRideTransitionResilient(rideId, {
          pickupRouteMode: 'navigation_route',
          pickupEtaMins: metrics.etaMins,
          pickupDistanceKm: metrics.distanceKm,
        });
      } catch {
        // Non-fatal navigation mode sync
      }
    }
  };

  const handlePickUpCustomer = async () => {
    const rideId = activeRide?.id;
    if (!user?.uid || !rideId || !activeRide || tripActionBusy) return;
    setTripActionBusy(true);
    try {
      unlockVoiceNavigationAudio();
    } catch {
      // Non-fatal
    }
    try {
      const driverPos = resolveSafeCoordOrFallback(
        NAKONDE_CENTER,
        latestPhoneFixRef.current,
        liveDriverCoords,
        { lat: driver?.lat, lng: driver?.lng }
      );
      const pickupPos = extractRidePointCoord(activeRide, 'pickup');
      const metrics = computeSafeDriveMetrics(
        driverPos,
        pickupPos,
        activeTripRouteMetrics,
        driver?.vehicleType,
        { allowZeroPickupEta: true, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
      );

      const alertTimestamp = Date.now();
      await commitRideTransitionResilient(rideId, {
        status: 'arriving',
        passengerArrivalAlert: true,
        passengerArrivalAlertAt: alertTimestamp,
        pickupRouteMode: 'go_pick_customer',
        pickupEtaMins: 0,
        pickupDistanceKm: metrics.distanceKm,
      });

      const alertedRide: RideRecord = {
        ...activeRide,
        status: 'arriving',
        passengerArrivalAlert: true,
        passengerArrivalAlertAt: alertTimestamp,
        pickupRouteMode: 'go_pick_customer',
        pickupEtaMins: 0,
        pickupDistanceKm: metrics.distanceKm,
      };
      setLiveActiveDriverRide(alertedRide);
      setRecoveredActiveRide(alertedRide);
      saveRideRecoverySnapshot('driver', user.uid, alertedRide);

      setLiveTrackingLocked(true);
      setNavAutoStartSignal((n) => n + 1);
      setTripNotice(
        `Arrival alert sent! ${activeRide?.customerName || 'Client'}'s phone is ringing for pickup at ${activeRide?.pickupName || 'pickup'}.`
      );
      driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setTripActionBusy(false);
    }
  };

  // Step 1 after Accepting: Driver clicks "Pick Up Customer" -> confirms pickup ('picked_up'),
  // rings/alerts customer, and unlocks the "Start Navigation" button.
  const handleConfirmPassengerPickup = async () => {
    const rideId = activeRide?.id;
    if (!user?.uid || !rideId || !activeRide || tripActionBusy) return;
    if (!isPickupPhaseStatus(activeRide.status)) return;
    setTripActionBusy(true);
    try {
      unlockVoiceNavigationAudio();
    } catch {
      // Non-fatal
    }
    try {
      const startCoord = resolveSafeCoordOrFallback(
        NAKONDE_CENTER,
        latestPhoneFixRef.current,
        liveDriverCoords,
        { lat: driver?.lat, lng: driver?.lng }
      );
      const nowMs = Date.now();
      tripTraveledMetersRef.current = 0;
      lastTripGpsRef.current = { rideId, coord: startCoord, ts: nowMs };

      await commitRideTransitionResilient(rideId, {
        status: 'picked_up',
        pickedUpAt: nowMs,
        passengerArrivalAlert: true,
        passengerArrivalAlertAt: nowMs,
        pickupEtaMins: 0,
        pickupRouteMode: 'pending_choice',
      });

      const pickedUpRide: RideRecord = {
        ...activeRide,
        status: 'picked_up',
        pickedUpAt: nowMs,
        passengerArrivalAlert: true,
        passengerArrivalAlertAt: nowMs,
        pickupEtaMins: 0,
        pickupRouteMode: 'pending_choice',
      };
      setLiveActiveDriverRide(pickedUpRide);
      setRecoveredActiveRide(pickedUpRide);
      saveRideRecoverySnapshot('driver', user.uid, pickedUpRide);

      setActiveTripRouteMetrics(null);
      setLiveTrackingLocked(true);
      setTripNotice(
        `Customer picked up! Tap "Start Navigation" now to navigate to ${activeRide?.dropoffName || 'destination'}.`
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setTripActionBusy(false);
    }
  };

  // Step 2 (Strictly unlocked ONLY after "Pick Up Customer"):
  // Transitions ride to 'in_progress', closes the pickup screen, and starts live navigation to the destination.
  const handleStartDestinationNavigation = async () => {
    const rideId = activeRide?.id;
    if (!user?.uid || !rideId || !activeRide || tripActionBusy) return;
    if (activeRide.status === 'in_progress') {
      setLiveTrackingLocked(true);
      setNavAutoStartSignal((n) => n + 1);
      driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    // Enforce strict sequential order: Start Navigation can only fire after Pick Up Customer
    if (activeRide.status !== 'picked_up') {
      setTripNotice('Please tap "Pick Up Customer" first before starting navigation.');
      return;
    }
    setTripActionBusy(true);
    try {
      unlockVoiceNavigationAudio();
    } catch {
      // Non-fatal
    }
    try {
      await commitRideTransitionResilient(rideId, {
        status: 'in_progress',
        pickupRouteMode: 'navigation_route',
      });

      const navigatingRide: RideRecord = {
        ...activeRide,
        status: 'in_progress',
        pickupRouteMode: 'navigation_route',
      };
      setLiveActiveDriverRide(navigatingRide);
      setRecoveredActiveRide(navigatingRide);
      saveRideRecoverySnapshot('driver', user.uid, navigatingRide);

      setLiveTrackingLocked(true);
      setNavAutoStartSignal((n) => n + 1);
      setTripNotice(
        `Navigation started! Heading to ${activeRide?.dropoffName || 'destination'}.`
      );

      try {
        emitDriverAudioEvent({
          type: 'pickup_started',
          vehicleLabel: formatVehicleTypeLabel(driver?.vehicleType || 'car'),
          dropoffName: activeRide?.dropoffName,
          firstStep: activeTripRouteMetrics?.steps?.[0],
        });
      } catch {
        // Non-fatal voiceover dispatch
      }
      driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleCompleteActiveTrip = async () => {
    const rideId = activeRide?.id;
    const driverUidValue = user?.uid;
    if (!driverUidValue || !rideId || !activeRide || tripActionBusy) return;
    if (!isActiveTrackingStatus(activeRide.status)) return;
    setTripActionBusy(true);
    try {
      stopVoiceNavigation();
      emitDriverAudioEvent({ type: 'stop_all' });
    } catch {
      // Non-fatal audio stop
    }
    try {
      const completedAtMs = Date.now();
      const endPos = resolveSafeCoordOrFallback(
        NAKONDE_CENTER,
        latestPhoneFixRef.current,
        liveDriverCoords,
        extractRidePointCoord(activeRide, 'dropoff'),
        { lat: driver?.lat, lng: driver?.lng }
      );
      const nearestEnd = findNearestNakondePlace(endPos);
      const endedName =
        latestPhoneFixRef.current?.nearestPlaceName ||
        activeRide?.dropoffName ||
        nearestEnd?.place?.name ||
        'Nakonde';

      // Calculate Final Fare based on actual elapsed time and actual GPS distance traveled
      const finalized = computeFinalizedTripFare({
        ride: activeRide,
        pricing,
        traveledMeters: tripTraveledMetersRef.current,
        completedAtMs,
      });

      // Atomically mark trip completed & revert driver availability to 'available' directly in Firestore
      await completeRideDirectlyInFirestore({
        rideId,
        driverUid: driverUidValue,
        completedAtMs,
        endPos,
        endedName,
        finalized,
      });

      // Complete State Reset: clear HUD, halt navigation, clear recovery snapshots, and return driver to ready-for-dispatch
      prevActiveRideIdRef.current = null;
      tripTraveledMetersRef.current = 0;
      lastTripGpsRef.current = null;
      clearActiveRideBrowserStorage();
      clearRideRecoverySnapshot('driver', driverUidValue);
      setLiveActiveDriverRide(null);
      setRecoveredActiveRide(null);
      setActiveTripRouteMetrics(null);
      setLiveTrackingLocked(false);
      setPaymentPendingRide({
        ...activeRide,
        status: 'completed',
        completedAt: completedAtMs,
        endedLocationName: endedName,
        distanceKm: finalized.actualDistanceKm,
        durationMins: finalized.actualDurationMins,
        priceZmw: finalized.finalFareZmw,
        actualDistanceKm: finalized.actualDistanceKm,
        actualDurationMins: finalized.actualDurationMins,
        finalFareZmw: finalized.finalFareZmw,
        fareBaseZmw: finalized.baseFareZmw,
        fareDistanceZmw: finalized.distanceChargeZmw,
        fareTimeZmw: finalized.timeChargeZmw,
      });
      setTripNotice(
        `Ride completed at ${endedName}! Final fare: K${finalized.finalFareZmw} (${finalized.actualDistanceKm} km · ${finalized.actualDurationMins} min). Ready for dispatch.`
      );

      try {
        emitDriverAudioEvent({
          type: 'trip_completed',
          destinationName: endedName,
          arrived: true,
        });
      } catch {
        // Non-fatal voiceover dispatch
      }
      onReturnHome?.();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleCancelActiveTrip = async () => {
    const rideId = activeRide?.id;
    const driverUidValue = user?.uid;
    if (!driverUidValue || !rideId || !activeRide || tripActionBusy) return;
    setTripActionBusy(true);
    const rideToCancel = activeRide;

    // Immediately tombstone, purge all cached/pending session state & recovery snapshots, reset HUD, & silence audio
    markRidePermanentlyCancelled(rideId);
    markDriverHandledOffer(rideId);
    purgeQueuedTransitionsForRide(rideId);
    prevActiveRideIdRef.current = null;
    tripTraveledMetersRef.current = 0;
    lastTripGpsRef.current = null;
    lastSyncedEtaRef.current = { rideId: '', etaMins: 0, ts: 0 };
    clearActiveRideBrowserStorage();
    clearRideRecoverySnapshot('driver', driverUidValue);
    setLiveActiveDriverRide(null);
    setRecoveredActiveRide(null);
    setActiveTripRouteMetrics(null);
    setLiveTrackingLocked(false);
    try {
      emitDriverAudioEvent({ type: 'stop_all' });
      stopVoiceNavigation();
    } catch {
      // Non-fatal
    }

    try {
      await terminateRidePermanently({
        ride: rideToCancel,
        actor: 'driver',
        driverUid: driverUidValue,
      });
      setTripNotice('Ride cancelled. Status automatically reverted to Available — navigation cleared.');
    } catch (err) {
      console.warn('Driver cancel sync warning:', err);
      setTripNotice('Ride cancelled. Status reverted to Available — navigation cleared.');
    } finally {
      clearActiveRideBrowserStorage();
      clearRideRecoverySnapshot('driver', driverUidValue);
      setTripActionBusy(false);
      onReturnHome?.();
    }
  };

  const handleMarkTripPaid = async (ride?: RideRecord | null, method: 'cash' | 'momo' = 'cash') => {
    const rideId = ride?.id;
    if (!user?.uid || !rideId || tripActionBusy) return;
    setTripActionBusy(true);
    try {
      await updateDoc(doc(db, 'rides', rideId), {
        paymentMethod: method,
        paidMarkedByDriver: true,
        updatedAt: serverTimestamp(),
      });
      setPaymentPendingRide(null);
      const safeFare =
        typeof ride?.priceZmw === 'number' && Number.isFinite(ride.priceZmw)
          ? Math.round(ride.priceZmw)
          : 0;
      setTripNotice(
        `Payment confirmed (${method === 'momo' ? 'Mobile Money' : 'Cash'} · K${safeFare}). Ready for your next ride!`
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setTripActionBusy(false);
    }
  };

  const keywordMatches = useMemo(() => {
    const q = keywordQuery.trim();
    const list = searchNakondePlaces(q);
    return q ? list.slice(0, 6) : list.slice(0, 5);
  }, [keywordQuery]);

  if (!user) {
    return (
      <div className="flex-1 bg-blue-50/50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-blue-200 rounded-3xl p-8 text-center space-y-5 shadow-sm">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-white border border-blue-200 shadow-sm flex items-center justify-center overflow-hidden p-1">
            <RealIcon name="car" alt="Driver Portal" tile={false} className="w-full h-full rounded-xl" />
          </div>
          <div>
            <h2 className="text-2xl font-extrabold text-blue-950">B-Express Driver Portal</h2>
            <p className="text-sm text-slate-600 mt-2">
              Sign in with Google to register your Nakonde motorbike, taxi car, or ride truck, choose Weekly (7 Days) or Monthly (30 Days), and click Subscribe Now for instant Admin activation (Moto K{pricing.motoWeeklySubscriptionZmw ?? 60}/wk · Car K{pricing.weeklySubscriptionZmw}/wk · Truck K{pricing.truckWeeklySubscriptionZmw ?? 150}/wk).
            </p>
          </div>
          <button
            type="button"
            onClick={onRequireAuth}
            className="w-full min-h-[48px] bg-blue-700 hover:bg-blue-800 text-white font-bold text-sm rounded-xl transition-colors"
          >
            Continue with Google
          </button>
        </div>
      </div>
    );
  }

  if (loadingProfile) {
    return (
      <div className="flex-1 bg-blue-50/50 flex items-center justify-center p-6 text-sm text-blue-700 font-semibold">
        Loading Nakonde driver profile...
      </div>
    );
  }

  // Driver Registration Form (Supports Car & Motorcycle, gated by Admin allowNewDriverSignups)
  if (!driver) {
    if (!appConfig.allowNewDriverSignups) {
      return (
        <div className="flex-1 bg-blue-50/40 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-blue-200 rounded-3xl p-8 text-center space-y-4">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-white border border-blue-200 shadow-xs flex items-center justify-center p-2">
              <RealIcon name="shield" alt="Paused" tile={false} className="w-12 h-12" />
            </div>
            <h2 className="text-xl font-extrabold text-blue-950">Driver Signups Paused</h2>
            <p className="text-sm text-slate-600">
              New Nakonde driver applications are temporarily closed by the B-Express Administrator.
            </p>
          </div>
        </div>
      );
    }

    return (
      <div className="flex-1 overflow-y-auto bg-blue-50/40 py-8 px-4 sm:px-6">
        <div className="max-w-2xl mx-auto bg-white border border-blue-200 rounded-3xl p-6 sm:p-8 shadow-sm">
          <div className="mb-6">
            <span className="text-xs font-bold text-blue-600 uppercase tracking-wider">
              Nakonde Driver Onboarding
            </span>
            <h2 className="text-2xl font-extrabold text-blue-950 mt-1">
              Register as a B-Express Driver
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              Register your Nakonde Motorbike, Taxi Car, or Cargo Ride Truck, choose a 7-Day Weekly or 30-Day Monthly subscription, and click Subscribe Now so Admin can activate your account immediately.
            </p>
          </div>

          <form onSubmit={handleRegisterDriver} className="space-y-4">
            {/* Vehicle Type Selector (Motorbikes, Taxi Cars & Ride Trucks) */}
            <div>
              <label className="block text-xs font-bold text-blue-950 mb-1.5">Vehicle Type *</label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {appConfig.motorcyclesEnabled && (
                  <button
                    type="button"
                    onClick={() => {
                      setVehicleType('motorcycle');
                      setRideCategory(getDefaultRideCategoryForVehicleType('motorcycle'));
                    }}
                    className={`min-h-[56px] px-3 py-2.5 rounded-xl border-2 flex items-center justify-center gap-2 font-bold text-sm transition-colors ${
                      vehicleType === 'motorcycle'
                        ? 'bg-sky-600 text-white border-sky-600'
                        : 'bg-sky-50/40 text-blue-950 border-sky-200 hover:bg-sky-50'
                    }`}
                  >
                    <img
                      src={VEHICLE_CATEGORY_IMAGES.moto_budget}
                      alt="Motorbike"
                      referrerPolicy="no-referrer"
                      className="w-11 h-8 rounded-lg object-cover bg-white border border-white/40 shrink-0"
                    />
                    {appConfig.motoButtonText}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setVehicleType('car');
                    setRideCategory(getDefaultRideCategoryForVehicleType('car'));
                  }}
                  className={`min-h-[56px] px-3 py-2.5 rounded-xl border-2 flex items-center justify-center gap-2 font-bold text-sm transition-colors ${
                    vehicleType === 'car'
                      ? 'bg-blue-700 text-white border-blue-700'
                      : 'bg-blue-50/40 text-blue-950 border-blue-200 hover:bg-blue-50'
                  }`}
                >
                  <img
                    src={VEHICLE_CATEGORY_IMAGES.car_comfort}
                    alt="Taxi Car"
                    referrerPolicy="no-referrer"
                    className="w-11 h-8 rounded-lg object-cover bg-white border border-white/40 shrink-0"
                  />
                  {appConfig.carButtonText}
                </button>
                {(appConfig.trucksEnabled ?? true) && (
                  <button
                    type="button"
                    onClick={() => {
                      setVehicleType('truck');
                      setRideCategory(getDefaultRideCategoryForVehicleType('truck'));
                    }}
                    className={`min-h-[56px] px-3 py-2.5 rounded-xl border-2 flex items-center justify-center gap-2 font-bold text-sm transition-colors ${
                      vehicleType === 'truck'
                        ? 'bg-amber-600 text-white border-amber-600'
                        : 'bg-amber-50/50 text-amber-950 border-amber-200 hover:bg-amber-50'
                    }`}
                  >
                    <img
                      src={VEHICLE_CATEGORY_IMAGES.truck_canter}
                      alt="Ride Truck"
                      referrerPolicy="no-referrer"
                      className="w-11 h-8 rounded-lg object-cover bg-white border border-white/40 shrink-0"
                    />
                    {appConfig.truckButtonText || 'Ride Truck'}
                  </button>
                )}
              </div>
            </div>

            {/* Ride Price Tier Selector (Cheaper Ride / Standard Ride / Expensive Ride) */}
            <div>
              <label className="block text-xs font-bold text-blue-950 mb-1.5">
                Ride Tier Shown on Live Maps (Cheaper / Standard / Expensive) *
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {getCategoriesForVehicleType(vehicleType).map((cat) => {
                  const tier = getDriverRideTierInfo(cat.id);
                  const active = rideCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setRideCategory(cat.id)}
                      className={`p-2.5 rounded-xl border-2 flex items-center gap-2.5 text-left transition-all ${
                        active
                          ? 'bg-blue-50 border-blue-600 shadow-sm'
                          : 'bg-white border-slate-200 hover:border-blue-300'
                      }`}
                    >
                      <img
                        src={cat.image}
                        alt={cat.name}
                        className="w-12 h-9 rounded-lg object-contain bg-white border border-slate-100 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-blue-950 truncate">
                          {tier.rideTypeLabel}
                        </div>
                        <span
                          className="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-extrabold border"
                          style={{
                            background: tier.pillBg,
                            color: tier.pillText,
                            borderColor: tier.pillBorder,
                          }}
                        >
                          {tier.tierLabel}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Full Name *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Kelvin Mwansa"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Phone Number *</label>
                <input
                  type="tel"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="0977 123 456"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">NRC Number *</label>
                <input
                  type="text"
                  required
                  value={nrc}
                  onChange={(e) => setNrc(e.target.value)}
                  placeholder="123456/45/1"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Driver&apos;s License Number *</label>
                <input
                  type="text"
                  required
                  value={licenseNumber}
                  onChange={(e) => setLicenseNumber(e.target.value)}
                  placeholder="ZM-DL-88421"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {vehicleType === 'truck'
                    ? 'Truck Model & Capacity *'
                    : vehicleType === 'motorcycle'
                      ? 'Motorbike Model *'
                      : 'Car Model *'}
                </label>
                <input
                  type="text"
                  required
                  value={carModel}
                  onChange={(e) => setCarModel(e.target.value)}
                  placeholder={
                    vehicleType === 'truck'
                      ? 'Mitsubishi Fuso Canter 3T (White)'
                      : vehicleType === 'motorcycle'
                        ? 'Honda Ace 125 (Blue)'
                        : 'Toyota Corolla Axio (White)'
                  }
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {vehicleType === 'truck'
                    ? 'Truck Plate *'
                    : vehicleType === 'motorcycle'
                      ? 'Bike Plate *'
                      : 'Car Plate *'}
                </label>
                <input
                  type="text"
                  required
                  value={carPlate}
                  onChange={(e) => setCarPlate(e.target.value)}
                  placeholder="BAZ 4821"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600 font-mono uppercase"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Mobile Money Number (for customers paying you directly) *
                </label>
                <input
                  type="tel"
                  required
                  value={momoNumber}
                  onChange={(e) => setMomoNumber(e.target.value)}
                  placeholder="0977 123 456 (MTN / Airtel MoMo)"
                  className="w-full min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600"
                />
              </div>

              {appConfig.promoCodesEnabled && (
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1 flex items-center gap-1.5">
                    <RealIcon name="promoGift" alt="Promo" className="w-4 h-4" />
                    Promo / Referral Code (Optional — if a promoter referred you)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={referralPromoInput}
                      onChange={(e) => {
                        const clean = sanitizePromoCode(e.target.value);
                        setReferralPromoInput(clean);
                        if (verifiedReferralPromo && verifiedReferralPromo.code !== clean) {
                          setVerifiedReferralPromo(null);
                          setPromoVerifyMsg(null);
                        }
                      }}
                      placeholder="e.g. NAKONDE10"
                      className="flex-1 min-h-[44px] px-3.5 bg-blue-50/40 border border-blue-200 rounded-xl text-sm font-mono font-bold uppercase outline-none focus:border-blue-600"
                    />
                    <button
                      type="button"
                      disabled={promoVerifyBusy || !referralPromoInput.trim()}
                      onClick={() => void lookupReferralPromo(referralPromoInput)}
                      className="min-h-[44px] px-4 bg-blue-100 hover:bg-blue-200 disabled:opacity-50 text-blue-950 font-bold text-xs rounded-xl whitespace-nowrap"
                    >
                      {promoVerifyBusy ? '...' : 'Verify Code'}
                    </button>
                  </div>
                  {promoVerifyMsg && (
                    <p
                      className={`text-[11px] font-semibold mt-1 ${
                        promoVerifyMsg.type === 'ok' ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {promoVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
              <div className="border border-blue-200 rounded-2xl p-3.5 space-y-2.5">
                <span className="block text-xs font-semibold text-slate-700">Driver Face Photo *</span>
                <div className="flex items-center gap-3">
                  <img
                    src={driverPhoto}
                    alt="Driver face preview"
                    referrerPolicy="no-referrer"
                    className="w-14 h-14 rounded-xl object-cover border border-blue-200"
                  />
                  <label className="flex-1 min-h-[40px] px-3 bg-blue-50 hover:bg-blue-100 rounded-xl text-xs font-bold text-blue-900 flex items-center justify-center gap-1.5 cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    Upload Face Photo
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => handleImagePick(e, setDriverPhoto, setFormError)}
                    />
                  </label>
                </div>
              </div>

              <div className="border border-blue-200 rounded-2xl p-3.5 space-y-2.5">
                <span className="block text-xs font-semibold text-slate-700">
                  {vehicleType === 'truck'
                    ? 'Truck Photo *'
                    : vehicleType === 'motorcycle'
                      ? 'Motorbike Photo *'
                      : 'Car Photo *'}
                </span>
                <div className="flex items-center gap-3">
                  <img
                    src={carPhoto}
                    alt="Vehicle preview"
                    referrerPolicy="no-referrer"
                    className="w-16 h-14 rounded-xl object-cover border border-blue-200"
                  />
                  <label className="flex-1 min-h-[40px] px-3 bg-blue-50 hover:bg-blue-100 rounded-xl text-xs font-bold text-blue-900 flex items-center justify-center gap-1.5 cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    Upload Photo
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => handleImagePick(e, setCarPhoto, setFormError)}
                    />
                  </label>
                </div>
              </div>
            </div>

            {formError && (
              <div className="bg-red-50 border border-red-200 text-red-800 text-xs font-medium rounded-xl px-4 py-2.5">
                {formError}
              </div>
            )}

            <button
              type="submit"
              disabled={savingProfile}
              className="w-full min-h-[48px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-extrabold text-sm rounded-xl transition-colors"
            >
              {savingProfile ? 'Submitting Registration...' : 'Submit Driver Application'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const driverVehicle: VehicleType =
    driver.vehicleType === 'truck'
      ? 'truck'
      : driver.vehicleType === 'motorcycle'
        ? 'motorcycle'
        : 'car';
  const baseWeeklyFee = getSubscriptionAmountZmw('weekly', pricing, driverVehicle);
  const baseMonthlyFee = getSubscriptionAmountZmw('monthly', pricing, driverVehicle);
  const promoDiscountPct = verifiedReferralPromo?.discountPercent || 0;
  const weeklyFee = promoDiscountPct > 0 ? applyPromoDiscount(baseWeeklyFee, promoDiscountPct).finalPriceZmw : baseWeeklyFee;
  const monthlyFee = promoDiscountPct > 0 ? applyPromoDiscount(baseMonthlyFee, promoDiscountPct).finalPriceZmw : baseMonthlyFee;
  const carWeeklyFee = getSubscriptionAmountZmw('weekly', pricing, 'car');
  const carMonthlyFee = getSubscriptionAmountZmw('monthly', pricing, 'car');
  const motoWeeklyFee = getSubscriptionAmountZmw('weekly', pricing, 'motorcycle');
  const motoMonthlyFee = getSubscriptionAmountZmw('monthly', pricing, 'motorcycle');
  const truckWeeklyFee = getSubscriptionAmountZmw('weekly', pricing, 'truck');
  const truckMonthlyFee = getSubscriptionAmountZmw('monthly', pricing, 'truck');

  // STRICT ADMIN ACTIVATION, RENEWAL ESCALATION & DISPATCH LOCK GATE:
  // Any driver on an expired, inactive, pending, or blocked subscription state has their
  // active dispatch status locked and is prevented from proceeding until Admin grants approval.
  const subLock = evaluateDriverSubscriptionLock(driver, nowMs);
  const isEffectivelyExpired = subLock.reason === 'expired';

  // Non-Interference: Active navigation ALWAYS overrides passive subscription walls until ride finishes.
  if (!activeRide && subLock.locked) {
    const isAwaitingAdmin = subLock.isAwaitingAdmin;
    const isBlocked =
      !isAwaitingAdmin &&
      (driver.status === 'blocked' ||
        driver.subscriptionStatus === 'expired' ||
        isEffectivelyExpired);
    return (
      <div className="flex-1 overflow-y-auto bg-blue-50/40 py-8 px-4 sm:px-6">
        <div className="max-w-xl mx-auto bg-white border-2 border-blue-200 rounded-3xl p-6 sm:p-8 space-y-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div
              className={`w-14 h-14 rounded-2xl bg-white border-2 flex items-center justify-center shrink-0 p-1.5 shadow-xs ${
                isBlocked || isAwaitingAdmin ? 'border-red-300' : 'border-blue-200'
              }`}
            >
              <RealIcon name="shield" alt="Status" tile={false} className="w-10 h-10" />
            </div>
            <div>
              <span
                className={`inline-block text-[11px] font-extrabold uppercase tracking-wider px-2.5 py-0.5 rounded-md ${
                  isAwaitingAdmin
                    ? 'bg-amber-100 text-amber-950'
                    : isBlocked
                      ? 'bg-red-100 text-red-800'
                      : 'bg-blue-100 text-blue-800'
                }`}
              >
                {isAwaitingAdmin
                  ? 'Dispatch Locked · Awaiting Admin Approval'
                  : isBlocked
                    ? 'Subscription Expired · Dispatch Locked'
                    : 'Inactive · Admin Approval Required'}
              </span>
              <h2 className="text-xl font-extrabold text-blue-950 mt-1">
                {isAwaitingAdmin
                  ? 'Renewal Routed to Admin Panel'
                  : isBlocked
                    ? 'Subscription Expired · Renew Now'
                    : 'Choose Subscription Plan'}
              </h2>
            </div>
          </div>

          <p className="text-sm text-slate-600 leading-relaxed">
            {isAwaitingAdmin
              ? 'Your active dispatch status is locked while Admin reviews your subscription renewal. An urgent notification has been triggered in the Admin Panel — you cannot go online or accept rides until Admin approval is granted.'
              : isBlocked
                ? 'Your subscription period has expired and your dispatch status is locked. Submitting or updating a 7-Day Weekly or 30-Day Monthly renewal routes directly to the Admin Panel with an urgent alert for rapid approval.'
                : 'Choose either 7 Days (Weekly) or 30 Days (Monthly) and submit your request. Your dispatch status remains locked until Admin reviews and activates your account.'}
          </p>

          <div className="bg-blue-50/60 border border-blue-200 rounded-2xl p-4 flex items-center gap-3.5">
            <img
              src={driver.driverPhoto || DEFAULT_DRIVER_PHOTO}
              alt={driver.name}
              referrerPolicy="no-referrer"
              className="w-14 h-14 rounded-2xl object-cover border-2 border-blue-600 shrink-0"
            />
            <div className="min-w-0 flex-1 text-xs space-y-1">
              <div className="text-sm font-extrabold text-blue-950 truncate">{driver.name}</div>
              <div className="text-slate-700 font-semibold flex items-center gap-1.5">
                <RealIcon
                  name={
                    driverVehicle === 'truck'
                      ? 'truck'
                      : driverVehicle === 'motorcycle'
                        ? 'moto'
                        : 'car'
                  }
                  alt={formatVehicleTypeLabel(driverVehicle)}
                  className="w-6 h-4"
                />
                {driver.carModel} · <span className="font-mono font-bold">{driver.carPlate}</span>
              </div>
              <div className="text-slate-500 font-mono">
                NRC: {driver.nrc} · License: {driver.licenseNumber}
              </div>
            </div>
          </div>

          {/* Motorbike, Taxi Car & Ride Truck Subscription Pricing Summary */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
            <div
              className={`rounded-xl border p-3 ${
                driverVehicle === 'motorcycle'
                  ? 'bg-sky-50 border-sky-600 ring-1 ring-sky-500'
                  : 'bg-slate-50 border-slate-200 opacity-85'
              }`}
            >
              <div className="font-extrabold text-blue-950 flex items-center gap-1.5">
                <RealIcon name="moto" alt="Motorbike Plans" className="w-6 h-4" /> Motorbike
              </div>
              <div className="font-mono font-bold text-sky-900 mt-1">
                K{motoWeeklyFee}/wk · K{motoMonthlyFee}/mo
              </div>
            </div>
            <div
              className={`rounded-xl border p-3 ${
                driverVehicle === 'car'
                  ? 'bg-blue-50 border-blue-500 ring-1 ring-blue-500'
                  : 'bg-slate-50 border-slate-200 opacity-85'
              }`}
            >
              <div className="font-extrabold text-blue-950 flex items-center gap-1.5">
                <RealIcon name="car" alt="Car Plans" className="w-6 h-4" /> Taxi Car
              </div>
              <div className="font-mono font-bold text-blue-900 mt-1">
                K{carWeeklyFee}/wk · K{carMonthlyFee}/mo
              </div>
            </div>
            <div
              className={`rounded-xl border p-3 ${
                driverVehicle === 'truck'
                  ? 'bg-amber-50 border-amber-600 ring-1 ring-amber-500'
                  : 'bg-slate-50 border-slate-200 opacity-85'
              }`}
            >
              <div className="font-extrabold text-amber-950 flex items-center gap-1.5">
                <RealIcon name="truck" alt="Ride Truck Plans" className="w-6 h-4" /> Ride Truck
              </div>
              <div className="font-mono font-bold text-amber-900 mt-1">
                K{truckWeeklyFee}/wk · K{truckMonthlyFee}/mo
              </div>
            </div>
          </div>

          <SubscriptionCalendar
            driverStatus={isBlocked || isAwaitingAdmin ? 'blocked' : driver.status}
            subscriptionStatus={isEffectivelyExpired ? 'expired' : driver.subscriptionStatus}
            subscriptionPlan={driver.subscriptionPlan}
            startDate={driver.subscriptionStartDate}
            endDate={driver.subscriptionEndDate}
            nowMs={nowMs}
            compact={true}
          />

          {paymentStatusMsg && (
            <div className="bg-blue-50 border border-blue-300 rounded-2xl p-3.5 text-xs text-blue-950 font-semibold">
              {paymentStatusMsg}
            </div>
          )}

          {/* Plan Selection & Admin Approval Lock Gate */}
          {isAwaitingAdmin ? (
            <div className="bg-amber-50 border-2 border-amber-400 rounded-2xl p-4 text-xs text-amber-950 font-semibold space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span>
                  Pending Escalated Plan:{' '}
                  <span className="font-extrabold">
                    {driver.subscriptionPlan === 'monthly'
                      ? 'Monthly Subscription (30 Days)'
                      : 'Weekly Subscription (7 Days)'}
                  </span>
                </span>
                <span className="px-2 py-0.5 rounded bg-red-700 text-white text-[10px] font-extrabold uppercase">
                  Dispatch Locked · Pending Admin
                </span>
              </div>
              <div className="text-slate-700 font-normal">
                Your renewal request has been routed directly to the Admin Panel with an immediate notification. Active dispatch stays locked until Admin grants approval.
              </div>
              <div className="pt-2 flex flex-wrap items-center justify-between gap-2 border-t border-amber-200">
                <span className="text-blue-950 font-bold">
                  Admin Contact:{' '}
                  <span className="font-mono font-extrabold">
                    {pricing.adminMomoNumber || ADMIN_CONTACT_PHONE}
                  </span>
                </span>
                <a
                  href={`tel:${(pricing.adminMomoNumber || ADMIN_CONTACT_PHONE).replace(/\s+/g, '')}`}
                  className="px-3 py-1.5 bg-blue-700 hover:bg-blue-800 text-white rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1.5"
                >
                  <RealIcon name="phone" alt="Call Admin" className="w-4 h-4" />
                  Call Admin
                </a>
              </div>
            </div>
          ) : (
            <form
              onSubmit={handleSubmitSubscriptionRequest}
              className="border border-blue-300 rounded-2xl p-4 bg-white space-y-3.5"
            >
              <div className="text-sm font-extrabold text-blue-950">
                Choose {isBlocked ? 'Renewal' : 'Subscription'} Plan ({formatVehicleTypeLabel(driverVehicle)})
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setSelectedPlan('weekly')}
                  className={`p-3.5 rounded-xl border-2 text-left transition-colors ${
                    selectedPlan === 'weekly'
                      ? 'bg-blue-700 text-white border-blue-700'
                      : 'bg-white text-blue-950 border-blue-200 hover:bg-blue-50'
                  }`}
                >
                  <div className="text-xs font-extrabold">Weekly (7 Days)</div>
                  <div className="text-lg font-extrabold font-mono mt-0.5">K{weeklyFee}</div>
                  <div
                    className={`text-[10px] mt-0.5 ${
                      selectedPlan === 'weekly' ? 'text-blue-100' : 'text-slate-500'
                    }`}
                  >
                    7-day calendar countdown
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedPlan('monthly')}
                  className={`p-3.5 rounded-xl border-2 text-left transition-colors ${
                    selectedPlan === 'monthly'
                      ? 'bg-blue-700 text-white border-blue-700'
                      : 'bg-white text-blue-950 border-blue-200 hover:bg-blue-50'
                  }`}
                >
                  <div className="text-xs font-extrabold">Monthly (30 Days)</div>
                  <div className="text-lg font-extrabold font-mono mt-0.5">K{monthlyFee}</div>
                  <div
                    className={`text-[10px] mt-0.5 ${
                      selectedPlan === 'monthly' ? 'text-blue-100' : 'text-slate-500'
                    }`}
                  >
                    30-day calendar countdown
                  </div>
                </button>
              </div>

              {appConfig.promoCodesEnabled && (
                <div className="bg-blue-50/50 border border-blue-200 rounded-xl p-3 space-y-2">
                  <label className="block text-[11px] font-bold text-blue-950 flex items-center gap-1.5">
                    <RealIcon name="promoGift" alt="Promo" className="w-4 h-4" />
                    Promo Code (Optional · 10% Off Plan)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={referralPromoInput}
                      onChange={(e) => {
                        const clean = sanitizePromoCode(e.target.value);
                        setReferralPromoInput(clean);
                        if (verifiedReferralPromo && verifiedReferralPromo.code !== clean) {
                          setVerifiedReferralPromo(null);
                          setPromoVerifyMsg(null);
                        }
                      }}
                      placeholder={driver.referralPromoCode || 'e.g. NAKONDE10'}
                      className="flex-1 min-h-[38px] px-3 bg-white border border-blue-200 rounded-lg text-xs font-mono font-bold uppercase outline-none focus:border-blue-600"
                    />
                    <button
                      type="button"
                      disabled={promoVerifyBusy || !referralPromoInput.trim()}
                      onClick={() => void lookupReferralPromo(referralPromoInput)}
                      className="min-h-[38px] px-3 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white font-bold text-xs rounded-lg"
                    >
                      {promoVerifyBusy ? '...' : 'Apply'}
                    </button>
                  </div>
                  {promoVerifyMsg && (
                    <p
                      className={`text-[11px] font-semibold ${
                        promoVerifyMsg.type === 'ok' ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {promoVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}

              {subError && <p className="text-xs text-red-700 font-medium">{subError}</p>}

              <button
                type="submit"
                disabled={submittingPayment}
                className="w-full min-h-[48px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white rounded-xl text-sm font-extrabold transition-colors"
              >
                {submittingPayment
                  ? 'Sending Subscription Request...'
                  : `Subscribe Now (${selectedPlan === 'monthly' ? '30 Days' : '7 Days'} · K${selectedPlan === 'monthly' ? monthlyFee : weeklyFee})`}
              </button>

              <div className="pt-2 border-t border-blue-100 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-600 font-semibold">
                  Admin Contact:{' '}
                  <span className="font-mono font-extrabold text-blue-950">
                    {pricing.adminMomoNumber || ADMIN_CONTACT_PHONE}
                  </span>
                </span>
                <a
                  href={`tel:${(pricing.adminMomoNumber || ADMIN_CONTACT_PHONE).replace(/\s+/g, '')}`}
                  className="px-2.5 py-1 bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-900 rounded-lg text-[11px] font-bold inline-flex items-center gap-1"
                >
                  <RealIcon name="phone" alt="Call Admin" className="w-4 h-4" />
                  Call Admin
                </a>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  const validDriverCoords: LatLngLiteral | null = resolveFirstValidCoord(
    liveDriverCoords,
    driver ? { lat: driver?.lat, lng: driver?.lng } : null
  );
  const currentDriverCoords: LatLngLiteral = validDriverCoords ?? NAKONDE_CENTER;

  const currentPlanLabel =
    driver?.subscriptionPlan === 'monthly' ? 'Monthly (30 Days)' : 'Weekly (7 Days)';

  return (
    <div className="flex-1 overflow-y-auto bg-blue-50/30">
      {/* Persistent Non-Dismissible Pinned Driver HUD Strip (stays visible even while viewing the map) */}
      {activeRide && (() => {
        const isDropoffPhase = isDropoffPhaseStatus(activeRide.status);
        const isAwaitingNavStart = activeRide.status === 'picked_up';
        const hudTargetCoord = extractRidePointCoord(
          activeRide,
          isDropoffPhase ? 'dropoff' : 'pickup'
        );
        const hudMetrics = computeSafeDriveMetrics(
          currentDriverCoords,
          hudTargetCoord,
          activeTripRouteMetrics,
          driver?.vehicleType || 'car',
          { allowZeroPickupEta: !isDropoffPhase, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
        );
        return (
          <div
            className={`sticky top-0 z-40 px-4 py-2.5 shadow-md border-b-2 flex flex-wrap items-center justify-between gap-2 text-white ${
              isDropoffPhase
                ? 'bg-emerald-700 border-emerald-400'
                : activeRide.status === 'arriving' || hudMetrics.etaMins === 0
                  ? 'bg-amber-600 border-amber-300'
                  : 'bg-blue-800 border-blue-400'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Lock className="w-4 h-4 text-amber-300 shrink-0" />
              <div className="min-w-0">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-white/90">
                  {isAwaitingNavStart
                    ? 'Pickup Confirmed · Ready to Start Drop-off Navigation'
                    : isDropoffPhase
                      ? 'Drop-off Navigation Active · Green Route'
                      : activeRide.status === 'arriving' || hudMetrics.etaMins === 0
                        ? 'Pickup Zone Reached (0m ETA) · HUD Locked'
                        : 'Pickup HUD Locked · Blue Route'}
                </div>
                <div className="text-xs sm:text-sm font-extrabold truncate">
                  {isDropoffPhase
                    ? `Drop-off: ${activeRide.dropoffName || 'Destination'}`
                    : `Pick up ${activeRide.customerName || 'Passenger'} · ${activeRide.pickupName || 'Pickup'}`}{' '}
                  <span className="font-mono text-amber-200">
                    ({hudMetrics.etaLabel} · {safeFormatNumber(hudMetrics.distanceKm, 1, '0.1')} km)
                  </span>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {activeRide.status === 'in_progress' ? (
                <>
                  <button
                    type="button"
                    disabled={tripActionBusy}
                    onClick={() => void handleCompleteActiveTrip()}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold text-xs inline-flex items-center gap-1.5 shadow-xs transition-colors disabled:opacity-60"
                  >
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{tripActionBusy ? 'Completing...' : 'Arrived at Your Destination'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={tripActionBusy}
                    onClick={() => void handleCancelActiveTrip()}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-xs inline-flex items-center gap-1.5 shadow-xs transition-colors disabled:opacity-60"
                  >
                    <XCircle className="w-4 h-4 shrink-0" />
                    <span>{tripActionBusy ? 'Cancelling...' : 'Cancel Navigation'}</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={tripActionBusy || isAwaitingNavStart}
                    onClick={() => void handleConfirmPassengerPickup()}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-blue-500 hover:bg-blue-400 text-white font-extrabold text-xs inline-flex items-center gap-1.5 shadow-xs transition-colors disabled:opacity-60"
                  >
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{isAwaitingNavStart ? 'Customer Picked Up' : 'Pick Up Customer'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={tripActionBusy || !isAwaitingNavStart}
                    onClick={() => void handleStartDestinationNavigation()}
                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-extrabold text-xs inline-flex items-center gap-1.5 shadow-xs transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Navigation className="w-4 h-4 shrink-0" />
                    <span>{tripActionBusy ? 'Starting...' : 'Start Navigation'}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Automatic Compact Post-Accept Screen ("Small Screen"): Customer Face + 2 Sequential Buttons */}
      {activeRide && (isPickupPhaseStatus(activeRide.status) || activeRide.status === 'picked_up') && (() => {
        const customerPickedUp = activeRide.status === 'picked_up';
        const pickupCoord = extractRidePointCoord(activeRide, 'pickup');
        const pickupMetrics = computeSafeDriveMetrics(
          currentDriverCoords,
          pickupCoord,
          activeTripRouteMetrics,
          driver?.vehicleType || 'car',
          { allowZeroPickupEta: true, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
        );
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Customer Pickup Confirmation"
            className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border-2 border-blue-600 overflow-hidden">
              {/* Top Header */}
              <div
                className={`px-5 py-3.5 text-white flex items-center justify-between gap-2 ${
                  customerPickedUp ? 'bg-emerald-700' : 'bg-blue-700'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold uppercase tracking-wider text-white/85">
                    {customerPickedUp
                      ? 'Step 2 of 2 · Ready to Navigate'
                      : 'Ride Accepted · Step 1 of 2'}
                  </div>
                  <div className="text-sm font-extrabold truncate">
                    {customerPickedUp ? 'Customer Picked Up' : 'Pick Up Your Customer'}
                  </div>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-white/20 font-mono text-xs font-extrabold shrink-0">
                  K{Math.round(activeRide.priceZmw ?? 0)}
                </span>
              </div>

              {/* Customer Face Portrait & Trip Summary */}
              <div className="p-5 space-y-4">
                <div className="flex flex-col items-center text-center space-y-2.5">
                  <div className="relative">
                    <img
                      src={activeRide.customerPhoto || DEFAULT_DRIVER_PHOTO}
                      alt={activeRide.customerName || 'Customer'}
                      referrerPolicy="no-referrer"
                      className={`w-24 h-24 rounded-2xl object-cover border-4 shadow-md ${
                        customerPickedUp ? 'border-emerald-500' : 'border-blue-500'
                      }`}
                    />
                    {customerPickedUp && (
                      <span className="absolute -bottom-2 -right-2 w-7 h-7 rounded-full bg-emerald-600 text-white flex items-center justify-center border-2 border-white shadow">
                        <CheckCircle2 className="w-4 h-4" />
                      </span>
                    )}
                  </div>
                  <div>
                    <h3 className="text-lg font-extrabold text-blue-950 leading-tight">
                      {activeRide.customerName || 'Nakonde Customer'}
                    </h3>
                    <p className="text-xs font-semibold text-slate-500 mt-0.5">
                      {customerPickedUp
                        ? 'Customer is on board — tap Start Navigation'
                        : `~${pickupMetrics.etaLabel} · ${safeFormatNumber(pickupMetrics.distanceKm, 1, '0.1')} km to pickup`}
                    </p>
                  </div>
                  {activeRide.customerPhone && (
                    <a
                      href={`tel:${activeRide.customerPhone.replace(/\s+/g, '')}`}
                      className="px-3.5 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-900 text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors"
                    >
                      <RealIcon name="phone" alt="Call Customer" className="w-3.5 h-3.5" />
                      <span>Call {activeRide.customerPhone}</span>
                    </a>
                  )}
                </div>

                {/* Pickup & Destination Compact Box */}
                <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3 space-y-2 text-xs">
                  <div className="flex items-start gap-2">
                    <MapPin className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="text-[10px] font-bold uppercase text-slate-400">Pickup</div>
                      <div className="font-bold text-slate-900 truncate">
                        {activeRide.pickupName || 'Customer Location'}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-start gap-2 border-t border-slate-200 pt-2">
                    <Navigation className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="text-[10px] font-bold uppercase text-slate-400">Destination</div>
                      <div className="font-bold text-slate-900 truncate">
                        {activeRide.dropoffName || 'Destination'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Two Sequential Action Buttons */}
                <div className="space-y-2.5 pt-1">
                  {/* Button 1: Pick Up Customer (First command after accepting) */}
                  <button
                    type="button"
                    disabled={tripActionBusy || customerPickedUp}
                    onClick={() => void handleConfirmPassengerPickup()}
                    className={`w-full min-h-[52px] px-4 py-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm transition-colors ${
                      customerPickedUp
                        ? 'bg-emerald-100 text-emerald-900 border-2 border-emerald-400 cursor-default'
                        : 'bg-blue-700 hover:bg-blue-800 active:bg-blue-900 text-white disabled:opacity-60'
                    }`}
                  >
                    <CheckCircle2 className="w-5 h-5 shrink-0" />
                    <span>
                      {customerPickedUp
                        ? 'Customer Picked Up'
                        : tripActionBusy
                          ? 'Confirming Pickup...'
                          : 'Pick Up Customer'}
                    </span>
                  </button>

                  {/* Button 2: Start Navigation (Locked until Pick Up Customer is clicked) */}
                  <button
                    type="button"
                    disabled={tripActionBusy || !customerPickedUp}
                    onClick={() => void handleStartDestinationNavigation()}
                    className={`w-full min-h-[52px] px-4 py-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 shadow-sm transition-colors ${
                      customerPickedUp
                        ? 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white disabled:opacity-60'
                        : 'bg-slate-200 text-slate-400 border border-slate-300 cursor-not-allowed'
                    }`}
                  >
                    {customerPickedUp ? (
                      <Navigation className="w-5 h-5 shrink-0" />
                    ) : (
                      <Lock className="w-4 h-4 shrink-0" />
                    )}
                    <span>
                      {tripActionBusy && customerPickedUp
                        ? 'Starting Navigation...'
                        : 'Start Navigation'}
                    </span>
                  </button>
                  {!customerPickedUp && (
                    <p className="text-[11px] text-center font-semibold text-slate-500">
                      Tap &ldquo;Pick Up Customer&rdquo; first to unlock Start Navigation.
                    </p>
                  )}
                </div>

                {/* Secondary Cancel Option */}
                <button
                  type="button"
                  disabled={tripActionBusy}
                  onClick={() => void handleCancelActiveTrip()}
                  className="w-full py-2 rounded-xl text-xs font-extrabold text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
                >
                  {tripActionBusy ? 'Cancelling...' : 'Cancel Ride'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5">
        {/* Top Axis: Active Navigation Override HUD OR Standby Driver Controls */}
        <div className="bg-white border border-blue-200 rounded-3xl overflow-hidden shadow-sm">
          {/* Driver Header & Online Switch (Passive tier/subscription/tab controls hidden during Active Navigation) */}
          <div className="p-4 sm:p-5 border-b border-blue-100 space-y-3">
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src={driver.driverPhoto || DEFAULT_DRIVER_PHOTO}
                alt={driver.name}
                referrerPolicy="no-referrer"
                className="w-11 h-11 rounded-xl object-cover border-2 border-blue-600 shrink-0"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-sm font-extrabold text-blue-950 truncate">{driver.name}</h2>
                  <RealIcon
                    name={
                      driver.vehicleType === 'truck'
                        ? 'truck'
                        : driver.vehicleType === 'motorcycle'
                          ? 'moto'
                          : 'car'
                    }
                    alt={formatVehicleTypeLabel(driver.vehicleType)}
                    className="w-6 h-4 shrink-0"
                  />
                </div>
                <p className="text-[11px] text-slate-600 truncate">
                  {driver.carModel} · <span className="font-mono font-bold text-blue-950">{driver.carPlate}</span>
                </p>
                <p className="text-[10px] font-bold text-blue-700 font-mono">
                  ★ {((driver?.ratingCount ?? 0) > 0 ? driver?.ratingAvg ?? 5 : 5)?.toFixed(1) ?? '5.0'} · {driver?.totalRides ?? 0} trips
                </p>
              </div>
            </div>

            {activeRide ? (
              <span className="min-h-[38px] px-3 rounded-xl bg-amber-600 text-white font-extrabold text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-xs">
                <Lock className="w-3.5 h-3.5 text-amber-200" />
                <span>
                  {activeRide.status === 'in_progress'
                    ? 'IN TRANSIT · NAV'
                    : activeRide.status === 'picked_up'
                      ? 'IN TRANSIT · PICKED UP'
                      : 'IN TRANSIT · PICKUP'}
                </span>
              </span>
            ) : (
              <button
                type="button"
                onClick={handleToggleOnline}
                disabled={!subActive}
                className={`min-h-[40px] px-3.5 rounded-xl font-extrabold text-xs flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  driver.isOnline && subActive
                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                    : 'bg-blue-100 text-blue-900 hover:bg-blue-200 disabled:opacity-60'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                {driver.isOnline && subActive ? 'AVAILABLE' : 'OFFLINE'}
              </button>
            )}
          </div>

          {/* Ride Price Tier Switcher (Passive — hidden while Active Navigation is locked) */}
          {!activeRide && (() => {
            const activeCategory = resolveDriverRideCategory(driver);
            const tiers = getCategoriesForVehicleType(driver.vehicleType || 'car');
            return (
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
                <span className="text-[11px] font-extrabold text-slate-700">
                  Map Ride Tier:
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {tiers.map((cat) => {
                    const info = getDriverRideTierInfo(cat.id);
                    const isSelected = activeCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        disabled={savingRideTier}
                        onClick={() => void handleUpdateDriverRideCategory(cat.id)}
                        className={`px-2 py-1 rounded-lg text-[10.5px] font-extrabold border transition-all ${
                          isSelected
                            ? 'ring-2 ring-blue-500 shadow-xs'
                            : 'opacity-75 hover:opacity-100 bg-white border-slate-200 text-slate-700'
                        }`}
                        style={
                          isSelected
                            ? {
                                background: info.pillBg,
                                color: info.pillText,
                                borderColor: info.pillBorder,
                              }
                            : undefined
                        }
                      >
                        {info.shortBadge}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {/* Subscription Status Banner (Passive — hidden while Active Navigation is locked) */}
          {!activeRide && (!subActive ? (
            <div className="bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-xs text-red-900 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                <span className="font-semibold truncate">
                  {driver.subscriptionStatus === 'pending' || driver.subscriptionStatus === 'code_issued'
                    ? `${currentPlanLabel} request sent — awaiting Admin activation`
                    : driver.subscriptionStatus === 'expired'
                      ? 'SUBSCRIPTION EXPIRED — Subscribe Now'
                      : 'Weekly / Monthly Subscription Required'}
                </span>
              </div>
              {driver.subscriptionStatus !== 'pending' && driver.subscriptionStatus !== 'code_issued' && (
                <button
                  type="button"
                  onClick={() => setActiveTab('subscription')}
                  className="px-2.5 py-1 bg-blue-700 text-white font-bold rounded-lg text-[11px] shrink-0"
                >
                  Subscribe Now
                </button>
              )}
            </div>
          ) : (
            <div className="bg-emerald-50 border-2 border-emerald-400 rounded-xl px-3 py-2 text-xs text-emerald-950 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-extrabold text-emerald-800">
                  {currentPlanLabel} Activated
                </span>
                <span className="font-mono font-extrabold tabular-nums text-emerald-700">
                  {formatSubscriptionCountdown(driver.subscriptionEndDate, nowMs)}
                </span>
              </div>
              <div className="text-[11px] font-bold text-emerald-900">
                {subscriptions.find((s) => s.status === 'active')?.approvalMessage ||
                  'Congratulations for the subscription! Your B-Express driver account is now activated and ready to go online.'}
              </div>
            </div>
          ))}

          {/* Sub-navigation Tabs (Hidden while Active Navigation overrides passive views) */}
          {!activeRide && (
            <div className="grid grid-cols-2 gap-1 p-1 bg-blue-50 rounded-xl border border-blue-100">
              <button
                type="button"
                onClick={() => setActiveTab('dispatch')}
                className={`min-h-[36px] rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-1.5 ${
                  activeTab === 'dispatch'
                    ? 'bg-blue-700 text-white shadow-sm'
                    : 'text-blue-900 hover:bg-blue-100/70'
                }`}
              >
                <span>Dispatch</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('subscription')}
                className={`min-h-[36px] rounded-lg text-xs font-bold transition-colors ${
                  activeTab === 'subscription'
                    ? 'bg-blue-700 text-white shadow-sm'
                    : 'text-blue-900 hover:bg-blue-100/70'
                }`}
              >
                Plans &amp; Promo
              </button>
            </div>
          )}
        </div>

        {/* Scrollable Tab Content */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 space-y-3.5">
          {(activeRide || activeTab === 'dispatch') && (
            <>
              {tripNotice && (
                <div className="bg-blue-950 text-white rounded-2xl px-4 py-2.5 text-xs font-bold flex items-center justify-between gap-3 shadow-xs">
                  <span>{tripNotice}</span>
                  <button
                    type="button"
                    onClick={() => setTripNotice(null)}
                    className="px-2 py-0.5 rounded-lg bg-white/15 hover:bg-white/25 text-[11px] font-extrabold shrink-0"
                  >
                    Dismiss
                  </button>
                </div>
              )}

              {/* One-Shot Incoming Ride Offer Banner (Accept -> Blue Pickup Panel, Deny -> Permanent Cancel) */}
              {incomingOffer && !activeRide && (() => {
                const secsLeft =
                  typeof incomingOffer?.offerExpiresAt === 'number' &&
                  Number.isFinite(incomingOffer.offerExpiresAt) &&
                  incomingOffer.offerExpiresAt > 0
                    ? Math.max(0, Math.ceil((incomingOffer.offerExpiresAt - nowMs) / 1000))
                    : 60;
                const offerMetrics = computeSafeDriveMetrics(
                  currentDriverCoords,
                  extractRidePointCoord(incomingOffer, 'pickup'),
                  null,
                  driver?.vehicleType || 'car'
                );
                return (
                  <div
                    ref={incomingOfferCardRef}
                    className="rounded-2xl border-2 border-amber-400 bg-gradient-to-br from-blue-950 via-blue-900 to-blue-950 text-white p-4 shadow-lg space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <div className="w-9 h-9 rounded-xl bg-amber-400 text-slate-950 flex items-center justify-center shrink-0">
                          <BellRing className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-300">
                            {offerMetrics.distanceKm <= 5
                              ? `Nearest Driver Dispatch · ${safeFormatNumber(offerMetrics.distanceKm, 1, '0.1')} km from you`
                              : `Online Active Driver Dispatch · ${safeFormatNumber(offerMetrics.distanceKm, 1, '0.1')} km away`}
                          </div>
                          <div className="text-sm font-extrabold">
                            {incomingOffer?.customerName || 'Nakonde Passenger'}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-1 rounded-lg bg-white/15 font-mono text-xs font-extrabold">
                          K{Math.round(incomingOffer?.priceZmw ?? 0)}
                        </span>
                        <span className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-mono text-xs font-extrabold inline-flex items-center gap-1">
                          <Clock className="w-3.5 h-3.5" />
                          {secsLeft}s
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs bg-white/10 rounded-xl p-3">
                      <div className="flex items-start gap-1.5 min-w-0">
                        <MapPin className="w-4 h-4 text-sky-300 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase font-bold text-blue-200">
                            Pickup (~{offerMetrics.etaLabel} · {safeFormatNumber(offerMetrics.distanceKm, 1, '0.1')} km away)
                          </div>
                          <div className="font-extrabold truncate">
                            {incomingOffer?.pickupName || 'Customer Location'}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-start gap-1.5 min-w-0">
                        <Navigation className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase font-bold text-blue-200">
                            Destination ({safeFormatNumber(incomingOffer?.distanceKm, 1, '1.0')} km trip)
                          </div>
                          <div className="font-extrabold truncate">
                            {incomingOffer?.dropoffName || 'Destination'}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        disabled={tripActionBusy}
                        onClick={() => void handleAcceptOffer(incomingOffer)}
                        className="min-h-[48px] px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-60"
                      >
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>{tripActionBusy ? 'Accepting...' : 'Accept Ride'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={tripActionBusy}
                        onClick={() => void handleDenyOffer(incomingOffer)}
                        className="min-h-[48px] px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-sm flex items-center justify-center gap-1.5 shadow-sm transition-colors disabled:opacity-60"
                      >
                        <XCircle className="w-4 h-4 shrink-0" />
                        <span>Deny &amp; Cancel</span>
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Dedicated Driver Acceptance Control Panel (Real-Time Coords, Exact Drive Time, Navigate/Pick Up/Start Trip, & Integrated Legacy Navigation) */}
              {activeRide && (
                <div ref={controlPanelSectionRef}>
                  <DriverAcceptanceControlPanel
                    ride={activeRide}
                    driverCoords={currentDriverCoords}
                    customerCoords={(() => {
                      const liveCustRec =
                        activeRide.customerId && isPickupPhaseStatus(activeRide.status)
                          ? liveBackendLocations[activeRide.customerId]
                          : undefined;
                      if (
                        liveCustRec &&
                        liveCustRec.role === 'customer' &&
                        Date.now() - liveCustRec.updatedAt <= 5 * 60 * 1000 &&
                        isValidGeoCoord({ lat: liveCustRec.lat, lng: liveCustRec.lng })
                      ) {
                        return { lat: liveCustRec.lat, lng: liveCustRec.lng };
                      }
                      return extractRidePointCoord(activeRide, 'pickup');
                    })()}
                    dropoffCoords={extractRidePointCoord(activeRide, 'dropoff')}
                    routeMetrics={activeTripRouteMetrics}
                    vehicleType={driver?.vehicleType || 'car'}
                    navAutoStartSignal={navAutoStartSignal}
                    actionBusy={tripActionBusy}
                    onNavigate={() => void handleNavigateActiveRide()}
                    onPickUp={() => void handlePickUpCustomer()}
                    onConfirmPickup={() => void handleConfirmPassengerPickup()}
                    onStartTrip={() => void handleStartDestinationNavigation()}
                    onCompleteTrip={() => void handleCompleteActiveTrip()}
                    onCancelRide={() => void handleCancelActiveTrip()}
                  />
                </div>
              )}

              {/* Post-Trip Payment Confirmation */}
              {paymentPendingRide && !activeRide && (
                <div className="rounded-2xl border-2 border-emerald-500 bg-emerald-50/70 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">
                        Trip Completed · Confirm Payment
                      </div>
                      <div className="text-sm font-extrabold text-blue-950">
                        {paymentPendingRide?.customerName || 'Passenger'} · K
                        {Math.round(paymentPendingRide?.priceZmw ?? 0)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPaymentPendingRide(null)}
                      className="text-xs font-bold text-slate-500 hover:text-slate-800"
                    >
                      Close
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={tripActionBusy}
                      onClick={() => void handleMarkTripPaid(paymentPendingRide, 'cash')}
                      className="min-h-[42px] px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs transition-colors disabled:opacity-60"
                    >
                      Cash Received
                    </button>
                    <button
                      type="button"
                      disabled={tripActionBusy}
                      onClick={() => void handleMarkTripPaid(paymentPendingRide, 'momo')}
                      className="min-h-[42px] px-3 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white font-extrabold text-xs transition-colors disabled:opacity-60"
                    >
                      MoMo Received
                    </button>
                  </div>
                </div>
              )}

              {/* Passive Standby GPS / Background Setup / Stand Locator Panel (Hidden during Active Navigation) */}
              {!activeRide && (
              <div className="border border-blue-200 rounded-2xl p-3.5 bg-blue-50/40 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-blue-950">
                    <RealIcon name="mapPin" alt="Live GPS" className="w-5 h-5" />
                    <h3 className="text-xs font-extrabold">
                      {!driver.isOnline || !subActive
                        ? 'Currently Offline'
                        : driver.isMoving
                          ? `Online · Moving (${driver.speedKmh ?? 0} km/h) · Voiceover Audio Armed`
                          : 'Online · Ready for Ride Requests · Voiceover Audio Armed'}
                    </h3>
                  </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => scanDriverGps(true)}
                          className={`min-h-[38px] px-3 border rounded-xl text-xs font-extrabold flex items-center gap-1.5 transition-colors shadow-xs ${
                            gpsStatus === 'active'
                              ? 'bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white'
                              : 'bg-blue-700 hover:bg-blue-800 border-blue-700 text-white'
                          }`}
                        >
                          <Crosshair
                            className={`w-3.5 h-3.5 ${scanningGps ? 'animate-spin' : ''}`}
                          />
                          {scanningGps
                            ? 'Synchronizing GPS...'
                            : gpsStatus === 'active'
                              ? `GPS Synchronized${gpsAccuracyMeters ? ` ±${gpsAccuracyMeters}m` : ''}`
                              : 'Synchronize GPS'}
                        </button>
                      </div>
                    </div>

                    {!dismissedGpsPrompt && gpsStatus !== 'active' && (
                      <GpsPermissionPrompt
                        role="driver"
                        permissionState={gpsPermissionState}
                        gpsStatus={scanningGps ? 'scanning' : gpsStatus}
                        failureReason={gpsFailureReason}
                        onEnableContinuousGps={() => scanDriverGps(true)}
                        onDismiss={() => setDismissedGpsPrompt(true)}
                      />
                    )}

                    {dismissedGpsPrompt && gpsFailureReason && gpsStatus === 'off' && (
                      <div className="bg-amber-50 border border-amber-300 rounded-xl px-3 py-2 text-[11px] font-semibold text-amber-950">
                        {gpsFailureReason}
                      </div>
                    )}

                    {driver.isOnline && subActive && driver.isMoving && (
                      <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-[11px] text-emerald-900">
                        <span className="font-semibold">
                          Live movement & rounding active — your phone will ring for the nearest passenger requests.
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleMarkParkedStationary()}
                          className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg shrink-0"
                        >
                          Mark Parked
                        </button>
                      </div>
                    )}

                    <div className="text-[11px] font-semibold text-blue-800 bg-white border border-blue-100 rounded-xl px-3 py-2 flex items-center gap-2">
                      <RealIcon name="mapPin" alt="Location" className="w-4 h-4 shrink-0" />
                      <span className="truncate">{gpsNotice}</span>
                    </div>

                    {/* Background Ride Alerts & Phone Ring Provision */}
                    <div
                      className={`rounded-2xl border p-3 space-y-2.5 transition-colors ${
                        bgStandbyStatus.enabled && bgStandbyStatus.notificationPermission === 'granted'
                          ? 'bg-emerald-50/70 border-emerald-300'
                          : 'bg-white border-blue-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <div
                            className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                              bgStandbyStatus.enabled &&
                              bgStandbyStatus.notificationPermission === 'granted'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-blue-700 text-white'
                            }`}
                          >
                            <BellRing className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-extrabold text-blue-950 truncate">
                              Background Ride Alerts &amp; Phone Ring
                            </div>
                            <div className="text-[11px] text-slate-600">
                              {bgStandbyStatus.enabled &&
                              bgStandbyStatus.notificationPermission === 'granted'
                                ? 'Active — phone rings, vibrates & alerts even while in the background'
                                : bgStandbyStatus.notificationPermission === 'denied'
                                  ? 'Phone notifications blocked — enable Notifications in browser site settings'
                                  : 'Allow phone alerts & background audio so rides ring even when app is minimized'}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={bgActionBusy}
                            onClick={() => {
                              setBgActionBusy(true);
                              const action =
                                bgStandbyStatus.enabled &&
                                bgStandbyStatus.notificationPermission === 'granted'
                                  ? disableDriverBackgroundStandby()
                                  : enableDriverBackgroundStandby();
                              void action
                                .then((next) => {
                                  setBgStandbyStatus(next);
                                  if (next.enabled) {
                                    setGpsNotice(
                                      next.notificationPermission === 'granted'
                                        ? 'Background Phone Ring & Alerts ACTIVE — new rides will ring even in the background.'
                                        : 'Background audio standby enabled. Allow Notifications when prompted for lock-screen banners.'
                                    );
                                  } else {
                                    setGpsNotice('Background standby paused.');
                                  }
                                })
                                .finally(() => setBgActionBusy(false));
                            }}
                            className={`min-h-[36px] px-3 rounded-xl text-[11px] font-extrabold transition-colors touch-manipulation disabled:opacity-60 ${
                              bgStandbyStatus.enabled &&
                              bgStandbyStatus.notificationPermission === 'granted'
                                ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                : 'bg-blue-700 hover:bg-blue-800 text-white'
                            }`}
                          >
                            {bgStandbyStatus.enabled &&
                            bgStandbyStatus.notificationPermission === 'granted'
                              ? 'Background ON'
                              : 'Enable Background Ring'}
                          </button>

                          <button
                            type="button"
                            disabled={bgActionBusy}
                            onClick={() => {
                              setBgActionBusy(true);
                              void testDriverBackgroundRing()
                                .then((next) => {
                                  setBgStandbyStatus(next);
                                  setGpsNotice(
                                    next.notificationPermission === 'granted'
                                      ? 'Test ring & phone notification sent! Your device is ready for background rides.'
                                      : 'Test ring played! Allow browser Notifications for lock-screen ride banners.'
                                  );
                                })
                                .finally(() => setBgActionBusy(false));
                            }}
                            className="min-h-[36px] px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-800 text-[11px] font-extrabold inline-flex items-center gap-1 transition-colors touch-manipulation disabled:opacity-60"
                          >
                            <Volume2 className="w-3.5 h-3.5 text-blue-700" />
                            <span>Test Ring</span>
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold">
                        <span
                          className={`px-2 py-0.5 rounded-md border ${
                            bgStandbyStatus.notificationPermission === 'granted'
                              ? 'bg-emerald-100 border-emerald-300 text-emerald-900'
                              : bgStandbyStatus.notificationPermission === 'denied'
                                ? 'bg-red-50 border-red-200 text-red-700'
                                : 'bg-amber-50 border-amber-200 text-amber-900'
                          }`}
                        >
                          Alerts:{' '}
                          {bgStandbyStatus.notificationPermission === 'granted'
                            ? 'Allowed'
                            : bgStandbyStatus.notificationPermission === 'denied'
                              ? 'Blocked'
                              : 'Tap Enable'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md border ${
                            bgStandbyStatus.keepAliveAudioPlaying
                              ? 'bg-emerald-100 border-emerald-300 text-emerald-900'
                              : 'bg-blue-50 border-blue-200 text-blue-800'
                          }`}
                        >
                          Audio Standby: {bgStandbyStatus.keepAliveAudioPlaying ? 'Armed' : 'Ready'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md border ${
                            bgStandbyStatus.wakeLockActive
                              ? 'bg-emerald-100 border-emerald-300 text-emerald-900'
                              : 'bg-slate-100 border-slate-200 text-slate-600'
                          }`}
                        >
                          Keep-Awake: {bgStandbyStatus.wakeLockActive ? 'Active' : 'Auto'}
                        </span>
                        {!bgStandbyStatus.isStandalonePwa && (
                          <span className="text-slate-500 font-semibold">
                            · Tip: Install B-Express to your Home Screen for best background alerts
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Nakonde Keywords & Landmarks Quick-Search */}
                    <div className="space-y-2 pt-1 border-t border-blue-100">
                      <label className="block text-[11px] font-bold text-blue-950">
                        Nakonde Keywords & Stand Locator
                      </label>
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-blue-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={keywordQuery}
                          onChange={(e) => setKeywordQuery(e.target.value)}
                          placeholder="Search Nakonde Market, Border, Tunduma..."
                          className="w-full min-h-[38px] pl-8 pr-3 bg-white border border-blue-200 rounded-xl text-xs outline-none focus:border-blue-600"
                        />
                      </div>

                      <div className="flex flex-wrap gap-1">
                        {NAKONDE_KEYWORDS.slice(0, 6).map((kw) => (
                          <button
                            key={kw}
                            type="button"
                            onClick={() => setKeywordQuery(kw)}
                            className="px-2 py-0.5 bg-white hover:bg-blue-100 border border-blue-200 rounded-md text-[10px] font-semibold text-blue-900"
                          >
                            {kw}
                          </button>
                        ))}
                      </div>

                      <div className="space-y-1 max-h-32 overflow-y-auto">
                        {keywordMatches.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() =>
                              void handleMoveDriverInNakonde(
                                { lat: p.lat, lng: p.lng },
                                `Pinned Stand: ${p.name}`
                              )
                            }
                            className="w-full text-left px-2.5 py-1.5 bg-white hover:bg-blue-600 hover:text-white border border-blue-100 rounded-lg text-[11px] font-semibold text-slate-800 flex items-center justify-between transition-colors"
                          >
                            <span className="truncate">{p.name}</span>
                            <span className="text-[10px] opacity-75 shrink-0 ml-2">{p.category}</span>
                          </button>
                        ))}
                        {keywordQuery.trim().length >= 3 && keywordMatches.length === 0 && (
                          <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 space-y-1.5">
                            <div className="text-[11px] font-bold text-amber-950">
                              &quot;{keywordQuery.trim()}&quot; is not on the B-Express map yet.
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                const qText = keywordQuery.trim();
                                void submitMissingLocationRequest({
                                  queryText: qText,
                                  role: 'driver',
                                  suggestedCoords: currentDriverCoords,
                                }).then(() => {
                                  setStandMissingNotice(`Admin notified to add "${qText}" to the map.`);
                                });
                              }}
                              className="w-full min-h-[34px] px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white font-extrabold text-[11px] rounded-lg transition-colors"
                            >
                              Notify Admin to Add &quot;{keywordQuery.trim()}&quot;
                            </button>
                          </div>
                        )}
                        {standMissingNotice && (
                          <div className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                            {standMissingNotice}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
              )}
            </>
          )}

          {!activeRide && activeTab === 'subscription' && (
            <div className="space-y-4">
              {/* Automatic Subscription Calendar for Approved Drivers */}
              <SubscriptionCalendar
                driverStatus={driver.status}
                subscriptionStatus={driver.subscriptionStatus}
                subscriptionPlan={driver.subscriptionPlan}
                startDate={driver.subscriptionStartDate}
                endDate={driver.subscriptionEndDate}
                nowMs={nowMs}
              />

              {/* Weekly vs Monthly Plan Selector & Status */}
              <div className="border border-blue-200 rounded-2xl p-4 bg-blue-50/40 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-extrabold text-blue-950 uppercase tracking-wider">
                    Subscription Plans ({formatVehicleTypeLabel(driverVehicle)})
                  </span>
                  <span className="text-[11px] font-bold text-blue-700">
                    {currentPlanLabel}
                  </span>
                </div>

                {/* Motorbike, Taxi Car & Ride Truck Weekly & Monthly Rates */}
                <div className="space-y-2 text-[11px]">
                  <div
                    className={`rounded-xl border p-2 ${
                      driverVehicle === 'motorcycle'
                        ? 'bg-white border-sky-500 font-bold text-sky-950'
                        : 'bg-white/60 border-blue-100 text-slate-500'
                    }`}
                  >
                    Motorbike: Weekly K{motoWeeklyFee} · Monthly K{motoMonthlyFee}
                  </div>
                  <div
                    className={`rounded-xl border p-2 ${
                      driverVehicle === 'car'
                        ? 'bg-white border-blue-400 font-bold text-blue-950'
                        : 'bg-white/60 border-blue-100 text-slate-500'
                    }`}
                  >
                    Taxi Car: Weekly K{carWeeklyFee} · Monthly K{carMonthlyFee}
                  </div>
                  <div
                    className={`rounded-xl border p-2 ${
                      driverVehicle === 'truck'
                        ? 'bg-white border-amber-500 font-bold text-amber-950'
                        : 'bg-white/60 border-blue-100 text-slate-500'
                    }`}
                  >
                    Ride Truck: Weekly K{truckWeeklyFee} · Monthly K{truckMonthlyFee}
                  </div>
                </div>

                {subActive ? (
                  <div className="space-y-1.5 bg-emerald-50 border-2 border-emerald-400 rounded-xl p-3">
                    <div className="flex items-center gap-2 text-emerald-800 font-extrabold text-xs">
                      <RealIcon name="shield" alt="Active" className="w-5 h-5" />
                      ACTIVE {currentPlanLabel.toUpperCase()}
                    </div>
                    <p className="text-xs font-extrabold text-emerald-900">
                      {subscriptions.find((s) => s.status === 'active')?.approvalMessage ||
                        'Congratulations for the subscription! Your B-Express driver account is now activated and ready to go online.'}
                    </p>
                    <p className="text-xs text-slate-700">
                      Countdown:{' '}
                      <span className="font-mono font-bold text-blue-950 tabular-nums">
                        {formatSubscriptionCountdown(driver.subscriptionEndDate, nowMs)}
                      </span>
                    </p>
                    <p className="text-[11px] text-slate-600">
                      Auto-deactivates on {new Date(driver.subscriptionEndDate).toLocaleString()}.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="text-xs font-extrabold text-blue-950">
                      {driver.subscriptionStatus === 'pending' || driver.subscriptionStatus === 'code_issued'
                        ? `ASKING FOR SUBSCRIPTION (${currentPlanLabel}) · Awaiting Admin Activation`
                        : driver.subscriptionStatus === 'expired'
                          ? 'SUBSCRIPTION EXPIRED · RENEW BELOW'
                          : 'CHOOSE WEEKLY (7 DAYS) OR MONTHLY (30 DAYS)'}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedPlan('weekly')}
                        className={`p-3 rounded-xl border-2 text-left transition-colors ${
                          selectedPlan === 'weekly'
                            ? 'bg-blue-700 text-white border-blue-700'
                            : 'bg-white text-blue-950 border-blue-200 hover:bg-blue-50'
                        }`}
                      >
                        <div className="text-xs font-extrabold">Weekly Plan</div>
                        <div className="text-base font-extrabold font-mono mt-0.5">
                          K{weeklyFee}
                        </div>
                        <div
                          className={`text-[10px] mt-0.5 ${
                            selectedPlan === 'weekly' ? 'text-blue-100' : 'text-slate-500'
                          }`}
                        >
                          7 Days Subscription
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setSelectedPlan('monthly')}
                        className={`p-3 rounded-xl border-2 text-left transition-colors ${
                          selectedPlan === 'monthly'
                            ? 'bg-blue-700 text-white border-blue-700'
                            : 'bg-white text-blue-950 border-blue-200 hover:bg-blue-50'
                        }`}
                      >
                        <div className="text-xs font-extrabold">Monthly Plan</div>
                        <div className="text-base font-extrabold font-mono mt-0.5">
                          K{monthlyFee}
                        </div>
                        <div
                          className={`text-[10px] mt-0.5 ${
                            selectedPlan === 'monthly' ? 'text-blue-100' : 'text-slate-500'
                          }`}
                        >
                          30 Days Subscription
                        </div>
                      </button>
                    </div>

                    {subError && <p className="text-xs text-red-700 font-medium">{subError}</p>}

                    {driver.subscriptionStatus !== 'pending' &&
                      driver.subscriptionStatus !== 'code_issued' && (
                        <button
                          type="button"
                          disabled={submittingPayment}
                          onClick={() => void handleSubmitSubscriptionRequest()}
                          className="w-full min-h-[44px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-extrabold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors"
                        >
                          {submittingPayment
                            ? 'Sending Request...'
                            : `Subscribe Now (${selectedPlan === 'monthly' ? '30 Days' : '7 Days'} · K${selectedPlan === 'monthly' ? monthlyFee : weeklyFee})`}
                        </button>
                      )}
                  </div>
                )}

                {paymentStatusMsg && (
                  <div className="bg-blue-50 border border-blue-300 rounded-xl p-3 text-xs text-blue-950 font-semibold">
                    {paymentStatusMsg}
                  </div>
                )}

                {/* Driver Promo Code Section (usable by both existing drivers and customers) */}
                {appConfig.promoCodesEnabled && (
                  <div className="border border-blue-200 bg-white rounded-xl p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-blue-950 flex items-center gap-1.5">
                        <RealIcon name="promoGift" alt="Promo" className="w-4 h-4" />
                        Driver Promo Code (10% Off Plans)
                      </span>
                      {driver.referralPromoCode && (
                        <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800">
                          Linked: {driver.referralPromoCode}
                        </span>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={referralPromoInput}
                        onChange={(e) => {
                          const clean = sanitizePromoCode(e.target.value);
                          setReferralPromoInput(clean);
                          if (verifiedReferralPromo && verifiedReferralPromo.code !== clean) {
                            setVerifiedReferralPromo(null);
                            setPromoVerifyMsg(null);
                          }
                        }}
                        placeholder="Enter Promo Code (e.g. NAKONDE10)"
                        className="flex-1 min-h-[38px] px-3 bg-blue-50/40 border border-blue-200 rounded-lg text-xs font-mono font-bold uppercase outline-none focus:border-blue-600"
                      />
                      <button
                        type="button"
                        disabled={promoVerifyBusy || !referralPromoInput.trim()}
                        onClick={() => void handleAttachPromoToExistingDriver()}
                        className="min-h-[38px] px-3 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white rounded-lg text-xs font-extrabold"
                      >
                        {promoVerifyBusy ? '...' : 'Use Promo'}
                      </button>
                    </div>
                    {promoVerifyMsg && (
                      <p
                        className={`text-[11px] font-semibold ${
                          promoVerifyMsg.type === 'ok' ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {promoVerifyMsg.text}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Subscription History */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                  Subscription History
                </h4>
                {subscriptions.length === 0 ? (
                  <p className="text-xs text-slate-500">No subscription requests submitted yet.</p>
                ) : (
                  <div className="space-y-2">
                    {subscriptions.map((sub) => (
                      <div
                        key={sub.id}
                        className="border border-blue-100 rounded-xl p-3 bg-white flex items-center justify-between text-xs"
                      >
                        <div>
                          <div className="font-bold text-blue-950 font-mono">
                            {sub.planType === 'monthly' ? 'MONTHLY (30D)' : 'WEEKLY (7D)'} · K{sub.amountZmw}
                            {sub.promoCode ? ` · ${sub.promoCode}` : ''}
                          </div>
                          <div className="text-slate-500 mt-0.5">
                            {sub.status === 'active' && sub.endDate > nowMs
                              ? formatSubscriptionCountdown(sub.endDate, nowMs)
                              : sub.status === 'pending' || sub.status === 'code_issued'
                                ? 'Asking for Subscription · Awaiting Admin Activation'
                                : sub.status.toUpperCase()}
                          </div>
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded font-bold text-[11px] uppercase ${
                            sub.status === 'active'
                              ? 'bg-emerald-50 text-emerald-700'
                              : sub.status === 'pending' || sub.status === 'code_issued'
                                ? 'bg-blue-50 text-blue-700'
                                : 'bg-red-50 text-red-700'
                          }`}
                        >
                          {sub.status === 'code_issued' ? 'PENDING' : sub.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Subscription Calendar Shown Automatically When Approved (Passive — hidden during Active Navigation) */}
      {!activeRide && activeTab === 'dispatch' && (
        <SubscriptionCalendar
          driverStatus={driver.status}
          subscriptionStatus={driver.subscriptionStatus}
          subscriptionPlan={driver.subscriptionPlan}
          startDate={driver.subscriptionStartDate}
          endDate={driver.subscriptionEndDate}
          nowMs={nowMs}
          compact={true}
        />
      )}

      {/* Larger B-Express 3D Navigation Map Positioned BELOW Driver Controls */}
      <div
        ref={driverMapSectionRef}
        className={`bg-white border-2 rounded-3xl overflow-hidden shadow-sm transition-colors ${
          activeRide
            ? isDropoffPhaseStatus(activeRide.status)
              ? 'border-emerald-500'
              : 'border-blue-600'
            : 'border-blue-200'
        }`}
      >
        <div
          className={`px-4 sm:px-5 py-3 border-b flex flex-wrap items-center justify-between gap-2 transition-colors ${
            activeRide
              ? isDropoffPhaseStatus(activeRide.status)
                ? 'bg-emerald-700 text-white border-emerald-600'
                : 'bg-blue-700 text-white border-blue-600'
              : 'bg-white text-blue-950 border-blue-100'
          }`}
        >
          <span className="text-xs font-extrabold">
            {activeRide
              ? activeRide.status === 'picked_up'
                ? `Green Drop-off Route Ready · To ${activeRide?.dropoffName || 'Destination'}`
                : activeRide.status === 'in_progress'
                  ? `Green Destination Navigation · To ${activeRide?.dropoffName || 'Destination'}`
                  : `Blue Pickup Navigation · To ${activeRide?.pickupName || 'Customer'}`
              : 'B-Express 3D Live Navigation & Stand Map'}
          </span>
          <span
            className={`text-[11px] font-bold ${
              activeRide ? 'text-amber-300' : 'text-blue-700'
            }`}
          >
            {activeRide
              ? (() => {
                  const isDropoff = isDropoffPhaseStatus(activeRide.status);
                  const m = computeSafeDriveMetrics(
                    currentDriverCoords,
                    extractRidePointCoord(activeRide, isDropoff ? 'dropoff' : 'pickup'),
                    activeTripRouteMetrics,
                    driver?.vehicleType || 'car',
                    { allowZeroPickupEta: !isDropoff, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
                  );
                  return `${safeFormatNumber(m.distanceKm, 1, '0.1')} km · ${m.etaLabel}`;
                })()
              : 'Tap map to set stand'}
          </span>
        </div>
        <div className="relative h-[70vh] min-h-[490px] lg:min-h-[560px] w-full">
          <NakondeMap
            userLocation={currentDriverCoords}
            currentLocationLabel={
              gpsStatus === 'active'
                ? driverIsMoving
                  ? `Moving (${Math.round(driverSpeedKmh)} km/h) · ${latestPhoneFix?.nearestPlaceName || 'Live'}`
                  : `Live Driver GPS · ${latestPhoneFix?.nearestPlaceName || 'Active'}`
                : 'Driver Stand Location'
            }
            gpsAccuracyMeters={gpsAccuracyMeters}
            gpsStatus={scanningGps ? 'scanning' : gpsStatus}
            userIsMoving={driverIsMoving}
            userSpeedKmh={driverSpeedKmh}
            userHeading={driverHeading}
            userRotationDeg={driverRotationDeg}
            followPhoneGps={liveTrackingLocked}
            onRequestPhoneGps={() => {
              void requestDeviceOrientationAccess();
              latestPhoneFixRef.current = null;
              prevGpsRef.current = null;
              scanDriverGps(true);
            }}
            onShareGoogleMapsLocation={(coords) => {
              const safeShared = normalizeGeoCoord(coords);
              if (!safeShared) return;
              setLiveTrackingLocked(false);
              setLiveDriverCoords(safeShared);
              setGpsStatus('active');
              localDriverGpsTimestampRef.current = Date.now();
              void handleMoveDriverInNakonde(safeShared, 'Google Maps Shared Location');
              if (user && driver?.status === 'active' && driver?.isOnline && subActive) {
                void publishDriverLocationToBackend({
                  user,
                  lat: safeShared.lat,
                  lng: safeShared.lng,
                  heading: driverHeading ?? driver?.heading ?? 0,
                  rotationDeg: driverRotationDegRef.current ?? driverHeading ?? driver?.heading ?? 0,
                  speedKmh: 0,
                  accuracyMeters: null,
                  isMoving: false,
                  vehicleType: driver?.vehicleType || 'car',
                  rideCategory: resolveDriverRideCategory(driver),
                  displayName: driver?.name || 'Driver',
                  photoUrl: driver?.driverPhoto || user.photoURL,
                  carModel: driver?.carModel || 'Vehicle',
                  carPlate: driver?.carPlate || '',
                  source: 'google_maps_share',
                });
              }
            }}
            pickup={(() => {
              const rideRef = activeRide ?? incomingOffer;
              const baseCoord = extractRidePointCoord(rideRef, 'pickup');
              if (!rideRef || !baseCoord) return null;
              const liveCustRec =
                activeRide &&
                activeRide.customerId &&
                isPickupPhaseStatus(activeRide.status)
                  ? liveBackendLocations[activeRide.customerId]
                  : undefined;
              const hasFreshCustomerGps = Boolean(
                liveCustRec &&
                  liveCustRec.role === 'customer' &&
                  Date.now() - liveCustRec.updatedAt <= 5 * 60 * 1000 &&
                  isValidGeoCoord({ lat: liveCustRec.lat, lng: liveCustRec.lng })
              );
              const coord = hasFreshCustomerGps
                ? { lat: liveCustRec!.lat, lng: liveCustRec!.lng }
                : baseCoord;
              const custLabel = activeRide
                ? hasFreshCustomerGps
                  ? `Customer Live GPS · ${activeRide.customerName || 'Passenger'}`
                  : `${activeRide.customerName || 'Customer'} Pickup · ${activeRide.pickupName || 'Location'}`
                : rideRef?.pickupName || 'Customer Pickup';
              return {
                name: custLabel,
                lat: coord.lat,
                lng: coord.lng,
              };
            })()}
            dropoff={(() => {
              const rideRef = activeRide ?? incomingOffer;
              const coord = extractRidePointCoord(rideRef, 'dropoff');
              if (!rideRef || !coord) return null;
              return {
                name: rideRef?.dropoffName || 'Destination',
                lat: coord.lat,
                lng: coord.lng,
              };
            })()}
            routeOrigin={activeRide ? currentDriverCoords : null}
            routeDestination={(() => {
              if (!activeRide) return null;
              if (isDropoffPhaseStatus(activeRide?.status)) {
                return extractRidePointCoord(activeRide, 'dropoff');
              }
              const liveCustRec = activeRide.customerId
                ? liveBackendLocations[activeRide.customerId]
                : undefined;
              if (
                liveCustRec &&
                liveCustRec.role === 'customer' &&
                Date.now() - liveCustRec.updatedAt <= 5 * 60 * 1000 &&
                isValidGeoCoord({ lat: liveCustRec.lat, lng: liveCustRec.lng })
              ) {
                return { lat: liveCustRec.lat, lng: liveCustRec.lng };
              }
              return extractRidePointCoord(activeRide, 'pickup');
            })()}
            isTripStarted={isDropoffPhaseStatus(activeRide?.status)}
            onRouteComputed={setActiveTripRouteMetrics}
            onlineDrivers={liveOnlineFleetDrivers}
            passengerProximity={(() => {
              if (!activeRide) return null;
              const liveCustRec =
                activeRide.customerId && isPickupPhaseStatus(activeRide.status)
                  ? liveBackendLocations[activeRide.customerId]
                  : undefined;
              const hydratedRide =
                liveCustRec &&
                liveCustRec.role === 'customer' &&
                Date.now() - liveCustRec.updatedAt <= 5 * 60 * 1000 &&
                isValidGeoCoord({ lat: liveCustRec.lat, lng: liveCustRec.lng })
                  ? { ...activeRide, pickupLat: liveCustRec.lat, pickupLng: liveCustRec.lng }
                  : activeRide;
              return computeSafePassengerProximity(currentDriverCoords, hydratedRide);
            })()}
            showDriverNamesOnMap={true}
            assignedDriver={{
              uid: driver?.uid ?? '',
              name: driver?.name || 'Driver',
              carModel: driver?.carModel || 'Vehicle',
              carPlate: driver?.carPlate || '',
              vehicleType: driver?.vehicleType || 'car',
              rideCategory: resolveDriverRideCategory(driver),
              isOnline: Boolean(driver?.isOnline && subActive),
              lat: currentDriverCoords.lat,
              lng: currentDriverCoords.lng,
              heading: driverHeading ?? driver?.heading ?? 0,
              rotationDeg: driverRotationDeg ?? driverHeading ?? driver?.heading ?? 0,
              isMoving: driverIsMoving || Boolean(driver?.isMoving),
              speedKmh: driverSpeedKmh || driver?.speedKmh || 0,
            }}
            focusTarget={(() => {
              if (!activeRide) return currentDriverCoords;
              if (isDropoffPhaseStatus(activeRide?.status)) {
                return resolveSafeCoordOrFallback(
                  currentDriverCoords,
                  extractRidePointCoord(activeRide, 'dropoff')
                );
              }
              const liveCustRec = activeRide.customerId
                ? liveBackendLocations[activeRide.customerId]
                : undefined;
              const liveCustCoord =
                liveCustRec &&
                liveCustRec.role === 'customer' &&
                Date.now() - liveCustRec.updatedAt <= 5 * 60 * 1000 &&
                isValidGeoCoord({ lat: liveCustRec.lat, lng: liveCustRec.lng })
                  ? { lat: liveCustRec.lat, lng: liveCustRec.lng }
                  : null;
              return resolveSafeCoordOrFallback(
                currentDriverCoords,
                liveCustCoord,
                extractRidePointCoord(activeRide, 'pickup')
              );
            })()}
            onMapClickSelect={(coords) => {
              if (activeRide) return;
              const safeTap = normalizeGeoCoord(coords);
              if (!safeTap) return;
              setLiveTrackingLocked(false);
              void handleMoveDriverInNakonde(safeTap);
            }}
          />
        </div>
      </div>
    </div>
  </div>
  );
}
