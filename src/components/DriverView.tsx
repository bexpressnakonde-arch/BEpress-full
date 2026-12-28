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
  Crosshair,
  Navigation,
  Power,
  RefreshCw,
  Search,
  Upload,
  Volume2,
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
  DriverPublic,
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
import { NakondeMap } from './NakondeMap';
import { NavigationDirectionsCard } from './NavigationDirectionsCard';
import { SubscriptionCalendar } from './SubscriptionCalendar';
import { GpsPermissionPrompt } from './GpsPermissionPrompt';
import { submitMissingLocationRequest } from '../utils/locationRequests';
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
  type LiveDriverStreamRecord,
  clearDriverLocationOnBackend,
  publishDriverLocationToBackend,
  subscribeToLiveDriverStream,
} from '../utils/driverLocationStream';
import {
  subscribeToDatabaseLiveLocations,
  subscribeToGpsPermissionChanges,
} from '../utils/liveGpsTracker';
import {
  DRIVER_OFFER_HANDLED_EVENT,
  hasDriverAlertedOffer,
  isDriverOfferHandled,
  markDriverOfferAlerted,
  markDriverOfferHandled,
} from '../utils/driverOfferGuard';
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
  setDriverAudioMuted,
  subscribeDriverBackgroundStatus,
  testDriverBackgroundRing,
} from '../utils/driverAudioChannel';
import {
  buildAcceptDispatchTransition,
  buildPickupConfirmedTransition,
  evaluateDriverDispatchResponse,
  formatDriverArrivalCountdownMessage,
  getDispatchRideState,
  type DispatchDecision,
} from '../utils/rideDispatchController';
import { useResolvedMapCartography } from '../hooks/useMapCartography';
import { computeEmbeddedRoadRoute, type MapRouteObjectRef } from '../utils/embeddedRoadRouter';

interface DriverViewProps {
  user: User | null;
  pricing: PricingSettings;
  appConfig: AppConfig;
  initialOfferRideId?: string | null;
  onOfferRideConsumed?: () => void;
  onRequireAuth: () => void;
  onSubscriptionRequested?: (sub: SubscriptionRecord) => void;
  onReturnHome?: () => void;
}

type DriverTab = 'dispatch' | 'subscription';

function resolveFirstValidCoord(
  ...candidates: Array<Partial<LatLngLiteral> | null | undefined>
): LatLngLiteral | null {
  for (const candidate of candidates) {
    const valid = normalizeGeoCoord(candidate);
    if (valid) return valid;
  }
  return null;
}

function formatSafeCoordPair(
  coord?: Partial<LatLngLiteral> | null,
  digits = 4
): string {
  const valid = normalizeGeoCoord(coord);
  if (!valid) return 'Location pending';
  return `${valid.lat?.toFixed(digits) ?? '0.0000'}, ${valid.lng?.toFixed(digits) ?? '0.0000'}`;
}

export function DriverView({
  user,
  pricing,
  appConfig,
  initialOfferRideId = null,
  onOfferRideConsumed,
  onRequireAuth,
  onSubscriptionRequested,
  onReturnHome,
}: DriverViewProps) {
  const cartography = useResolvedMapCartography();
  const [driver, setDriver] = useState<DriverProfile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [activeTab, setActiveTab] = useState<DriverTab>('dispatch');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [tripActionBusy, setTripActionBusy] = useState(false);
  const activeTripIdRef = useRef<string | null>(null);
  const [trackedActiveTripId, setTrackedActiveTripId] = useState<string | null>(null);
  const trackedActiveTripIdRef = useRef<string | null>(null);
  const [focusedOfferRideId, setFocusedOfferRideId] = useState<string | null>(null);
  const incomingOfferIdRef = useRef<string | null>(null);
  const alertedOfferKeysRef = useRef<Set<string>>(new Set());
  const offerLocalDeadlineRef = useRef<{ offerId: string; expiresAt: number } | null>(null);
  const driverMapSectionRef = useRef<HTMLDivElement | null>(null);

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

  // Rides, Online Fleet, Navigation & Subscriptions
  const [onlineFleetDrivers, setOnlineFleetDrivers] = useState<DriverPublic[]>([]);
  const [liveBackendLocations, setLiveBackendLocations] = useState<
    Record<string, LiveDriverStreamRecord>
  >({});
  const [incomingOffer, setIncomingOffer] = useState<RideRecord | null>(null);
  const [activeTrip, setActiveTrip] = useState<RideRecord | null>(null);
  const [driverTrips, setDriverTrips] = useState<RideRecord[]>([]);
  const [subscriptions, setSubscriptions] = useState<SubscriptionRecord[]>([]);
  const [routeMetrics, setRouteMetrics] = useState<RouteMetrics | null>(null);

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
  const [voiceNavActive, setVoiceNavActive] = useState(false);
  const [navStartSignal, setNavStartSignal] = useState(0);
  const [navEndSignal, setNavEndSignal] = useState(0);
  const [ringMuted, setRingMuted] = useState(false);
  const [acceptingOfferBusy, setAcceptingOfferBusy] = useState(false);
  const [pickupCommandBusy, setPickupCommandBusy] = useState(false);
  const [pickupLandmarks, setPickupLandmarks] = useState<string[]>([]);
  const [bgStandbyStatus, setBgStandbyStatus] = useState<DriverBackgroundStatus>(() =>
    getDriverBackgroundStatus()
  );
  const [bgActionBusy, setBgActionBusy] = useState(false);

  useEffect(() => {
    return subscribeDriverBackgroundStatus(setBgStandbyStatus);
  }, []);

  const customMapObjects = useMemo<MapRouteObjectRef[]>(() => {
    const buildingRefs: MapRouteObjectRef[] = Array.isArray(cartography?.buildings)
      ? cartography.buildings.map((b) => ({
          name: b?.name,
          lat: b?.lat,
          lng: b?.lng,
        }))
      : [];
    const placeRefs: MapRouteObjectRef[] = Array.isArray(cartography?.places)
      ? cartography.places.map((p) => ({
          name: p?.name,
          lat: p?.lat,
          lng: p?.lng,
        }))
      : [];
    return [...buildingRefs, ...placeRefs];
  }, [cartography?.buildings, cartography?.places]);

  // Subscription plan request state (Admin directly activates driver & starts countdown)
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan>('weekly');
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);
  const [paymentStatusMsg, setPaymentStatusMsg] = useState<string | null>(null);

  const autoExpireTriggeredRef = useRef(false);
  const prevGpsRef = useRef<{ lat: number; lng: number; timeMs: number } | null>(null);
  const lastWrittenHeadingRef = useRef<number>(0);
  const driverRotationDegRef = useRef<number | null>(null);
  const localDriverGpsTimestampRef = useRef<number>(0);
  const activeTripRef = useRef<RideRecord | null>(null);
  const latestPhoneFixRef = useRef<PhoneLocationFix | null>(null);
  const stopDriverGpsRef = useRef<(() => void) | null>(null);
  const scanDriverGpsRef = useRef<((isUserClick?: boolean) => void) | null>(null);
  const driverRef = useRef<DriverProfile | null>(null);
  const driverMetaRef = useRef<{ isOnline: boolean; subActive: boolean }>({
    isOnline: false,
    subActive: false,
  });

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

  // Listen to ALL online active drivers so the Driver Map also displays every online Taxi, Motorbike & Truck with its tier
  useEffect(() => {
    if (!user) {
      setOnlineFleetDrivers([]);
      return;
    }
    const q = query(
      collection(db, 'drivers_public'),
      where('status', '==', 'active'),
      where('isOnline', '==', true),
      where('subscriptionStatus', '==', 'active'),
      limit(100)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as DriverPublic)
          .filter(
            (d) =>
              Number.isFinite(d.lat) &&
              Number.isFinite(d.lng) &&
              isSubscriptionCurrentlyActive(d.subscriptionStatus, d.subscriptionEndDate, Date.now())
          );
        setOnlineFleetDrivers(list);
      },
      () => {
        // Non-fatal fallback if offline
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

  // Helper to immediately silence ringtone & close any OS/browser ride notification banner via decoupled audio channel
  const dismissIncomingOfferAlerts = useCallback(() => {
    emitDriverAudioEvent({ type: 'silence_offer' });
  }, []);

  const clearTrackedTripSession = useCallback((uid?: string) => {
    setTrackedActiveTripId(null);
    trackedActiveTripIdRef.current = null;
    const targetUid = uid || user?.uid;
    if (targetUid) {
      try {
        window.sessionStorage.removeItem(`bexpress_driver_active_trip_${targetUid}`);
      } catch {
        // Non-fatal
      }
    }
  }, [user?.uid]);

  useEffect(() => {
    trackedActiveTripIdRef.current = trackedActiveTripId;
  }, [trackedActiveTripId]);

  useEffect(() => {
    if (!user) {
      setTrackedActiveTripId(null);
      return;
    }
    try {
      const saved = window.sessionStorage.getItem(`bexpress_driver_active_trip_${user.uid}`);
      if (saved) {
        setTrackedActiveTripId(saved);
      }
    } catch {
      // Non-fatal
    }
  }, [user]);

  const driverUid = driver?.uid ?? null;
  const driverStatus = driver?.status ?? null;
  const driverIsOnline = Boolean(driver?.isOnline);
  const activeTripId = activeTrip?.id ?? null;

  // Load exact ride ID directly when opened from a notification or deep-link (?rideId=...)
  useEffect(() => {
    if (!initialOfferRideId) return;
    if (user?.uid && isDriverOfferHandled(initialOfferRideId, user.uid)) {
      onOfferRideConsumed?.();
      return;
    }
    setActiveTab('dispatch');
    setFocusedOfferRideId(initialOfferRideId);
    onOfferRideConsumed?.();
  }, [initialOfferRideId, onOfferRideConsumed, user?.uid]);

  // Direct authoritative listener on the opened/focused incoming ride document ID.
  // Guarantees tapping a notification always loads the exact ride doc for Accept/Decline
  // and immediately dismisses alerts the instant the driver handles it or the passenger cancels.
  useEffect(() => {
    if (!user || !focusedOfferRideId) return;
    const unsub = onSnapshot(
      doc(db, 'rides', focusedOfferRideId),
      (snap) => {
        if (!snap.exists()) {
          if (incomingOfferIdRef.current === focusedOfferRideId) {
            dismissIncomingOfferAlerts();
            incomingOfferIdRef.current = null;
            offerLocalDeadlineRef.current = null;
            setIncomingOffer(null);
            setGpsNotice('Passenger cancelled the ride request.');
          }
          setFocusedOfferRideId(null);
          return;
        }
        const ride: RideRecord = {
          id: snap.id,
          ...(snap.data() as Omit<RideRecord, 'id'>),
        };
        if (
          ride.driverId === user.uid &&
          ['accepted', 'arriving', 'in_progress'].includes(ride.status)
        ) {
          markDriverOfferHandled(ride.id, user.uid, 'accepted');
          dismissIncomingOfferAlerts();
          activeTripIdRef.current = ride.id;
          trackedActiveTripIdRef.current = ride.id;
          setTrackedActiveTripId(ride.id);
          setActiveTrip(ride);
          setIncomingOffer(null);
          incomingOfferIdRef.current = null;
          offerLocalDeadlineRef.current = null;
          setFocusedOfferRideId(null);
          return;
        }
        if (isDriverOfferHandled(ride.id, user.uid)) {
          dismissIncomingOfferAlerts();
          if (incomingOfferIdRef.current === ride.id) {
            incomingOfferIdRef.current = null;
            offerLocalDeadlineRef.current = null;
            setIncomingOffer(null);
          }
          setFocusedOfferRideId(null);
          return;
        }
        if (
          ride.status === 'offered' &&
          ride.currentOfferDriverId === user.uid &&
          !ride.driverId &&
          !activeTripRef.current
        ) {
          const now = Date.now();
          const rawExp = Number(ride.offerExpiresAt) || 0;
          if (rawExp > 0 && rawExp <= now - 15_000) {
            markDriverOfferHandled(ride.id, user.uid, 'expired');
            dismissIncomingOfferAlerts();
            if (incomingOfferIdRef.current === ride.id) {
              incomingOfferIdRef.current = null;
              offerLocalDeadlineRef.current = null;
              setIncomingOffer(null);
            }
            setFocusedOfferRideId(null);
            return;
          }
          if (incomingOfferIdRef.current !== ride.id) {
            incomingOfferIdRef.current = ride.id;
            setRingMuted(false);
          }
          if (offerLocalDeadlineRef.current?.offerId !== ride.id) {
            const effectiveExp =
              rawExp > now
                ? Math.min(now + 65_000, rawExp)
                : rawExp > 0
                  ? now + 10_000
                  : now + 60_000;
            offerLocalDeadlineRef.current = {
              offerId: ride.id,
              expiresAt: effectiveExp,
            };
          }
          setActiveTab('dispatch');
          setIncomingOffer(ride);
        } else {
          if (incomingOfferIdRef.current === ride.id) {
            dismissIncomingOfferAlerts();
            incomingOfferIdRef.current = null;
            offerLocalDeadlineRef.current = null;
            setIncomingOffer(null);
            if (ride.status === 'cancelled') {
              setGpsNotice('Passenger cancelled the ride request.');
            }
          }
          setFocusedOfferRideId(null);
        }
      },
      () => {
        setFocusedOfferRideId(null);
      }
    );
    return unsub;
  }, [user, focusedOfferRideId, dismissIncomingOfferAlerts]);

  // Listen for incoming ride offers ONLY for Admin-approved, subscribed, online drivers.
  // Uses primitive deps (never activeTripId or whole driver object) so accepting a ride or GPS fixes
  // NEVER tear down and re-trigger the offer listener.
  useEffect(() => {
    if (!user || !driverUid || driverStatus !== 'active' || !subActive || !driverIsOnline) {
      dismissIncomingOfferAlerts();
      incomingOfferIdRef.current = null;
      offerLocalDeadlineRef.current = null;
      setIncomingOffer(null);
      return;
    }

    const handleOfferLocked = (ev: Event) => {
      const detail = (ev as CustomEvent<{ rideId?: string; driverUid?: string }>).detail;
      if (!detail?.rideId || (detail.driverUid && detail.driverUid !== user.uid)) return;
      if (incomingOfferIdRef.current === detail.rideId) {
        dismissIncomingOfferAlerts();
        incomingOfferIdRef.current = null;
        offerLocalDeadlineRef.current = null;
        setIncomingOffer(null);
        setFocusedOfferRideId((prev) => (prev === detail.rideId ? null : prev));
      }
    };
    window.addEventListener(DRIVER_OFFER_HANDLED_EVENT, handleOfferLocked);

    const q = query(
      collection(db, 'rides'),
      where('status', '==', 'offered'),
      where('currentOfferDriverId', '==', user.uid),
      limit(20)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        if (snap.empty) {
          const hadOffer = Boolean(incomingOfferIdRef.current);
          dismissIncomingOfferAlerts();
          incomingOfferIdRef.current = null;
          offerLocalDeadlineRef.current = null;
          setIncomingOffer(null);
          if (hadOffer && !activeTripRef.current) {
            setGpsNotice('Ride request closed · Ready for the next ride.');
          }
          return;
        }

        const now = Date.now();
        const validOffers: Array<{ offer: RideRecord; sortTs: number }> = [];

        for (const d of snap.docs) {
          const candidate = { id: d.id, ...(d.data() as Omit<RideRecord, 'id'>) };

          // PERMANENT GUARD: Never resurface handled, assigned, or already-active rides
          if (
            isDriverOfferHandled(candidate.id, user.uid) ||
            activeTripIdRef.current === candidate.id ||
            trackedActiveTripIdRef.current === candidate.id ||
            Boolean(candidate.driverId) ||
            candidate.status !== 'offered' ||
            candidate.currentOfferDriverId !== user.uid
          ) {
            continue;
          }

          // Reject already-expired historical offers so they NEVER resurrect on reload
          const rawExp = Number(candidate.offerExpiresAt) || 0;
          if (rawExp > 0 && rawExp <= now - 15_000) {
            markDriverOfferHandled(candidate.id, user.uid, 'expired');
            continue;
          }

          const createdMs =
            typeof (candidate.createdAt as { toMillis?: () => number } | undefined)?.toMillis ===
            'function'
              ? (candidate.createdAt as { toMillis: () => number }).toMillis()
              : typeof candidate.createdAt === 'number'
                ? candidate.createdAt
                : 0;
          validOffers.push({
            offer: candidate,
            sortTs: rawExp || createdMs || now,
          });
        }

        if (validOffers.length === 0) {
          dismissIncomingOfferAlerts();
          incomingOfferIdRef.current = null;
          offerLocalDeadlineRef.current = null;
          setIncomingOffer(null);
          setFocusedOfferRideId(null);
          return;
        }

        validOffers.sort((a, b) => b.sortTs - a.sortTs);
        const offer = validOffers[0].offer;

        // Only bounce a DIFFERENT incoming offer if the driver is ACTUALLY busy on another active trip
        if (activeTripRef.current && activeTripRef.current.id !== offer.id) {
          dismissIncomingOfferAlerts();
          incomingOfferIdRef.current = null;
          offerLocalDeadlineRef.current = null;
          setIncomingOffer(null);
          markDriverOfferHandled(offer.id, user.uid, 'expired');
          updateDoc(doc(db, 'rides', offer.id), {
            status: 'searching',
            currentOfferDriverId: '',
            offeredDriverIds: Array.isArray(offer.offeredDriverIds)
              ? offer.offeredDriverIds.slice(0, 20)
              : [],
            notificationSent: true,
            updatedAt: serverTimestamp(),
          }).catch(() => {});
          return;
        }

        // Compute a clock-skew-safe local deadline ONCE on first receipt without ever reviving expired offers
        let localDeadline =
          offerLocalDeadlineRef.current?.offerId === offer.id
            ? offerLocalDeadlineRef.current.expiresAt
            : 0;
        if (!localDeadline) {
          const raw = Number(offer.offerExpiresAt) || 0;
          localDeadline =
            raw > now
              ? Math.min(now + 65_000, raw)
              : raw > 0
                ? now + 10_000
                : now + 60_000;
          offerLocalDeadlineRef.current = { offerId: offer.id, expiresAt: localDeadline };
        }

        if (localDeadline <= Date.now()) {
          markDriverOfferHandled(offer.id, user.uid, 'expired');
          dismissIncomingOfferAlerts();
          incomingOfferIdRef.current = null;
          setIncomingOffer(null);
          return;
        }

        // Only open dispatch tab when a BRAND-NEW unhandled ride offer arrives
        if (incomingOfferIdRef.current !== offer.id) {
          incomingOfferIdRef.current = offer.id;
          setRingMuted(false);
          setActiveTab('dispatch');
        }
        setFocusedOfferRideId(offer.id);
        setIncomingOffer(offer);
      },
      (err) => {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!msg.includes('permission')) {
          handleFirestoreError(err, OperationType.LIST, 'rides');
        }
      }
    );
    return () => {
      window.removeEventListener(DRIVER_OFFER_HANDLED_EVENT, handleOfferLocked);
      unsub();
    };
  }, [user, driverUid, driverStatus, subActive, driverIsOnline, dismissIncomingOfferAlerts]);

  // Enforce the 1-minute (60s) countdown on the driver's device using the clock-skew-safe local deadline:
  // Once expired, permanently lock this ride ID out for this driver so it never loops back.
  useEffect(() => {
    if (!incomingOffer || !user) return;
    if (activeTripRef.current || isDriverOfferHandled(incomingOffer.id, user.uid)) {
      dismissIncomingOfferAlerts();
      incomingOfferIdRef.current = null;
      offerLocalDeadlineRef.current = null;
      setIncomingOffer(null);
      setFocusedOfferRideId(null);
      return;
    }
    const effectiveExpiresAt =
      offerLocalDeadlineRef.current?.offerId === incomingOffer.id
        ? offerLocalDeadlineRef.current.expiresAt
        : incomingOffer.offerExpiresAt;
    if (effectiveExpiresAt > 0 && nowMs >= effectiveExpiresAt) {
      const expiredOffer = incomingOffer;
      const decision: DispatchDecision = evaluateDriverDispatchResponse('timeout');
      markDriverOfferHandled(expiredOffer.id, user.uid, 'expired');
      dismissIncomingOfferAlerts();
      incomingOfferIdRef.current = null;
      offerLocalDeadlineRef.current = null;
      setIncomingOffer(null);
      setFocusedOfferRideId(null);
      setGpsNotice(`${decision} · 1-minute countdown expired, ride closed.`);
      updateDoc(doc(db, 'rides', expiredOffer.id), {
        status: 'searching',
        currentOfferDriverId: '',
        offeredDriverIds: expiredOffer.offeredDriverIds || [],
        notificationSent: true,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
  }, [incomingOffer, nowMs, user, dismissIncomingOfferAlerts]);

  // Keep the decoupled background audio & speech channel armed while the approved driver is ONLINE.
  // Runs independently of ride state mutations so alerts and speech work reliably in the background.
  const driverAudioChannelShouldBeOnline = Boolean(
    user && driverStatus === 'active' && driverIsOnline && subActive
  );
  useEffect(() => {
    setDriverAudioChannelOnline(driverAudioChannelShouldBeOnline);
    return () => {
      setDriverAudioChannelOnline(false);
    };
  }, [driverAudioChannelShouldBeOnline]);

  // Sync ringtone mute toggle into the background audio channel without re-firing notifications
  useEffect(() => {
    setDriverAudioMuted(ringMuted);
  }, [ringMuted]);

  // One-shot Driver Notification & Bounded Alert Guard:
  // Persistent module + sessionStorage guard guarantees each ride ID alerts a driver STRICTLY ONCE
  // across re-renders, snapshot replays, GPS fixes, and tab switches.
  const incomingOfferId = incomingOffer?.id ?? null;
  const incomingOfferAlreadyNotified = Boolean(
    user &&
      incomingOffer &&
      ((incomingOffer.notificationSent &&
        Array.isArray(incomingOffer.notifiedDriverIds) &&
        incomingOffer.notifiedDriverIds.includes(user.uid)) ||
        hasDriverAlertedOffer(incomingOffer.id, user.uid) ||
        isDriverOfferHandled(incomingOffer.id, user.uid))
  );
  useEffect(() => {
    if (
      !user ||
      !incomingOffer ||
      !incomingOfferId ||
      activeTripId ||
      driverStatus !== 'active' ||
      !driverIsOnline ||
      !subActive
    ) {
      dismissIncomingOfferAlerts();
      return;
    }

    const offerAlertKey = `${incomingOfferId}:${user.uid}`;
    if (
      alertedOfferKeysRef.current.has(offerAlertKey) ||
      hasDriverAlertedOffer(incomingOfferId, user.uid) ||
      isDriverOfferHandled(incomingOfferId, user.uid) ||
      incomingOfferAlreadyNotified
    ) {
      alertedOfferKeysRef.current.add(offerAlertKey);
      markDriverOfferAlerted(incomingOfferId, user.uid);
      return;
    }

    // 1) Pure ride-data acknowledgment in persistent guard, memory & Firestore (strict one-shot)
    alertedOfferKeysRef.current.add(offerAlertKey);
    markDriverOfferAlerted(incomingOfferId, user.uid);

    const existingNotified = Array.isArray(incomingOffer?.notifiedDriverIds)
      ? incomingOffer.notifiedDriverIds.filter((id): id is string => typeof id === 'string')
      : [];
    const nextNotified = existingNotified.includes(user.uid)
      ? existingNotified
      : [...existingNotified, user.uid].slice(-20);

    updateDoc(doc(db, 'rides', incomingOfferId), {
      notificationSent: true,
      notifiedDriverIds: nextNotified,
      updatedAt: serverTimestamp(),
    }).catch(() => {
      // Non-fatal; persistent driverOfferGuard still guarantees strict one-shot alert delivery
    });

    // 2) Decoupled asynchronous audio ringtone + OS Notification trigger (fires ONCE only)
    emitDriverAudioEvent({
      type: 'incoming_offer',
      rideId: incomingOfferId,
      customerName: incomingOffer?.customerName,
      priceZmw: incomingOffer?.priceZmw,
      pickupName: incomingOffer?.pickupName,
      dropoffName: incomingOffer?.dropoffName,
      customerPhoto: incomingOffer?.customerPhoto,
      onNotificationOpen: () => {
        if (!isDriverOfferHandled(incomingOfferId, user.uid)) {
          setActiveTab('dispatch');
          setFocusedOfferRideId(incomingOfferId);
        }
      },
    });
  }, [
    user,
    incomingOfferId,
    incomingOfferAlreadyNotified,
    activeTripId,
    driverStatus,
    driverIsOnline,
    subActive,
    dismissIncomingOfferAlerts,
  ]);

  // Keep activeTripRef updated so GPS sync runs at higher precision during active pickup/trips
  useEffect(() => {
    activeTripRef.current = activeTrip;
  }, [activeTrip]);

  const handleTripCleared = useCallback(
    (endedStatus?: string) => {
      activeTripIdRef.current = null;
      clearTrackedTripSession(user?.uid);
      emitDriverAudioEvent({ type: 'stop_all' });
      setVoiceNavActive(false);
      setActiveTab('dispatch');
      const activeDrv = driverRef.current;
      const canGoOnline = Boolean(
        activeDrv && activeDrv.status === 'active' && driverMetaRef.current.subActive
      );
      driverMetaRef.current.isOnline = canGoOnline;
      setDriverIsMoving(false);
      setDriverSpeedKmh(0);
      if (user && activeDrv && activeDrv.status === 'active') {
        const restorePayload = {
          isOnline: canGoOnline,
          isBusy: false,
          isMoving: false,
          speedKmh: 0,
          updatedAt: serverTimestamp(),
        };
        void Promise.allSettled([
          updateDoc(doc(db, 'drivers', user.uid), restorePayload),
          updateDoc(doc(db, 'drivers_public', user.uid), restorePayload),
        ]);
      }
      prevGpsRef.current = null;
      latestPhoneFixRef.current = null;
      scanDriverGpsRef.current?.(true);
      setGpsNotice(
        endedStatus === 'completed'
          ? 'Trip completed · Back Online & GPS synchronized for the next nearest ride'
          : 'Ride cancelled · Back Online & GPS synchronized for the next nearest ride'
      );
      onReturnHome?.();
    },
    [user, clearTrackedTripSession, onReturnHome]
  );

  // Direct authoritative listener on the driver's currently accepted/active trip document
  // so accepted trips NEVER drop past list query limits or sorting latency.
  useEffect(() => {
    if (!user || !trackedActiveTripId) return;
    const tripDocRef = doc(db, 'rides', trackedActiveTripId);
    const activeStatuses = new Set(['accepted', 'arriving', 'in_progress']);
    const unsub = onSnapshot(
      tripDocRef,
      (snap) => {
        if (!snap.exists()) {
          const prevId = activeTripIdRef.current;
          setActiveTrip(null);
          if (prevId === trackedActiveTripId) {
            handleTripCleared('cancelled');
          } else {
            clearTrackedTripSession(user.uid);
          }
          return;
        }
        const trip: RideRecord = {
          id: snap.id,
          ...(snap.data() as Omit<RideRecord, 'id'>),
        };
        if (trip.driverId === user.uid && activeStatuses.has(trip.status)) {
          activeTripIdRef.current = trip.id;
          setActiveTrip(trip);
        } else {
          const prevId = activeTripIdRef.current;
          setActiveTrip(null);
          if (prevId === trip.id) {
            handleTripCleared(trip.status);
          } else {
            clearTrackedTripSession(user.uid);
          }
        }
      },
      () => {
        // Non-fatal; fallback list listener stays active
      }
    );
    return unsub;
  }, [user, trackedActiveTripId, handleTripCleared, clearTrackedTripSession]);

  // Listen for driver's assigned rides (uses primitive driverUid dep so GPS updates never reset the listener)
  useEffect(() => {
    if (!user || !driverUid) {
      setActiveTrip(null);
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
        const list = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<RideRecord, 'id'>),
          }))
          .sort((a, b) => {
            const aTs =
              typeof (a.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                ? (a.createdAt as { toMillis: () => number }).toMillis()
                : a.pickedUpAt || 0;
            const bTs =
              typeof (b.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                ? (b.createdAt as { toMillis: () => number }).toMillis()
                : b.pickedUpAt || 0;
            return bTs - aTs;
          });
        setDriverTrips(list);
        const current = list.find((r) =>
          ['accepted', 'arriving', 'in_progress'].includes(r.status)
        );
        const prevId = activeTripIdRef.current;
        if (current) {
          activeTripIdRef.current = current.id;
          setActiveTrip(current);
          if (trackedActiveTripIdRef.current !== current.id) {
            trackedActiveTripIdRef.current = current.id;
            setTrackedActiveTripId(current.id);
            try {
              window.sessionStorage.setItem(
                `bexpress_driver_active_trip_${user.uid}`,
                current.id
              );
            } catch {
              // Non-fatal
            }
          }
        } else {
          // If a directly-tracked accepted trip isn't in this list snapshot yet, defer to the direct doc listener
          const trackedId = trackedActiveTripIdRef.current;
          if (trackedId && !list.some((r) => r.id === trackedId)) {
            return;
          }
          setActiveTrip(null);
          if (prevId) {
            const endedTrip = list.find((r) => r.id === prevId);
            handleTripCleared(endedTrip?.status);
          }
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'rides')
    );
    return unsub;
  }, [user, driverUid, handleTripCleared]);

  // Keep driver's public & private mission-busy lock (isBusy) strictly synchronized with activeTrip
  useEffect(() => {
    if (!user || !driver || driver.status !== 'active') return;
    const shouldBeBusy = Boolean(activeTrip);
    if (Boolean(driver.isBusy) === shouldBeBusy) return;

    const busyPayload = shouldBeBusy
      ? { isBusy: true, updatedAt: serverTimestamp() }
      : { isBusy: false, isMoving: false, speedKmh: 0, updatedAt: serverTimestamp() };
    void Promise.allSettled([
      updateDoc(doc(db, 'drivers', user.uid), busyPayload),
      updateDoc(doc(db, 'drivers_public', user.uid), busyPayload),
    ]);
  }, [user, driver?.uid, driver?.status, driver?.isBusy, activeTrip]);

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
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `drivers/${user.uid}`);
      }
    },
    [user, driver, subActive]
  );

  const handleMarkParkedStationary = async () => {
    if (!user || !driver || driver?.status !== 'active') return;
    const parkedCoord = resolveFirstValidCoord(
      liveDriverCoords,
      driver ? { lat: driver?.lat, lng: driver?.lng } : null,
      NAKONDE_CENTER
    )!;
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

      let lastFirestoreWriteMs = 0;
      let lastBackendStreamMs = 0;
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

          const headingDeltaAbs = (() => {
            const raw = Math.abs(resolvedHeading - (lastWrittenHeadingRef.current ?? 0)) % 360;
            return raw > 180 ? 360 - raw : raw;
          })();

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

          // Stream authenticated Google driver coordinates + compass rotation directly to backend SSE hub
          localDriverGpsTimestampRef.current = now;
          const liveRotation = driverRotationDegRef.current ?? safeHeading;
          if (
            safeOnline &&
            (isInitial || isUserClick || now - lastBackendStreamMs >= 1100)
          ) {
            lastBackendStreamMs = now;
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

          // High-sensitivity live Firestore broadcast so Passenger & Admin see even slight right/left turns and rounding
          if (writeInFlight) return;
          const minIntervalMs = activeTripRef.current ? 1400 : 2200;
          const shouldWriteFirestore =
            isInitial ||
            isUserClick ||
            (now - lastFirestoreWriteMs >= minIntervalMs &&
              (analysis.movedMeters >= 2.5 ||
                headingDeltaAbs >= 15 ||
                now - lastFirestoreWriteMs >= 10000));

          if (!shouldWriteFirestore) return;
          lastFirestoreWriteMs = now;
          lastWrittenHeadingRef.current = resolvedHeading;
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

  // Background stream heartbeat & visibility flush: keeps Google-authenticated driver coordinates
  // synced with `/api/driver-location` even across tab switches / background transitions.
  useEffect(() => {
    if (!user || !driver || driver?.status !== 'active' || !driver?.isOnline || !subActive) {
      return;
    }

    const flushCurrentCoordinates = () => {
      const currentDrv = driverRef.current;
      if (!currentDrv || currentDrv?.status !== 'active') return;
      const latestFix = latestPhoneFixRef.current;
      const safeCoord = resolveFirstValidCoord(
        latestFix ? { lat: latestFix?.lat, lng: latestFix?.lng } : null,
        { lat: currentDrv?.lat, lng: currentDrv?.lng }
      );
      if (!safeCoord) return;

      const headingVal = Number.isFinite(lastWrittenHeadingRef.current)
        ? lastWrittenHeadingRef.current || Number(currentDrv?.heading ?? 0) || 0
        : Number(currentDrv?.heading ?? 0) || 0;
      const safeSpeedKmh =
        typeof currentDrv?.speedKmh === 'number' && Number.isFinite(currentDrv.speedKmh)
          ? currentDrv.speedKmh
          : 0;
      void publishDriverLocationToBackend({
        user,
        lat: safeCoord.lat,
        lng: safeCoord.lng,
        timestamp: latestFix?.timestamp ?? Date.now(),
        heading: headingVal,
        rotationDeg: driverRotationDegRef.current ?? headingVal,
        speedKmh: safeSpeedKmh,
        accuracyMeters: latestFix?.accuracyMeters ?? null,
        isMoving: Boolean(currentDrv?.isMoving),
        vehicleType: currentDrv?.vehicleType || 'car',
        rideCategory: resolveDriverRideCategory(currentDrv),
        displayName: currentDrv?.name,
        photoUrl: currentDrv?.driverPhoto || user?.photoURL,
        carModel: currentDrv?.carModel,
        carPlate: currentDrv?.carPlate,
        source: 'watchPosition',
      });
    };

    flushCurrentCoordinates();
    const bgHeartbeat = window.setInterval(flushCurrentCoordinates, 15000);
    const onVisibility = () => {
      flushCurrentCoordinates();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onVisibility);

    return () => {
      window.clearInterval(bgHeartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onVisibility);
    };
  }, [user, driver?.uid, driver?.status, driver?.isOnline, subActive]);

  // Continuously capture phone/device compass orientation & rotation and stream turns to backend
  // even while parked, so laptop/customer/admin maps rotate the driver icon smoothly in real time.
  useEffect(() => {
    if (!user || !driver) return;
    let lastOrientationPushMs = 0;
    let lastPushedRotationDeg: number | null = null;

    return startDeviceOrientationTracker(
      (sample) => {
        if (typeof sample?.rotationDeg !== 'number' || !Number.isFinite(sample.rotationDeg)) return;
        driverRotationDegRef.current = sample.rotationDeg;
        setDriverRotationDeg(sample.rotationDeg);

        const activeDrv = driverRef.current;
        if (!activeDrv || activeDrv?.status !== 'active') return;
        const safeOnline = Boolean(driverMetaRef.current?.isOnline && driverMetaRef.current?.subActive);
        if (!safeOnline) return;

        const now = Date.now();
        const delta =
          lastPushedRotationDeg === null
            ? 180
            : Math.abs(((sample.rotationDeg - lastPushedRotationDeg + 540) % 360) - 180);

        if (delta < 8 || now - lastOrientationPushMs < 1200) return;
        const latestFix = latestPhoneFixRef.current;
        const safeCoord = resolveFirstValidCoord(
          latestFix ? { lat: latestFix?.lat, lng: latestFix?.lng } : null,
          { lat: activeDrv?.lat, lng: activeDrv?.lng }
        );
        if (!safeCoord) return;

        lastOrientationPushMs = now;
        lastPushedRotationDeg = sample.rotationDeg;
        const safeSpeedKmh =
          typeof activeDrv?.speedKmh === 'number' && Number.isFinite(activeDrv.speedKmh)
            ? activeDrv.speedKmh
            : 0;
        void publishDriverLocationToBackend({
          user,
          lat: safeCoord.lat,
          lng: safeCoord.lng,
          heading: lastWrittenHeadingRef.current || activeDrv?.heading || sample.rotationDeg,
          rotationDeg: sample.rotationDeg,
          speedKmh: safeSpeedKmh,
          accuracyMeters: latestFix?.accuracyMeters ?? null,
          isMoving: Boolean(activeDrv?.isMoving),
          vehicleType: activeDrv?.vehicleType || 'car',
          rideCategory: resolveDriverRideCategory(activeDrv),
          displayName: activeDrv?.name,
          photoUrl: activeDrv?.driverPhoto || user?.photoURL,
          carModel: activeDrv?.carModel,
          carPlate: activeDrv?.carPlate,
          source: 'gps',
        });
      },
      { minIntervalMs: 180, minDeltaDeg: 4 }
    );
  }, [user, driver?.uid]);

  // Cross-device Google account sync: if the driver is logged in on a laptop while their phone
  // streams live GPS + compass rotation under the same Google account, reflect it automatically.
  useEffect(() => {
    if (!user?.uid) return;
    const myUid = user.uid;
    const applyOwnRemoteDriverFeed = (record: LiveDriverStreamRecord) => {
      if (record?.uid !== myUid || record?.role !== 'driver') return;
      if ((record?.updatedAt ?? 0) <= localDriverGpsTimestampRef.current + 1500) return;
      const safeRecordCoord = normalizeGeoCoord({ lat: record?.lat, lng: record?.lng });
      if (!safeRecordCoord) return;
      const safeHeading =
        typeof record?.heading === 'number' && Number.isFinite(record.heading)
          ? record.heading
          : 0;
      const safeRotation =
        typeof record?.rotationDeg === 'number' && Number.isFinite(record.rotationDeg)
          ? record.rotationDeg
          : safeHeading;
      const safeSpeed =
        typeof record?.speedKmh === 'number' && Number.isFinite(record.speedKmh)
          ? record.speedKmh
          : 0;
      setLiveDriverCoords(safeRecordCoord);
      setDriverHeading(safeHeading);
      driverRotationDegRef.current = safeRotation;
      setDriverRotationDeg(safeRotation);
      setDriverIsMoving(Boolean(record?.isMoving));
      setDriverSpeedKmh(safeSpeed);
      setGpsStatus('active');
      if (typeof record?.accuracyMeters === 'number' && Number.isFinite(record.accuracyMeters)) {
        setGpsAccuracyMeters(record.accuracyMeters);
      }
    };

    return subscribeToLiveDriverStream({
      onSnapshot: (records) => {
        const nextMap: Record<string, LiveDriverStreamRecord> = {};
        for (const rec of records) {
          nextMap[rec.uid] = rec;
          applyOwnRemoteDriverFeed(rec);
        }
        setLiveBackendLocations(nextMap);
      },
      onLocationUpdate: (record) => {
        applyOwnRemoteDriverFeed(record);
        setLiveBackendLocations((prev) => ({ ...prev, [record.uid]: record }));
      },
      onDriverOffline: (uid) => {
        setLiveBackendLocations((prev) => {
          if (!prev[uid]) return prev;
          const next = { ...prev };
          delete next[uid];
          return next;
        });
      },
    });
  }, [user?.uid]);

  // Also subscribe to persisted Firestore `/live_locations` so fleet tracking stays synced across refreshes
  useEffect(() => {
    if (!user?.uid) return;
    return subscribeToDatabaseLiveLocations({
      mode: 'drivers_only',
      onUpdate: (dbMap) => {
        setLiveBackendLocations((prev) => {
          const merged = { ...prev };
          for (const [uid, rec] of Object.entries(dbMap)) {
            const existing = merged[uid];
            if (!existing || rec.updatedAt >= existing.updatedAt) {
              merged[uid] = rec;
            }
          }
          return merged;
        });
      },
    });
  }, [user?.uid]);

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
    const safeOnlineCoord = resolveFirstValidCoord(
      latestPhoneFixRef.current
        ? { lat: latestPhoneFixRef.current?.lat, lng: latestPhoneFixRef.current?.lng }
        : null,
      liveDriverCoords,
      { lat: driver?.lat, lng: driver?.lng },
      NAKONDE_CENTER
    )!;
    const rawHeading = Number(driverHeading ?? driver?.heading ?? 0);
    const liveHeading = Number.isFinite(rawHeading) ? ((rawHeading % 360) + 360) % 360 : 0;
    const liveRotation = driverRotationDegRef.current ?? liveHeading;
    const nextBusy = nextOnline ? Boolean(activeTripRef.current) : false;

    driverMetaRef.current.isOnline = nextOnline;
    const onlinePayload = {
      isOnline: nextOnline,
      isBusy: nextBusy,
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

    setSubmittingPayment(true);
    try {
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

      const newSubRef = doc(collection(db, 'subscriptions'));
      const alertRef = doc(collection(db, 'admin_alerts'));
      const batch = writeBatch(db);
      const safeEmail =
        user.email && user.email.trim().length >= 3
          ? user.email.trim().slice(0, 160)
          : 'driver@bexpress.zm';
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
        momoReference: 'SUBSCRIPTION REQUEST',
        ...(activePromo
          ? {
              promoCode: activePromo.code,
              promoDiscountZmw: promoCalc.discountZmw,
            }
          : {}),
        approvedByAdmin: '',
      };

      batch.set(newSubRef, {
        ...subBase,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.update(doc(db, 'drivers', user.uid), {
        subscriptionPlan: selectedPlan,
        subscriptionStatus: 'pending',
        isOnline: false,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        subscriptionPlan: selectedPlan,
        subscriptionStatus: 'pending',
        isOnline: false,
        updatedAt: serverTimestamp(),
      });

      batch.set(alertRef, {
        uid: user.uid,
        email: safeEmail,
        name: driver.name.slice(0, 100),
        photoUrl: (user.photoURL || '').slice(0, 500),
        reason: `New ${selectedPlan === 'monthly' ? 'Monthly (30d)' : 'Weekly (7d)'} subscription request (K${promoCalc.finalPriceZmw}) — ${driver.name} (${driver.carPlate})`.slice(
          0,
          160
        ),
        alertType: 'subscription_approval',
        read: false,
        createdAt: serverTimestamp(),
      });

      // Instant 0ms handoff to Admin Notification Alarm
      onSubscriptionRequested?.({
        id: newSubRef.id,
        ...subBase,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      await batch.commit();

      setPaymentStatusMsg(
        `Subscription command sent instantly to Admin & the Notification Alarm (${selectedPlan === 'monthly' ? 'Monthly 30 Days' : 'Weekly 7 Days'}). Once Admin approves, your account activates automatically and you will receive your confirmation message here.`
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

  const handleDriverOfferResponse = async (rawResponse: unknown): Promise<DispatchDecision> => {
    const decision = evaluateDriverDispatchResponse(rawResponse);

    // DENY / CANCEL: permanently cancel this ride, silence & lock out all alerts, and return to Driver's page
    if (decision !== 'Confirmed') {
      const declinedOfferId = incomingOffer?.id;
      if (!declinedOfferId) return 'Cancelled';
      markDriverOfferHandled(declinedOfferId, user?.uid, 'cancelled');
      markDriverOfferAlerted(declinedOfferId, user?.uid);
      dismissIncomingOfferAlerts();
      const declinedOfferIds = Array.isArray(incomingOffer?.offeredDriverIds)
        ? incomingOffer.offeredDriverIds.filter((id): id is string => typeof id === 'string')
        : [];
      incomingOfferIdRef.current = null;
      offerLocalDeadlineRef.current = null;
      setFocusedOfferRideId(null);
      setIncomingOffer(null);
      setPickupLandmarks([]);
      setActiveTab('dispatch');
      setGpsNotice('Ride permanently cancelled. Returning to Driver page — ready for new requests.');
      try {
        await updateDoc(doc(db, 'rides', declinedOfferId), {
          status: 'cancelled',
          currentOfferDriverId: '',
          offeredDriverIds: declinedOfferIds.slice(0, 20),
          notificationSent: true,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!msg.includes('permission') && !msg.includes('not-found')) {
          console.warn('Cancel denied offer skipped:', err);
        }
      }
      onReturnHome?.();
      return 'Cancelled';
    }

    const acceptedOffer = incomingOffer;
    const acceptedOfferId = acceptedOffer?.id;
    const driverUid = user?.uid;
    if (
      !driverUid ||
      !driver ||
      driver?.status !== 'active' ||
      !subActive ||
      !driver?.isOnline ||
      !acceptedOffer ||
      !acceptedOfferId ||
      activeTrip ||
      acceptingOfferBusy
    ) {
      return 'Cancelled';
    }

    // PERMANENTLY lock out this ride ID from ever popping up again as a request notification
    markDriverOfferHandled(acceptedOfferId, driverUid, 'accepted');
    markDriverOfferAlerted(acceptedOfferId, driverUid);
    primeDriverAudioChannel();
    dismissIncomingOfferAlerts();
    incomingOfferIdRef.current = null;
    offerLocalDeadlineRef.current = null;
    setFocusedOfferRideId(null);
    setIncomingOffer(null);
    setAcceptingOfferBusy(true);

    const safeDriverName = String(driver?.name || user?.displayName || 'B-Express Driver').slice(0, 100);
    const safeDriverPhone = String(driver?.phone || 'Not provided').slice(0, 32);
    const safeDriverMomo = String(driver?.momoNumber || driver?.phone || '').slice(0, 32);
    const safeDriverCar = String(driver?.carModel || 'Vehicle').slice(0, 80);
    const safeDriverPlate = String(driver?.carPlate || '').slice(0, 24);
    const rawPhoto = String(driver?.driverPhoto || DEFAULT_DRIVER_PHOTO);
    const safeDriverPhoto = rawPhoto.length <= 200000 ? rawPhoto : '';
    const resolvedDriverVehicleType: VehicleType = driver?.vehicleType || 'car';
    const safeCustomerName = String(acceptedOffer?.customerName || 'Passenger');
    const safePickupName = String(acceptedOffer?.pickupName || 'Pickup Location');

    // Calculate live BLUE pickup route along our custom app map roads + buildings/places
    const driverPosNow = resolveFirstValidCoord(
      latestPhoneFixRef.current
        ? { lat: latestPhoneFixRef.current?.lat, lng: latestPhoneFixRef.current?.lng }
        : null,
      liveDriverCoords,
      driver ? { lat: driver?.lat, lng: driver?.lng } : null
    );
    const pickupCoord = normalizeGeoCoord({
      lat: acceptedOffer?.pickupLat,
      lng: acceptedOffer?.pickupLng,
    });

    const fallbackDurationRaw = Number(acceptedOffer?.durationMins);
    let initialPickupEtaMins =
      Number.isFinite(fallbackDurationRaw) && fallbackDurationRaw > 0
        ? Math.max(1, Math.round(fallbackDurationRaw))
        : 2;
    const fallbackDistanceRaw = Number(acceptedOffer?.distanceKm);
    let initialPickupDistKm =
      Number.isFinite(fallbackDistanceRaw) && fallbackDistanceRaw >= 0
        ? fallbackDistanceRaw
        : 0;
    let initialSteps: RouteMetrics['steps'] = [];
    let initialSnapped = false;
    let initialLandmarks: string[] = [];

    if (driverPosNow && pickupCoord) {
      const pickupRoad = computeEmbeddedRoadRoute(
        driverPosNow,
        pickupCoord,
        cartography?.roads ?? [],
        {
          vehicleType: resolvedDriverVehicleType,
          destinationName: safePickupName,
          mapObjects: customMapObjects,
        }
      );
      if (typeof pickupRoad?.distanceKm === 'number' && Number.isFinite(pickupRoad.distanceKm)) {
        initialPickupDistKm = pickupRoad.distanceKm;
      }
      if (
        typeof pickupRoad?.durationMins === 'number' &&
        Number.isFinite(pickupRoad.durationMins) &&
        pickupRoad.durationMins > 0
      ) {
        initialPickupEtaMins = Math.max(1, Math.round(pickupRoad.durationMins));
      }
      initialSteps = Array.isArray(pickupRoad?.steps) ? pickupRoad.steps : [];
      initialSnapped = Boolean(pickupRoad?.snappedToEmbeddedNetwork);
      initialLandmarks = Array.isArray(pickupRoad?.landmarksAlongRoute)
        ? pickupRoad.landmarksAlongRoute
        : [];
    }

    // Clamp pickup metrics strictly within Firestore security rule bounds (0..500 km, 1..720 mins)
    // so remote GPS fixes or large distances NEVER trigger PERMISSION_DENIED on Accept.
    initialPickupDistKm = Math.min(
      500,
      Math.max(0, Number((Number.isFinite(initialPickupDistKm) ? initialPickupDistKm : 0).toFixed(2)))
    );
    initialPickupEtaMins = Math.min(
      720,
      Math.max(1, Math.round(Number.isFinite(initialPickupEtaMins) ? initialPickupEtaMins : 2))
    );

    try {
      // 1) Official Permanent Command: Accept immediately transitions to 'arriving' (LIVE BLUE PICKUP NAVIGATION)
      //    so BOTH Driver's panel and Passenger's panel launch pickup navigation with exact arrival minutes at once.
      await updateDoc(doc(db, 'rides', acceptedOfferId), {
        status: 'arriving',
        driverId: driverUid,
        driverName: safeDriverName,
        driverPhone: safeDriverPhone,
        driverMomo: safeDriverMomo,
        driverVehicleType: resolvedDriverVehicleType,
        driverCar: safeDriverCar,
        driverPlate: safeDriverPlate,
        driverPhoto: safeDriverPhoto,
        currentOfferDriverId: '',
        notificationSent: true,
        pickupEtaMins: initialPickupEtaMins,
        pickupDistanceKm: initialPickupDistKm,
        pickupRouteMode: 'go_pick_customer',
        updatedAt: serverTimestamp(),
      });

      // Mark driver busy in the background (non-blocking)
      void Promise.allSettled([
        updateDoc(doc(db, 'drivers', driverUid), {
          isBusy: true,
          updatedAt: serverTimestamp(),
        }),
        updateDoc(doc(db, 'drivers_public', driverUid), {
          isBusy: true,
          updatedAt: serverTimestamp(),
        }),
      ]);

      // Optimistically activate BLUE pickup navigation panel & map immediately
      const optimisticAcceptedTrip: RideRecord = {
        ...acceptedOffer,
        status: 'arriving',
        driverId: driverUid,
        driverName: safeDriverName,
        driverPhone: safeDriverPhone,
        driverMomo: safeDriverMomo,
        driverVehicleType: resolvedDriverVehicleType,
        driverCar: safeDriverCar,
        driverPlate: safeDriverPlate,
        driverPhoto: safeDriverPhoto,
        currentOfferDriverId: '',
        notificationSent: true,
        pickupEtaMins: initialPickupEtaMins,
        pickupDistanceKm: initialPickupDistKm,
        pickupRouteMode: 'go_pick_customer',
      };
      activeTripIdRef.current = acceptedOfferId;
      trackedActiveTripIdRef.current = acceptedOfferId;
      setTrackedActiveTripId(acceptedOfferId);
      try {
        window.sessionStorage.setItem(
          `bexpress_driver_active_trip_${driverUid}`,
          acceptedOfferId
        );
      } catch {
        // Non-fatal
      }
      setActiveTrip(optimisticAcceptedTrip);
      setPickupLandmarks(initialLandmarks);
      setRouteMetrics({
        distanceKm: initialPickupDistKm,
        durationMins: initialPickupEtaMins,
        source: initialSnapped ? 'google_routes' : 'direct_estimate',
        steps: initialSteps,
      });

      const acceptTransition = buildAcceptDispatchTransition({
        driverName: safeDriverName,
        pickupName: safePickupName,
        etaMins: initialPickupEtaMins,
      });
      setActiveTab('dispatch');
      setVoiceNavActive(Boolean(acceptTransition?.navigationEnabled));
      setNavStartSignal((prev) => prev + 1);

      const arrivalMsg = formatDriverArrivalCountdownMessage(initialPickupEtaMins);
      setGpsNotice(
        `Ride accepted! BLUE pickup navigation active to ${safePickupName} (${initialPickupDistKm} km) · Customer notified: "${arrivalMsg}".`
      );

      // Decoupled asynchronous voice confirmation
      emitDriverAudioEvent({
        type: 'ride_accepted',
        customerName: safeCustomerName,
        pickupName: safePickupName,
        etaMins: initialPickupEtaMins,
      });

      // Automatically scroll straight to the live BLUE pickup navigation map
      window.setTimeout(() => {
        driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 240);

      return 'Confirmed';
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('permission') || msg.includes('not-found')) {
        dismissIncomingOfferAlerts();
        setGpsNotice('This ride request was already cancelled or closed.');
      } else {
        console.warn('Accept offer interrupted:', err);
        setGpsNotice('Connection interrupted while accepting ride. Please check network.');
      }
      return 'Cancelled';
    } finally {
      setAcceptingOfferBusy(false);
    }
  };

  /**
   * Executes the driver's chosen post-accept command:
   * - 'go_pick_customer': Recalculates live navigation movements on the custom app map using
   *   embedded roads, custom map objects/landmarks, and live driver/customer coordinates,
   *   draws the route on the map, and sends the customer the exact calculated arrival minutes.
   * - 'navigation_route': Starts full live turn-by-turn navigation along the custom map roads
   *   and objects and notifies the customer with the recalculated pickup arrival minutes.
   */
  const handleDriverPickupCommand = async (mode: 'go_pick_customer' | 'navigation_route') => {
    const tripId = activeTrip?.id;
    const driverUid = user?.uid;
    if (!activeTrip || !tripId || !driverUid || pickupCommandBusy || tripActionBusy) return;

    primeDriverAudioChannel();
    setPickupCommandBusy(true);

    const safeCustomerName = String(activeTrip?.customerName || 'Passenger');
    const safePickupName = String(activeTrip?.pickupName || 'Pickup Location');
    const resolvedVehicle: VehicleType = driver?.vehicleType || activeTrip?.driverVehicleType || 'car';

    // Fresh driver coordinates + fresh customer coordinates (live feed first, fallback to booked pin)
    const driverCoordNow = resolveFirstValidCoord(
      latestPhoneFixRef.current
        ? { lat: latestPhoneFixRef.current?.lat, lng: latestPhoneFixRef.current?.lng }
        : null,
      liveDriverCoords,
      driver ? { lat: driver?.lat, lng: driver?.lng } : null,
      NAKONDE_CENTER
    )!;

    const custId = activeTrip?.customerId;
    const custLive = custId ? liveBackendLocations?.[custId] : undefined;
    const custLiveCoord =
      custLive && custLive?.role === 'customer' && Date.now() - (custLive?.updatedAt ?? 0) <= 90_000
        ? normalizeGeoCoord({ lat: custLive?.lat, lng: custLive?.lng })
        : null;
    const bookedPickupCoord = normalizeGeoCoord({
      lat: activeTrip?.pickupLat,
      lng: activeTrip?.pickupLng,
    });
    const customerCoordNow =
      resolveFirstValidCoord(custLiveCoord, bookedPickupCoord, NAKONDE_CENTER)!;

    // Recalculate movement route strictly on our custom app map roads + map objects/landmarks
    const recalculatedRoad = computeEmbeddedRoadRoute(
      driverCoordNow,
      customerCoordNow,
      cartography?.roads ?? [],
      {
        vehicleType: resolvedVehicle,
        destinationName: safePickupName,
        mapObjects: customMapObjects,
      }
    );

    const safeDistKm = Math.min(
      500,
      Math.max(
        0,
        Number(
          (typeof recalculatedRoad?.distanceKm === 'number' &&
          Number.isFinite(recalculatedRoad.distanceKm) &&
          recalculatedRoad.distanceKm >= 0
            ? recalculatedRoad.distanceKm
            : 0.2
          ).toFixed(2)
        )
      )
    );
    const safeEtaMins = Math.min(
      720,
      Math.max(
        1,
        Math.round(
          typeof recalculatedRoad?.durationMins === 'number' &&
            Number.isFinite(recalculatedRoad.durationMins) &&
            recalculatedRoad.durationMins > 0
            ? recalculatedRoad.durationMins
            : 1
        )
      )
    );
    const safeSteps = Array.isArray(recalculatedRoad?.steps) ? recalculatedRoad.steps : [];
    const safeLandmarks = Array.isArray(recalculatedRoad?.landmarksAlongRoute)
      ? recalculatedRoad.landmarksAlongRoute
      : [];

    setRouteMetrics({
      distanceKm: safeDistKm,
      durationMins: safeEtaMins,
      source: recalculatedRoad?.snappedToEmbeddedNetwork ? 'google_routes' : 'direct_estimate',
      steps: safeSteps,
    });
    setPickupLandmarks(safeLandmarks);

    try {
      await updateDoc(doc(db, 'rides', tripId), {
        status: 'arriving',
        pickupEtaMins: safeEtaMins,
        pickupDistanceKm: safeDistKm,
        pickupRouteMode: mode,
        updatedAt: serverTimestamp(),
      });

      setActiveTrip((prev) =>
        prev && prev.id === tripId
          ? {
              ...prev,
              status: 'arriving',
              pickupEtaMins: safeEtaMins,
              pickupDistanceKm: safeDistKm,
              pickupRouteMode: mode,
            }
          : prev
      );

      setActiveTab('dispatch');
      setVoiceNavActive(true);
      setNavStartSignal((prev) => prev + 1);

      const arrivalMsg = formatDriverArrivalCountdownMessage(safeEtaMins);
      const landmarkHint =
        safeLandmarks.length > 0 ? ` via ${safeLandmarks.slice(0, 2).join(', ')}` : '';
      setGpsNotice(
        mode === 'go_pick_customer'
          ? `Go Pick Customer active${landmarkHint} (${safeDistKm} km) · Customer notified: "${arrivalMsg}".`
          : `Navigation Route started to ${safePickupName}${landmarkHint} (${safeDistKm} km) · Customer notified: "${arrivalMsg}".`
      );

      // Decoupled background voice prompt
      emitDriverAudioEvent({
        type: 'ride_accepted',
        customerName: safeCustomerName,
        pickupName: safePickupName,
        etaMins: safeEtaMins,
      });

      window.setTimeout(() => {
        driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 220);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('permission') || msg.includes('not-found')) {
        activeTripIdRef.current = null;
        clearTrackedTripSession(driverUid);
        emitDriverAudioEvent({ type: 'stop_all' });
        setVoiceNavActive(false);
        setActiveTrip(null);
        setPickupLandmarks([]);
        setGpsNotice('This ride was cancelled or closed. You remain online for new rides.');
      } else {
        console.warn('Pickup command update skipped:', err);
        setGpsNotice('Could not start pickup route right now. Please tap again.');
      }
    } finally {
      setPickupCommandBusy(false);
    }
  };

  const handleAcceptOffer = async () => {
    await handleDriverOfferResponse('accept');
  };

  const handleRejectOffer = async () => {
    await handleDriverOfferResponse('deny');
  };

  const handleAdvanceTrip = async (nextStatus: 'arriving' | 'in_progress' | 'completed') => {
    const tripId = activeTrip?.id;
    const driverUid = user?.uid;
    if (!activeTrip || !tripId || !driverUid || tripActionBusy) return;
    setTripActionBusy(true);
    primeDriverAudioChannel();

    let completionEndPayload: {
      completedAt: number;
      endedLat: number;
      endedLng: number;
      endedLocationName: string;
    } | null = null;

    const plannedDropoffCoord = normalizeGeoCoord({
      lat: activeTrip?.dropoffLat,
      lng: activeTrip?.dropoffLng,
    });
    const safeDropoffName = String(activeTrip?.dropoffName || 'Destination');

    if (nextStatus === 'completed') {
      const driverPos = resolveFirstValidCoord(
        liveDriverCoords,
        driver ? { lat: driver?.lat, lng: driver?.lng } : null
      );
      const rawEndCoord = resolveFirstValidCoord(driverPos, plannedDropoffCoord, NAKONDE_CENTER)!;
      const endCoords: LatLngLiteral = {
        lat: Number(rawEndCoord?.lat?.toFixed(6) ?? NAKONDE_CENTER.lat),
        lng: Number(rawEndCoord?.lng?.toFixed(6) ?? NAKONDE_CENTER.lng),
      };
      const distFromPlannedDropoffKm = plannedDropoffCoord
        ? haversineKm(endCoords, plannedDropoffCoord)
        : Infinity;
      const nearestEnd = findNearestNakondePlace(endCoords);
      const livePlaceName = latestPhoneFixRef.current?.nearestPlaceName;
      const endedLocationName = String(
        distFromPlannedDropoffKm <= 0.35
          ? safeDropoffName
          : (nearestEnd?.distanceKm ?? Infinity) <= 0.35
            ? nearestEnd?.place?.name || safeDropoffName
            : (nearestEnd?.distanceKm ?? Infinity) <= 8
              ? `Near ${nearestEnd?.place?.name || safeDropoffName}`
              : livePlaceName || formatSafeCoordPair(endCoords, 4)
      ).slice(0, 160);

      completionEndPayload = {
        completedAt: Date.now(),
        endedLat: endCoords.lat,
        endedLng: endCoords.lng,
        endedLocationName,
      };
    }

    try {
      if (nextStatus === 'completed') {
        activeTripIdRef.current = null;
        clearTrackedTripSession(driverUid);
        emitDriverAudioEvent({ type: 'stop_all' });
        await updateDoc(doc(db, 'rides', tripId), {
          status: 'completed',
          ...(completionEndPayload ? completionEndPayload : {}),
          paymentMethod: activeTrip?.paymentMethod || 'pending',
          paidMarkedByDriver: Boolean(activeTrip?.paidMarkedByDriver),
          updatedAt: serverTimestamp(),
        });
        const canGoOnline = Boolean(driver && driver?.status === 'active' && subActive);
        driverMetaRef.current.isOnline = canGoOnline;
        const restorePayload = {
          isOnline: canGoOnline,
          isBusy: false,
          isMoving: false,
          speedKmh: 0,
          updatedAt: serverTimestamp(),
        };
        await Promise.allSettled([
          updateDoc(doc(db, 'drivers', driverUid), restorePayload),
          updateDoc(doc(db, 'drivers_public', driverUid), restorePayload),
        ]);
        setVoiceNavActive(false);
        setNavEndSignal((prev) => prev + 1);
        setActiveTrip(null);
        setActiveTab('dispatch');
        setDriverIsMoving(false);
        setDriverSpeedKmh(0);
        prevGpsRef.current = null;
        latestPhoneFixRef.current = null;
        scanDriverGps(true);
        setGpsNotice('Trip completed · Back Online & GPS synchronized for the next nearest ride');
        emitDriverAudioEvent({
          type: 'trip_completed',
          destinationName: completionEndPayload?.endedLocationName || safeDropoffName,
          arrived: true,
        });
        onReturnHome?.();
      } else {
        const pickedUpTimestamp = nextStatus === 'in_progress' ? Date.now() : activeTrip?.pickedUpAt ?? 0;
        await updateDoc(doc(db, 'rides', tripId), {
          status: nextStatus,
          ...(nextStatus === 'in_progress' ? { pickedUpAt: pickedUpTimestamp } : {}),
          paymentMethod: activeTrip?.paymentMethod || 'pending',
          paidMarkedByDriver: Boolean(activeTrip?.paidMarkedByDriver),
          updatedAt: serverTimestamp(),
        });
        setActiveTrip((prev) =>
          prev && prev.id === tripId
            ? { ...prev, status: nextStatus, pickedUpAt: pickedUpTimestamp }
            : prev
        );
        if (nextStatus === 'in_progress') {
          const vehicleLabel =
            driver?.vehicleType === 'truck'
              ? 'ride truck'
              : driver?.vehicleType === 'motorcycle'
                ? 'motorbike'
                : 'taxi car';
          const driverPosForDest = resolveFirstValidCoord(
            liveDriverCoords,
            driver ? { lat: driver?.lat, lng: driver?.lng } : null,
            { lat: activeTrip?.pickupLat, lng: activeTrip?.pickupLng }
          );
          let destDistanceKm =
            typeof activeTrip?.distanceKm === 'number' && Number.isFinite(activeTrip.distanceKm)
              ? activeTrip.distanceKm
              : 0;
          let destDurationMins = Math.max(1, Math.round(Number(activeTrip?.durationMins) || 2));
          let firstDestStep = undefined;

          if (driverPosForDest && plannedDropoffCoord) {
            const destRoad = computeEmbeddedRoadRoute(
              driverPosForDest,
              plannedDropoffCoord,
              cartography?.roads ?? [],
              {
                vehicleType: driver?.vehicleType || 'car',
                destinationName: safeDropoffName,
                mapObjects: customMapObjects,
              }
            );
            destDistanceKm =
              typeof destRoad?.distanceKm === 'number' && Number.isFinite(destRoad.distanceKm)
                ? destRoad.distanceKm
                : destDistanceKm;
            destDurationMins =
              typeof destRoad?.durationMins === 'number' &&
              Number.isFinite(destRoad.durationMins) &&
              destRoad.durationMins > 0
                ? Math.max(1, Math.round(destRoad.durationMins))
                : destDurationMins;
            const steps = Array.isArray(destRoad?.steps) ? destRoad.steps : [];
            firstDestStep = steps[0];
            setRouteMetrics({
              distanceKm: destDistanceKm,
              durationMins: destDurationMins,
              source: destRoad?.snappedToEmbeddedNetwork ? 'google_routes' : 'direct_estimate',
              steps,
            });
          }

          const pickupTransition = buildPickupConfirmedTransition({
            driverName: driver?.name || user?.displayName || 'Your Driver',
            dropoffName: safeDropoffName,
          });
          setVoiceNavActive(Boolean(pickupTransition?.navigationEnabled));
          setNavStartSignal((prev) => prev + 1);
          setGpsNotice(
            `GREEN Destination Navigation active to ${safeDropoffName} (${destDistanceKm} km · ~${destDurationMins} mins).`
          );
          emitDriverAudioEvent({
            type: 'pickup_started',
            vehicleLabel,
            dropoffName: safeDropoffName,
            firstStep: firstDestStep,
          });
          window.setTimeout(() => {
            driverMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 220);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('permission') || msg.includes('not-found')) {
        // Ride was already cancelled or completed concurrently — release driver cleanly
        activeTripIdRef.current = null;
        clearTrackedTripSession(driverUid);
        emitDriverAudioEvent({ type: 'stop_all' });
        setVoiceNavActive(false);
        setActiveTrip(null);
        setGpsNotice('This ride was already cancelled or closed. Back online for new rides.');
      } else {
        if (nextStatus === 'completed') {
          activeTripIdRef.current = tripId;
        }
        console.error('Advance trip failed:', err);
        setGpsNotice('Could not update trip status right now. Please try again.');
      }
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleCancelActiveTrip = async () => {
    const rideId = activeTrip?.id;
    const driverUid = user?.uid;
    if (!activeTrip || !rideId || !driverUid || tripActionBusy) return;
    setTripActionBusy(true);
    const canGoOnline = Boolean(driver && driver?.status === 'active' && subActive);
    try {
      markDriverOfferHandled(rideId, driverUid, 'cancelled');
      markDriverOfferAlerted(rideId, driverUid);
      activeTripIdRef.current = null;
      incomingOfferIdRef.current = null;
      offerLocalDeadlineRef.current = null;
      setFocusedOfferRideId(null);
      setIncomingOffer(null);
      clearTrackedTripSession(driverUid);
      driverMetaRef.current.isOnline = canGoOnline;
      emitDriverAudioEvent({ type: 'stop_all' });
      setVoiceNavActive(false);
      setPickupLandmarks([]);
      const restoreDriverState = {
        isOnline: canGoOnline,
        isBusy: false,
        isMoving: false,
        speedKmh: 0,
        updatedAt: serverTimestamp(),
      };
      try {
        await updateDoc(doc(db, 'rides', rideId), {
          status: 'cancelled',
          currentOfferDriverId: '',
          notificationSent: true,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!msg.includes('permission') && !msg.includes('not-found')) {
          throw err;
        }
      }
      await Promise.allSettled([
        updateDoc(doc(db, 'drivers', user.uid), restoreDriverState),
        updateDoc(doc(db, 'drivers_public', user.uid), restoreDriverState),
      ]);
      setActiveTrip(null);
      setActiveTab('dispatch');
      setDriverIsMoving(false);
      setDriverSpeedKmh(0);
      prevGpsRef.current = null;
      latestPhoneFixRef.current = null;
      scanDriverGps(true);
      setGpsNotice('Ride permanently cancelled · Returned to Driver page & ready for new rides.');
      onReturnHome?.();
    } catch (err) {
      activeTripIdRef.current = rideId;
      console.error('Cancel active trip failed:', err);
      setGpsNotice('Could not cancel the ride right now. Please tap cancel again.');
    } finally {
      setTripActionBusy(false);
    }
  };

  const handleMarkPaid = async (method: 'cash' | 'momo') => {
    if (!user || !activeTrip) return;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'rides', activeTrip.id), {
        paymentMethod: method,
        paidMarkedByDriver: true,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers', user.uid), {
        isBusy: false,
        isMoving: false,
        speedKmh: 0,
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'drivers_public', user.uid), {
        isBusy: false,
        isMoving: false,
        speedKmh: 0,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${activeTrip.id}`);
    }
  };

  // Earnings are tracked exclusively in the Admin panel.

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

  // STRICT ADMIN ACTIVATION & EXPIRY GATE:
  // Prior to Admin accepting/activating the driver's chosen subscription plan,
  // or once the 7-day / 30-day countdown ends, driver access is automatically deactivated.
  const isEffectivelyExpired =
    driver.subscriptionStatus === 'active' &&
    driver.subscriptionEndDate > 0 &&
    nowMs >= driver.subscriptionEndDate;

  if (driver.status !== 'active' || isEffectivelyExpired) {
    const isBlocked =
      driver.status === 'blocked' ||
      driver.subscriptionStatus === 'expired' ||
      isEffectivelyExpired;
    const isAwaitingAdmin =
      (driver.subscriptionStatus === 'pending' || driver.subscriptionStatus === 'code_issued') &&
      !isBlocked;
    return (
      <div className="flex-1 overflow-y-auto bg-blue-50/40 py-8 px-4 sm:px-6">
        <div className="max-w-xl mx-auto bg-white border-2 border-blue-200 rounded-3xl p-6 sm:p-8 space-y-5 shadow-sm">
          <div className="flex items-center gap-4">
            <div
              className={`w-14 h-14 rounded-2xl bg-white border-2 flex items-center justify-center shrink-0 p-1.5 shadow-xs ${
                isBlocked ? 'border-red-300' : 'border-blue-200'
              }`}
            >
              <RealIcon name="shield" alt="Status" tile={false} className="w-10 h-10" />
            </div>
            <div>
              <span
                className={`inline-block text-[11px] font-extrabold uppercase tracking-wider px-2.5 py-0.5 rounded-md ${
                  isBlocked
                    ? 'bg-red-100 text-red-800'
                    : isAwaitingAdmin
                      ? 'bg-sky-100 text-sky-900'
                      : 'bg-blue-100 text-blue-800'
                }`}
              >
                {isBlocked
                  ? 'Subscription Done · Automatically Deactivated'
                  : isAwaitingAdmin
                    ? 'Request Sent · Awaiting Admin Activation'
                    : 'Inactive · Subscription Required'}
              </span>
              <h2 className="text-xl font-extrabold text-blue-950 mt-1">
                {isBlocked
                  ? 'Subscription Expired · Renew Now'
                  : isAwaitingAdmin
                    ? 'Waiting for Admin to Activate'
                    : 'Choose Subscription Plan'}
              </h2>
            </div>
          </div>

          <p className="text-sm text-slate-600 leading-relaxed">
            {isBlocked
              ? 'Your subscription days are completed and your account has been automatically deactivated. Select a 7-Day Weekly or 30-Day Monthly plan and click Subscribe Now — once Admin activates you, your countdown will restart immediately.'
              : isAwaitingAdmin
                ? 'Your subscription plan has been sent to the Admin Panel. The moment Admin clicks Activate, your driver account will automatically activate and start counting your subscription days.'
                : 'Choose either 7 Days (Weekly) or 30 Days (Monthly) and click Subscribe Now. The moment Admin accepts and clicks Activate, your driver account activates automatically and starts your day countdown.'}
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
            driverStatus={isBlocked ? 'blocked' : driver.status}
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

          {/* Plan Selection & Subscribe Now Button (Direct Admin Activation) */}
          {isAwaitingAdmin ? (
            <div className="bg-blue-50 border-2 border-blue-400 rounded-2xl p-4 text-xs text-blue-950 font-semibold space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span>
                  Selected Plan:{' '}
                  <span className="font-extrabold">
                    {driver.subscriptionPlan === 'monthly'
                      ? 'Monthly Subscription (30 Days)'
                      : 'Weekly Subscription (7 Days)'}
                  </span>
                </span>
                <span className="px-2 py-0.5 rounded bg-blue-700 text-white text-[10px] font-extrabold uppercase">
                  Awaiting Admin
                </span>
              </div>
              <div className="text-slate-600 font-normal">
                Your selected plan is showing in the Admin Panel. The moment Admin clicks Activate, your driver account activates automatically and starts counting your subscription days.
              </div>
              <div className="pt-1 flex items-center justify-between gap-2 border-t border-blue-200">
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

  const effectiveOfferExpiresAt =
    incomingOffer && offerLocalDeadlineRef.current?.offerId === incomingOffer.id
      ? offerLocalDeadlineRef.current.expiresAt
      : incomingOffer?.offerExpiresAt || 0;
  const offerSecondsLeft =
    incomingOffer && effectiveOfferExpiresAt > nowMs
      ? Math.min(60, Math.max(0, Math.ceil((effectiveOfferExpiresAt - nowMs) / 1000)))
      : 0;

  const isTripStarted = activeTrip?.status === 'in_progress';
  const validDriverCoords: LatLngLiteral | null = resolveFirstValidCoord(
    liveDriverCoords,
    driver ? { lat: driver?.lat, lng: driver?.lng } : null
  );
  const currentDriverCoords: LatLngLiteral = validDriverCoords ?? NAKONDE_CENTER;

  // Real-time merged online fleet for Driver map (SSE/DB coordinates, orientation & rotation overlaid onto Firestore fleet)
  const liveOnlineFleetDrivers: DriverPublic[] = onlineFleetDrivers.map((d) => {
    const live = d?.uid ? liveBackendLocations?.[d.uid] : undefined;
    if (!live || live?.role !== 'driver' || nowMs - (live?.updatedAt ?? 0) > 90_000) return d;
    const liveHeading =
      typeof live?.heading === 'number' && Number.isFinite(live.heading) ? live.heading : d?.heading ?? 0;
    const liveRotation =
      typeof live?.rotationDeg === 'number' && Number.isFinite(live.rotationDeg)
        ? live.rotationDeg
        : typeof d?.rotationDeg === 'number' && Number.isFinite(d.rotationDeg)
          ? d.rotationDeg
          : liveHeading;
    const safeLiveCoord = normalizeGeoCoord({ lat: live?.lat, lng: live?.lng });
    return {
      ...d,
      lat: safeLiveCoord?.lat ?? d?.lat ?? NAKONDE_CENTER.lat,
      lng: safeLiveCoord?.lng ?? d?.lng ?? NAKONDE_CENTER.lng,
      heading: liveHeading,
      rotationDeg: liveRotation,
      speedKmh:
        typeof live?.speedKmh === 'number' && Number.isFinite(live.speedKmh)
          ? live.speedKmh
          : d?.speedKmh ?? 0,
      isMoving: Boolean(live?.isMoving),
    };
  });

  // Active pickup ride (either accepted/arriving trip or live incoming offer upon booking)
  const pickupTargetRide =
    activeTrip && activeTrip.status !== 'completed' ? activeTrip : incomingOffer;

  // Use live passenger GPS feed when available and fresh, falling back strictly to validated booked pickup pin
  const livePassengerCoords: LatLngLiteral | null = (() => {
    if (!pickupTargetRide) return null;
    const pinnedPickup = normalizeGeoCoord({
      lat: pickupTargetRide?.pickupLat,
      lng: pickupTargetRide?.pickupLng,
    });
    const custId = pickupTargetRide?.customerId;
    const custLive = custId ? liveBackendLocations?.[custId] : undefined;
    const custLiveCoord =
      custLive &&
      custLive.role === 'customer' &&
      nowMs - (custLive.updatedAt ?? 0) <= 90_000
        ? normalizeGeoCoord({ lat: custLive?.lat, lng: custLive?.lng })
        : null;

    if (custLiveCoord && (!pinnedPickup || haversineKm(pinnedPickup, custLiveCoord) <= 5)) {
      return custLiveCoord;
    }
    return pinnedPickup;
  })();

  const activeDropoffCoords: LatLngLiteral | null = normalizeGeoCoord({
    lat: activeTrip?.dropoffLat,
    lng: activeTrip?.dropoffLng,
  });
  const incomingOfferPickupCoords: LatLngLiteral | null = normalizeGeoCoord({
    lat: incomingOffer?.pickupLat,
    lng: incomingOffer?.pickupLng,
  });
  const incomingOfferDropoffCoords: LatLngLiteral | null = normalizeGeoCoord({
    lat: incomingOffer?.dropoffLat,
    lng: incomingOffer?.dropoffLng,
  });

  // Trigger BLUE pickup navigation route immediately upon booking (incomingOffer, accepted, arriving)
  // and switch to GREEN destination route once trip starts (in_progress)
  const navOrigin: LatLngLiteral | null =
    pickupTargetRide && validDriverCoords ? validDriverCoords : null;
  const navDest: LatLngLiteral | null =
    activeTrip?.status === 'in_progress'
      ? activeDropoffCoords
      : livePassengerCoords;

  const driverPickupEtaMins: number | null = (() => {
    if (!pickupTargetRide || !validDriverCoords || !livePassengerCoords || isTripStarted) {
      return null;
    }
    if (
      routeMetrics &&
      typeof routeMetrics.durationMins === 'number' &&
      Number.isFinite(routeMetrics.durationMins) &&
      routeMetrics.durationMins > 0
    ) {
      return Math.max(1, Math.round(routeMetrics.durationMins));
    }
    const roadRoute = computeEmbeddedRoadRoute(
      validDriverCoords,
      livePassengerCoords,
      cartography?.roads ?? [],
      {
        vehicleType: driver?.vehicleType || 'car',
        destinationName: pickupTargetRide?.pickupName || 'Pickup Location',
      }
    );
    const mins = roadRoute?.durationMins;
    return typeof mins === 'number' && Number.isFinite(mins) && mins > 0
      ? Math.max(1, Math.round(mins))
      : 1;
  })();

  // Dynamic Proximity Alert System for Driver's Map (Immediate <= 60m | Approaching 61-250m | Distant > 250m)
  const driverPassengerProximity = (() => {
    if (!pickupTargetRide || !validDriverCoords || !livePassengerCoords || isTripStarted) {
      return null;
    }
    const rideStatus =
      activeTrip && (activeTrip.status === 'accepted' || activeTrip.status === 'arriving')
        ? activeTrip.status
        : incomingOffer
          ? ('offered' as const)
          : null;
    if (!rideStatus) return null;
    const rawDistKm = haversineKm(validDriverCoords, livePassengerCoords);
    const distanceMeters = Math.max(
      0,
      Math.round((Number.isFinite(rawDistKm) ? rawDistKm : 0) * 1000)
    );
    const status: 'immediate' | 'approaching' | 'distant' =
      distanceMeters <= 60 ? 'immediate' : distanceMeters <= 250 ? 'approaching' : 'distant';
    const bearingDeg = computeBearingDegrees(validDriverCoords, livePassengerCoords) ?? undefined;
    return {
      distanceMeters,
      status,
      passengerName: pickupTargetRide?.customerName || 'Passenger',
      rideStatus,
      bearingDeg,
    };
  })();

  const incomingOfferDistanceToPickupText =
    validDriverCoords && incomingOfferPickupCoords
      ? haversineKm(validDriverCoords, incomingOfferPickupCoords)?.toFixed(2) ?? '0.00'
      : '--';

  const currentPlanLabel =
    driver?.subscriptionPlan === 'monthly' ? 'Monthly (30 Days)' : 'Weekly (7 Days)';

  return (
    <div className="flex-1 overflow-y-auto bg-blue-50/30">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5">
        {/* Top Axis: Approved Driver Controls, Trip State & Subscription Calendar */}
        <div className="bg-white border border-blue-200 rounded-3xl overflow-hidden shadow-sm">
          {/* Driver Header & Online Switch */}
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
              {driver.isOnline && subActive ? 'ONLINE' : 'OFFLINE'}
            </button>
          </div>

          {/* Ride Price Tier Switcher (Updates real vehicle icon & Cheaper/Expensive label on ALL maps) */}
          {(() => {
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

          {/* Subscription Status Banner */}
          {!subActive ? (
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
          )}

          {/* Sub-navigation Tabs (No Earnings Tab — Earnings are Admin-Only) */}
          <div className="grid grid-cols-2 gap-1 p-1 bg-blue-50 rounded-xl border border-blue-100">
            <button
              type="button"
              onClick={() => setActiveTab('dispatch')}
              className={`min-h-[36px] rounded-lg text-xs font-bold transition-colors ${
                activeTab === 'dispatch'
                  ? 'bg-blue-700 text-white shadow-sm'
                  : 'text-blue-900 hover:bg-blue-100/70'
              }`}
            >
              Dispatch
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
        </div>

        {/* Scrollable Tab Content */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 space-y-3.5">
          {activeTab === 'dispatch' && (
            <>
              {/* Incoming Ride Offer inline backup card (strict one-shot: hidden permanently once handled) */}
              {incomingOffer &&
                !activeTrip &&
                !acceptingOfferBusy &&
                !isDriverOfferHandled(incomingOffer.id, user?.uid) &&
                driver.status === 'active' &&
                subActive &&
                driver.isOnline && (
                <div className="border-2 border-emerald-600 bg-emerald-50/70 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-extrabold uppercase tracking-wider text-emerald-900">
                      Ringing · New Ride Request (1 Min)
                    </span>
                    <span className="px-2.5 py-1 bg-blue-700 text-white rounded-lg font-mono font-bold text-xs tabular-nums">
                      {offerSecondsLeft > 0 ? `${offerSecondsLeft}s / 60s` : 'SWITCHING'}
                    </span>
                  </div>
                  <div className="w-full h-1.5 bg-emerald-200 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-600 transition-all duration-700 rounded-full"
                      style={{ width: `${Math.min(100, Math.max(0, Math.round((offerSecondsLeft / 60) * 100)))}%` }}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3 bg-white border border-blue-200 rounded-xl p-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <img
                        src={incomingOffer.customerPhoto || DEFAULT_DRIVER_PHOTO}
                        alt={incomingOffer.customerName}
                        referrerPolicy="no-referrer"
                        className="w-11 h-11 rounded-full object-cover border-2 border-blue-500 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-extrabold text-slate-900 truncate">
                          {incomingOffer.customerName}
                        </div>
                        <div className="text-xs font-mono text-blue-700 font-semibold">
                          {incomingOffer?.distanceKm ?? 0} km · ~{incomingOffer?.durationMins ?? 1} mins
                        </div>
                      </div>
                    </div>
                    <div className="text-xl font-extrabold font-mono tabular-nums text-blue-950 shrink-0">
                      K{incomingOffer.priceZmw}
                    </div>
                  </div>

                  <div className="space-y-1 text-xs bg-white border border-blue-100 rounded-xl p-3">
                    <div>
                      <span className="font-bold text-blue-700">Pickup (Blue):</span>{' '}
                      {incomingOffer.pickupName}
                    </div>
                    <div>
                      <span className="font-bold text-emerald-700">Destination (Green):</span>{' '}
                      {incomingOffer.dropoffName}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={handleRejectOffer}
                      className="min-h-[44px] bg-red-50 border border-red-200 hover:bg-red-100 text-red-700 font-extrabold text-sm rounded-xl transition-colors"
                    >
                      DENY &amp; CANCEL
                    </button>
                    <button
                      type="button"
                      disabled={acceptingOfferBusy}
                      onClick={handleAcceptOffer}
                      className="min-h-[44px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-extrabold text-sm rounded-xl transition-colors"
                    >
                      {acceptingOfferBusy ? 'ACCEPTING...' : 'ACCEPT'}
                    </button>
                  </div>
                </div>
              )}

              {/* Active Trip Official Two-Color Navigation Panel (BLUE Pickup -> GREEN Destination) */}
              {activeTrip ? (
                <div
                  className={`border-2 rounded-2xl p-4 bg-white space-y-3.5 shadow-sm transition-colors ${
                    isTripStarted ? 'border-emerald-600' : 'border-blue-600'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-xs font-extrabold px-3 py-1 rounded-lg text-white ${
                        isTripStarted ? 'bg-emerald-600' : 'bg-blue-700'
                      }`}
                    >
                      {(activeTrip.status === 'accepted' || activeTrip.status === 'arriving') &&
                        `BLUE PICKUP NAVIGATION · ~${activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1} ${(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1) === 1 ? 'min' : 'mins'}`}
                      {activeTrip.status === 'in_progress' &&
                        `GREEN DESTINATION NAVIGATION · ${getDispatchRideState(activeTrip.status)}`}
                      {activeTrip.status === 'completed' && 'Trip Ended · Confirm Payment'}
                    </span>
                    <div className="text-right shrink-0">
                      <div className="text-lg font-extrabold font-mono tabular-nums text-blue-950">
                        K{activeTrip.priceZmw}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500">
                        {activeTrip?.distanceKm ?? 0} km
                        {(activeTrip?.promoDiscountZmw || 0) > 0 && (
                          <span className="text-emerald-700 font-bold ml-1">
                            ({activeTrip.promoCode})
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Official Two-Color Stage Banner: BLUE (Pickup Customer) -> GREEN (Destination Route Active) */}
                  {activeTrip.status !== 'completed' && (
                    <div
                      className={`rounded-2xl px-3.5 py-3 text-xs flex flex-wrap items-center justify-between gap-2 transition-colors shadow-xs ${
                        isTripStarted
                          ? 'bg-emerald-600 text-white'
                          : 'bg-blue-700 text-white'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-extrabold flex items-center gap-1.5">
                          <span className="w-2 h-2 rounded-full shrink-0 animate-ping bg-white" />
                          <span>
                            {isTripStarted
                              ? `Ride Started (GREEN Route) · ~${routeMetrics?.durationMins ?? activeTrip?.durationMins ?? 1} mins to ${activeTrip?.dropoffName || 'Destination'}`
                              : `Pick Up Customer (BLUE Route) · ~${activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1} ${(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1) === 1 ? 'min' : 'mins'} (${((driverPassengerProximity?.distanceMeters ?? 0) / 1000)?.toFixed(2) ?? '0.00'} km)`}
                          </span>
                        </div>
                        <div
                          className={`text-[11px] truncate mt-0.5 ${
                            isTripStarted ? 'text-emerald-100' : 'text-blue-100'
                          }`}
                        >
                          {isTripStarted
                            ? `Following GREEN custom map roads to ${activeTrip?.dropoffName || 'Destination'}`
                            : `Customer notified: "${formatDriverArrivalCountdownMessage(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1)}" · ${activeTrip?.pickupName || 'Pickup'}`}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => scanDriverGps(true)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-extrabold flex items-center gap-1 shrink-0 bg-white/15 hover:bg-white/25 text-white"
                      >
                        <Crosshair className={`w-3.5 h-3.5 ${scanningGps ? 'animate-spin' : ''}`} />
                        <span>Sync GPS</span>
                      </button>
                    </div>
                  )}

                  {/* Official Two-Color Driver Command Buttons: BLUE = Pick Up Customer | GREEN = Start Destination Navigation */}
                  {(activeTrip.status === 'accepted' || activeTrip.status === 'arriving') && (
                    <div className="rounded-2xl border-2 border-blue-200 bg-blue-50/50 p-3 space-y-2.5">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <button
                          type="button"
                          disabled={pickupCommandBusy || tripActionBusy}
                          onClick={() => void handleDriverPickupCommand('go_pick_customer')}
                          className="min-h-[50px] px-3.5 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors shadow-sm disabled:opacity-60"
                        >
                          <Navigation className="w-4 h-4 shrink-0" />
                          <span>
                            {pickupCommandBusy
                              ? 'Updating Blue Route...'
                              : 'Pick Up Customer (Blue Route)'}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={tripActionBusy || pickupCommandBusy}
                          onClick={() => void handleAdvanceTrip('in_progress')}
                          className="min-h-[50px] px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors shadow-sm disabled:opacity-60"
                        >
                          <RefreshCw className={`w-4 h-4 shrink-0 ${tripActionBusy ? 'animate-spin' : ''}`} />
                          <span>
                            {tripActionBusy
                              ? 'Starting Green Route...'
                              : 'Start Destination Navigation (Green)'}
                          </span>
                        </button>
                      </div>

                      {pickupLandmarks.length > 0 && (
                        <div className="text-[11px] bg-white border border-blue-100 rounded-xl px-2.5 py-1.5 text-slate-700">
                          <span className="font-bold text-blue-800">Custom Map Landmarks on Route:</span>{' '}
                          {pickupLandmarks.join(' → ')}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Customer Face + Call Button */}
                  <div className="flex items-center justify-between gap-2.5 bg-blue-50/50 border border-blue-200 rounded-xl p-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <img
                        src={activeTrip.customerPhoto || DEFAULT_DRIVER_PHOTO}
                        alt={activeTrip.customerName}
                        referrerPolicy="no-referrer"
                        className={`w-12 h-12 rounded-full object-cover border-2 shrink-0 ${
                          isTripStarted ? 'border-emerald-600' : 'border-blue-600'
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-extrabold text-slate-900 truncate">
                          {activeTrip.customerName}
                        </div>
                        <div className="text-xs font-mono text-slate-600 truncate">
                          {activeTrip.customerPhone}
                        </div>
                      </div>
                    </div>
                    <a
                      href={`tel:${activeTrip.customerPhone}`}
                      className={`min-h-[40px] px-3 rounded-xl font-bold text-xs flex items-center gap-1.5 shrink-0 transition-colors ${
                        isTripStarted
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                          : 'bg-blue-700 hover:bg-blue-800 text-white'
                      }`}
                    >
                      <RealIcon name="phone" alt="Call Client" className="w-4 h-4" />
                      Call Client
                    </a>
                  </div>

                  {/* Blue (Pickup) -> Green (Destination) Automatic B-Express Voice Navigation Card */}
                  {activeTrip.status !== 'completed' && (
                    <NavigationDirectionsCard
                      isTripStarted={Boolean(isTripStarted)}
                      title={
                        isTripStarted
                          ? 'En Route to Destination · Live Green Navigation'
                          : 'Pick Up Customer · Live Blue Navigation'
                      }
                      subtitle={
                        isTripStarted
                          ? `${activeTrip?.dropoffName || 'Destination'} · ${routeMetrics?.distanceKm ?? activeTrip?.distanceKm ?? 0} km · ~${routeMetrics?.durationMins ?? activeTrip?.durationMins ?? 1} mins`
                          : `~${activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1} ${(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1) === 1 ? 'min' : 'mins'} away · ${activeTrip?.pickupName || 'Pickup Location'}`
                      }
                      destinationName={
                        isTripStarted
                          ? activeTrip?.dropoffName || 'Destination'
                          : activeTrip?.pickupName || 'Pickup Location'
                      }
                      destinationCoords={
                        isTripStarted ? activeDropoffCoords : livePassengerCoords
                      }
                      userLocation={currentDriverCoords}
                      steps={routeMetrics?.steps ?? []}
                      routeSource={routeMetrics?.source}
                      autoStartActive={true}
                      suppressAutoStartSpeech={true}
                      disableAutoArrivalEnd={!isTripStarted}
                      allowAutoVoice={true}
                      autoStartSignal={navStartSignal}
                      autoEndSignal={navEndSignal}
                      onArrived={() => {
                        if (isTripStarted) {
                          void handleAdvanceTrip('completed');
                        }
                      }}
                      onConfirmArrival={() => void handleAdvanceTrip('completed')}
                      onCancelRide={() => void handleCancelActiveTrip()}
                      actionBusy={tripActionBusy}
                      onNavigationStateChange={setVoiceNavActive}
                    />
                  )}

                  <div className="text-xs space-y-1 bg-slate-50 border border-blue-100 rounded-xl p-2.5">
                    <div>
                      <span className="font-bold text-blue-700">Pickup (Blue):</span> {activeTrip.pickupName}
                      {!isTripStarted ? (
                        <span className="ml-1.5 font-mono font-extrabold text-blue-900">
                          (~{activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1}{' '}
                          {(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 1) === 1 ? 'min' : 'mins'} away)
                        </span>
                      ) : null}
                    </div>
                    <div>
                      <span className="font-bold text-emerald-700">Destination (Green):</span> {activeTrip.dropoffName}
                    </div>
                  </div>

                  {activeTrip.status === 'in_progress' && (
                    <button
                      type="button"
                      disabled={tripActionBusy}
                      onClick={() => void handleAdvanceTrip('completed')}
                      className="w-full min-h-[48px] bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm rounded-xl transition-colors disabled:opacity-60 shadow-sm"
                    >
                      {tripActionBusy ? 'ENDING RIDE...' : 'ARRIVED · END TRIP & RELEASE'}
                    </button>
                  )}

                  {['accepted', 'arriving', 'in_progress'].includes(activeTrip.status) && (
                    <button
                      type="button"
                      disabled={tripActionBusy}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleCancelActiveTrip();
                      }}
                      className="w-full min-h-[44px] bg-red-600 hover:bg-red-700 text-white font-extrabold text-xs sm:text-sm rounded-xl transition-colors disabled:opacity-60"
                    >
                      {tripActionBusy ? 'Cancelling Ride...' : 'Cancel Ride Permanently'}
                    </button>
                  )}

                  {activeTrip.status === 'completed' && !activeTrip.paidMarkedByDriver && (
                    <div className="space-y-2 pt-1">
                      <p className="text-xs font-bold text-blue-950">
                        Collect K{activeTrip.priceZmw} directly from customer & mark payment:
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => handleMarkPaid('cash')}
                          className="min-h-[44px] bg-blue-900 hover:bg-blue-950 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5"
                        >
                          <RealIcon name="cash" alt="Cash" className="w-5 h-5" />
                          Paid - Cash
                        </button>
                        <button
                          type="button"
                          onClick={() => handleMarkPaid('momo')}
                          className="min-h-[44px] bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5"
                        >
                          <RealIcon name="phone" alt="MoMo" className="w-5 h-5" />
                          Paid - MoMo
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                !incomingOffer && (
                  <div className="border border-blue-200 rounded-2xl p-3.5 bg-blue-50/40 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-blue-950">
                        <RealIcon name="mapPin" alt="Live GPS" className="w-5 h-5" />
                        <h3 className="text-xs font-extrabold">
                          {!driver.isOnline || !subActive
                            ? 'Currently Offline'
                            : driver.isMoving
                              ? `Online · Moving (${driver.speedKmh ?? 0} km/h) · Ready for Nearby Rides`
                              : 'Online · Ready for Nearest 1-to-5 Ride Offers'}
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
                )
              )}
            </>
          )}

          {activeTab === 'subscription' && (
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

      {/* Subscription Calendar Shown Automatically When Approved */}
      {activeTab === 'dispatch' && !activeTrip && !incomingOffer && (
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
          isTripStarted
            ? 'border-emerald-600'
            : activeTrip
              ? 'border-blue-600'
              : 'border-blue-200'
        }`}
      >
        <div
          className={`px-4 sm:px-5 py-3 border-b flex flex-wrap items-center justify-between gap-2 transition-colors ${
            isTripStarted
              ? 'bg-emerald-600 text-white border-emerald-700'
              : activeTrip
                ? 'bg-blue-700 text-white border-blue-800'
                : 'bg-white text-blue-950 border-blue-100'
          }`}
        >
          <span className="text-xs font-extrabold">
            {isTripStarted
              ? 'GREEN DESTINATION NAVIGATION · Ride Started'
              : activeTrip
                ? 'BLUE PICKUP NAVIGATION · Pick Up Customer'
                : 'B-Express 3D Live Navigation & Stand Map'}
          </span>
          <span
            className={`text-[11px] font-bold ${
              activeTrip ? 'text-white/95' : 'text-blue-700'
            }`}
          >
            {isTripStarted
              ? `Following GREEN Route to ${activeTrip?.dropoffName || 'Destination'} · ~${routeMetrics?.durationMins ?? activeTrip?.durationMins ?? 2} mins`
              : activeTrip
                ? `Following BLUE Route to ${activeTrip?.pickupName || 'Pickup'} · ~${activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 2} ${(activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? 2) === 1 ? 'min' : 'mins'} away`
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
            followPhoneGps={voiceNavActive || Boolean(activeTrip) || liveTrackingLocked}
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
            pickup={
              pickupTargetRide && livePassengerCoords
                ? {
                    name: pickupTargetRide?.pickupName || 'Pickup',
                    lat: livePassengerCoords.lat,
                    lng: livePassengerCoords.lng,
                  }
                : null
            }
            dropoff={
              activeTrip && activeDropoffCoords
                ? {
                    name: activeTrip?.dropoffName || 'Destination',
                    lat: activeDropoffCoords.lat,
                    lng: activeDropoffCoords.lng,
                  }
                : incomingOffer && incomingOfferDropoffCoords
                  ? {
                      name: incomingOffer?.dropoffName || 'Destination',
                      lat: incomingOfferDropoffCoords.lat,
                      lng: incomingOfferDropoffCoords.lng,
                    }
                  : null
            }
            routeOrigin={navOrigin}
            routeDestination={navDest}
            isTripStarted={Boolean(isTripStarted)}
            onlineDrivers={liveOnlineFleetDrivers}
            passengerProximity={driverPassengerProximity}
            showDriverNamesOnMap={true}
            assignedDriver={{
              uid: driver.uid,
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
            focusTarget={currentDriverCoords}
            onRouteComputed={setRouteMetrics}
            onMapClickSelect={(coords) => {
              const safeTap = normalizeGeoCoord(coords);
              if (!safeTap) return;
              setLiveTrackingLocked(false);
              void handleMoveDriverInNakonde(safeTap);
            }}
          />

          {/* Floating Larger B-Express 3D Voice Navigation Card (Blue before ride starts -> Green after ride starts) */}
          {activeTrip && activeTrip.status !== 'completed' && routeMetrics && (
            <div className="absolute bottom-24 left-3 z-20 w-[360px] max-w-[calc(100%-110px)]">
              <NavigationDirectionsCard
                isTripStarted={Boolean(isTripStarted)}
                title={
                  isTripStarted
                    ? 'En Route to Destination · Live Green Navigation'
                    : 'Pick Up Customer · Live Blue Navigation'
                }
                subtitle={`${routeMetrics?.distanceKm ?? 0} km · ~${isTripStarted ? routeMetrics?.durationMins ?? 1 : activeTrip?.pickupEtaMins ?? driverPickupEtaMins ?? routeMetrics?.durationMins ?? 1} mins`}
                destinationName={isTripStarted ? activeTrip?.dropoffName : activeTrip?.pickupName}
                destinationCoords={navDest}
                userLocation={currentDriverCoords}
                steps={routeMetrics?.steps ?? []}
                routeSource={routeMetrics?.source}
                autoStartActive={true}
                allowAutoVoice={false}
                disableAutoArrivalEnd={!isTripStarted}
                autoStartSignal={navStartSignal}
                autoEndSignal={navEndSignal}
                onNavigationStateChange={setVoiceNavActive}
              />
            </div>
          )}
        </div>
      </div>
    </div>

    {/* TOP-OF-SCREEN RINGING RIDE REQUEST OVERLAY (Strict One-Shot: permanently hidden once handled) */}
    {incomingOffer &&
      !activeTrip &&
      !acceptingOfferBusy &&
      !isDriverOfferHandled(incomingOffer.id, user?.uid) &&
      driver.status === 'active' &&
      subActive &&
      driver.isOnline && (
      <div className="fixed inset-0 z-[60] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
        <div className="w-full max-w-md max-h-[92dvh] overflow-y-auto bg-white rounded-3xl border-2 border-emerald-500 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
          {/* Ringing Header */}
          <div className="bg-emerald-700 text-white px-5 py-4 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="relative flex h-3.5 w-3.5 shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-300 opacity-90" />
                <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-amber-400" />
              </span>
              <div className="min-w-0">
                <div className="text-[11px] font-extrabold uppercase tracking-wider text-emerald-100">
                  Incoming Ride Request · 1-Min Countdown
                </div>
                <div className="text-sm font-extrabold truncate">
                  Nearest Approved Driver Match
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setRingMuted((m) => !m)}
                className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-[11px] font-extrabold text-white transition-colors"
              >
                {ringMuted ? 'Unmute' : 'Mute Ring'}
              </button>
              <span className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-mono font-extrabold text-xs tabular-nums">
                {offerSecondsLeft > 0 ? `${offerSecondsLeft}s / 60s` : '0s'}
              </span>
            </div>
          </div>
          <div className="w-full h-1.5 bg-emerald-100 overflow-hidden">
            <div
              className="h-full bg-amber-400 transition-all duration-700"
              style={{ width: `${Math.min(100, Math.max(0, Math.round((offerSecondsLeft / 60) * 100)))}%` }}
            />
          </div>

          {/* Passenger Face Portrait + Details */}
          <div className="p-5 space-y-4">
            <div className="flex flex-col items-center text-center space-y-2">
              <div className="relative">
                <span className="absolute -inset-1.5 rounded-full bg-emerald-400/35 animate-ping" />
                <img
                  src={incomingOffer.customerPhoto || DEFAULT_DRIVER_PHOTO}
                  alt={incomingOffer.customerName}
                  referrerPolicy="no-referrer"
                  className="relative w-24 h-24 rounded-full object-cover border-4 border-emerald-600 shadow-lg bg-slate-100"
                />
              </div>
              <div>
                <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Passenger Requesting Ride
                </div>
                <h3 className="text-xl font-extrabold text-slate-950">
                  {incomingOffer.customerName}
                </h3>
                {incomingOffer.customerPhone && (
                  <div className="text-xs font-semibold text-blue-700 mt-0.5">
                    {incomingOffer.customerPhone}
                  </div>
                )}
              </div>
            </div>

            {/* Fare & Distance Strip */}
            <div className="grid grid-cols-3 gap-2 bg-slate-50 border border-slate-200 rounded-2xl p-3 text-center">
              <div>
                <div className="text-[10px] font-bold uppercase text-slate-500">Fare</div>
                <div className="text-lg font-extrabold font-mono text-emerald-700">
                  K{incomingOffer.priceZmw}
                </div>
              </div>
              <div>
                <div className="text-[10px] font-bold uppercase text-slate-500">To Pickup</div>
                <div className="text-sm font-extrabold font-mono text-blue-900 mt-0.5">
                  {incomingOfferDistanceToPickupText} km
                </div>
              </div>
              <div>
                <div className="text-[10px] font-bold uppercase text-slate-500">Trip</div>
                <div className="text-sm font-extrabold font-mono text-slate-900 mt-0.5">
                  {incomingOffer?.distanceKm ?? 0} km
                </div>
              </div>
            </div>

            {/* Pickup & Dropoff */}
            <div className="bg-blue-50/70 border border-blue-200 rounded-2xl p-3.5 space-y-2 text-xs">
              <div className="flex items-start gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-blue-600 mt-1 shrink-0" />
                <div>
                  <span className="font-extrabold text-blue-900">Pickup: </span>
                  <span className="font-semibold text-slate-800">{incomingOffer.pickupName}</span>
                </div>
              </div>
              <div className="flex items-start gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 mt-1 shrink-0" />
                <div>
                  <span className="font-extrabold text-emerald-900">Destination: </span>
                  <span className="font-semibold text-slate-800">{incomingOffer.dropoffName}</span>
                </div>
              </div>
            </div>

            {/* Large Accept / Deny Buttons */}
            <div className="grid grid-cols-2 gap-3 pt-1">
              <button
                type="button"
                onClick={handleRejectOffer}
                className="min-h-[54px] touch-manipulation rounded-2xl bg-red-50 hover:bg-red-100 active:bg-red-200 border-2 border-red-300 text-red-700 font-extrabold text-sm sm:text-base transition-colors"
              >
                DENY &amp; CANCEL
              </button>
              <button
                type="button"
                disabled={acceptingOfferBusy}
                onClick={handleAcceptOffer}
                className="min-h-[54px] touch-manipulation rounded-2xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-60 text-white font-extrabold text-sm sm:text-base shadow-lg transition-colors"
              >
                {acceptingOfferBusy ? 'ACCEPTING...' : 'ACCEPT RIDE'}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
  </div>
  );
}
