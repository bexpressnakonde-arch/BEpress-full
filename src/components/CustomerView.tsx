import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  BellRing,
  CheckCircle2,
  Clock,
  Crosshair,
  Loader2,
  Navigation,
  Phone,
  ShieldCheck,
  Star,
  Volume2,
  XCircle,
} from 'lucide-react';
import { RealIcon } from './RealIcon';
import {
  DEFAULT_DRIVER_PHOTO,
  NAKONDE_CENTER,
  NAKONDE_PLACES,
  RIDE_CATEGORIES,
  applyPromoDiscount,
  calculateNakondeFare,
  findNearestNakondePlace,
  formatVehicleTypeLabel,
  getDriverRideTierInfo,
  getRideCategoryMeta,
  haversineKm,
  isPeakHourActive,
  isSubscriptionCurrentlyActive,
  formatPromoCodeWithBX,
  resolveDriverRideCategory,
  sanitizePromoCode,
} from '../data/nakondePlaces';
import { OperationType, db, handleFirestoreError } from '../firebase';
import type {
  AppConfig,
  DriverPublic,
  LatLngLiteral,
  PricingSettings,
  PromoCodePublic,
  RequestedVehicleType,
  RideCategory,
  RideRecord,
  RouteMetrics,
  VehicleType,
} from '../types';
import { NakondeMap, type MapPickedPlace } from './NakondeMap';
import { NakondeSearchBox, type SelectedLocation } from './NakondeSearchBox';
import { NavigationDirectionsCard } from './NavigationDirectionsCard';
import { GpsPermissionPrompt } from './GpsPermissionPrompt';
import {
  type PhoneLocationFix,
  type PhoneLocationPermissionState,
  analyzeLocationFixQuality,
  checkPhoneLocationPermission,
  clearIncomingPageLocationCommand,
  createPhoneLocationFix,
  enrichFixWithRealPlaceName,
  isValidGeoCoord,
  normalizeGeoCoord,
  parseIncomingPageLocationCommand,
  reverseGeocodeCoords,
  startWhatsAppStylePhoneGps,
} from '../utils/phoneLocation';
import {
  allocateNearestDriverByTravelTime,
  isApprovedAvailableDriver,
  type ProximityAllocationResult,
} from '../utils/proximityAllocation';
import {
  publishLivePresenceToBackend,
  subscribeToLiveDriverStream,
  type LiveDriverStreamRecord,
} from '../utils/driverLocationStream';
import {
  subscribeToDatabaseLiveLocations,
  subscribeToGpsPermissionChanges,
} from '../utils/liveGpsTracker';
import {
  requestDeviceOrientationAccess,
  startDeviceOrientationTracker,
} from '../utils/deviceOrientationTracker';
import {
  speakApproachingDriver,
  speakNavigationEnd,
  speakPickupStarted,
  stopVoiceNavigation,
  unlockVoiceNavigationAudio,
} from '../utils/voiceNavigation';
import {
  clearActiveRideBrowserStorage,
  computeSafeDriveMetrics,
  hasCustomerAnnouncedAcceptance,
  isRidePermanentlyCancelled,
  isRideStatusActive,
  markCustomerAnnouncedAcceptance,
  markRidePermanentlyCancelled,
  recordActiveRideSession,
  safeFormatNumber,
  terminateCustomerStaleBookings,
  terminateRidePermanently,
} from '../utils/rideSessionManager';
import {
  PICKUP_ZONE_RADIUS_METERS,
  closePassengerProximityNotification,
  enablePassengerBackgroundAlerts,
  setPassengerTrackingActive,
  stopPassengerArrivalRingtone,
  triggerPassengerDriverNearbyAlert,
} from '../utils/passengerAlertChannel';
import {
  DRIVER_ACCEPTANCE_TIMEOUT_MS,
  clearRideRecoverySnapshot,
  flushOfflineRideTransitions,
  isDropoffPhaseStatus,
  isPickupPhaseStatus,
  isPreAcceptanceStatus,
  loadRideRecoverySnapshot,
  reDispatchTimedOutOfferAtomically,
  saveRideRecoverySnapshot,
} from '../utils/rideStateEngine';
import { useResolvedMapCartography } from '../hooks/useMapCartography';

interface CustomerViewProps {
  user: User | null;
  pricing: PricingSettings;
  appConfig: AppConfig;
  initialCategory?: RideCategory;
  onRequireAuth: () => void;
  onOpenPromos?: () => void;
  onReturnHome?: () => void;
}

const POPULAR_NAKONDE_IDS = [
  'nakonde-border-post',
  'tunduma-border-side',
  'nakonde-district-hospital',
  'nakonde-bus-station',
  'shoprite-nakonde',
  'nakonde-railway-station',
];

export function CustomerView({
  user,
  pricing,
  appConfig,
  initialCategory,
  onRequireAuth,
  onOpenPromos,
  onReturnHome,
}: CustomerViewProps) {
  const cartography = useResolvedMapCartography();
  // Current Location & Live Tracking State (strictly optional until user allows or adds manually)
  const [userLocation, setUserLocation] = useState<LatLngLiteral | null>(null);
  const [gpsAccuracyMeters, setGpsAccuracyMeters] = useState<number | null>(null);
  const [latestPhoneFix, setLatestPhoneFix] = useState<PhoneLocationFix | null>(null);
  const [gpsFailureReason, setGpsFailureReason] = useState<string | null>(null);
  const [gpsStatus, setGpsStatus] = useState<'scanning' | 'active' | 'outside_nakonde' | 'off'>('off');
  const [customerIsMoving, setCustomerIsMoving] = useState(false);
  const [customerSpeedKmh, setCustomerSpeedKmh] = useState(0);
  const [customerHeading, setCustomerHeading] = useState<number | null>(null);
  const [customerRotationDeg, setCustomerRotationDeg] = useState<number | null>(null);
  const [livePickupSynced, setLivePickupSynced] = useState(false);
  const [showPermissionPrompt, setShowPermissionPrompt] = useState(true);
  const [gpsPermissionState, setGpsPermissionState] =
    useState<PhoneLocationPermissionState>('prompt');
  const [customerPhone, setCustomerPhone] = useState('');
  const [voiceNavActive, setVoiceNavActive] = useState(false);
  const [arrivalCongratulation, setArrivalCongratulation] = useState<string | null>(null);
  const stopGpsWatchRef = useRef<(() => void) | null>(null);
  const latestPhoneFixRef = useRef<PhoneLocationFix | null>(null);
  const lastCustomerMoveMsRef = useRef<number>(0);
  const customerRotationDegRef = useRef<number | null>(null);
  const localCustomerGpsTimestampRef = useRef<number>(0);
  const lastCustomerStreamPublishMsRef = useRef<number>(0);
  const userRef = useRef<User | null>(user);
  const livePickupSyncedRef = useRef(false);
  const pickupInputRef = useRef<HTMLInputElement | null>(null);
  const dropoffInputRef = useRef<HTMLInputElement | null>(null);

  const trucksEnabled = appConfig.trucksEnabled ?? true;

  // Pickup, Dropoff & 3 Ride Categories: Motorbikes, Taxi Cars, and Ride Trucks
  const [pickup, setPickup] = useState<SelectedLocation | null>(null);
  const [dropoff, setDropoff] = useState<SelectedLocation | null>(null);
  const [rateSegment, setRateSegment] = useState<VehicleType>(() => {
    if (initialCategory) return getRideCategoryMeta(initialCategory).vehicleType;
    return appConfig.motorcyclesEnabled ? 'motorcycle' : 'car';
  });
  const [rideCategory, setRideCategory] = useState<RideCategory>(() => {
    if (initialCategory) return initialCategory;
    return appConfig.motorcyclesEnabled ? 'moto_budget' : 'car_economy';
  });
  const [routeMetrics, setRouteMetrics] = useState<RouteMetrics | null>(null);
  const [boundaryNotice, setBoundaryNotice] = useState<string | null>(null);
  const [mapClickTarget, setMapClickTarget] = useState<'pickup' | 'dropoff'>('pickup');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Promo Code State (supports 10% guaranteed discount for first-time promo users)
  const [promoInput, setPromoInput] = useState('');
  const [appliedPromo, setAppliedPromo] = useState<PromoCodePublic | null>(null);
  const [promoChecking, setPromoChecking] = useState(false);
  const [promoFeedback, setPromoFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [isFirstTimePromoRider, setIsFirstTimePromoRider] = useState(true);

  // Live Online Subscribed Drivers
  const [onlineDrivers, setOnlineDrivers] = useState<DriverPublic[]>([]);
  const customerMapSectionRef = useRef<HTMLDivElement | null>(null);

  // Fresh Active Ride Booking, Permanent Cancellation & Rating State
  const [activeRide, setActiveRide] = useState<RideRecord | null>(null);
  const [bookingBusy, setBookingBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [activeRideNavSignal, setActiveRideNavSignal] = useState(0);
  const [completedRideToRate, setCompletedRideToRate] = useState<RideRecord | null>(null);
  const [ratingValue, setRatingValue] = useState(5);
  const [ratingComment, setRatingComment] = useState('');
  const [ratingSubmitting, setRatingSubmitting] = useState(false);
  const prevActiveRideIdRef = useRef<string | null>(null);
  const lastRidePickupSyncMsRef = useRef<number>(0);
  const announcedTripStartIdsRef = useRef<Set<string>>(new Set());
  const announcedCompletedIdsRef = useRef<Set<string>>(new Set());
  const failoverInFlightRef = useRef<string | null>(null);
  const searchingDispatchInFlightRef = useRef<string | null>(null);
  const customerScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledPendingRideIdRef = useRef<string | null>(null);
  // Explicit passenger phase transition: 'Requesting' -> 'Driver Accepted' -> 'Waiting for Arrival'
  const [driverAcceptedFlashRideId, setDriverAcceptedFlashRideId] = useState<string | null>(null);
  const [driverNearbyBannerActive, setDriverNearbyBannerActive] = useState(false);

  // Refresh clock (1s while an offer countdown is active, 30s otherwise for Peak Hours preview)
  const offerTickFast = activeRide?.status === 'offered' || activeRide?.status === 'pending';
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), offerTickFast ? 1000 : 30000);
    return () => window.clearInterval(t);
  }, [offerTickFast]);

  // Sync preferred category if user navigated from Home/Intro directly into a category
  useEffect(() => {
    if (!initialCategory) return;
    const meta = getRideCategoryMeta(initialCategory);
    if (meta.vehicleType === 'motorcycle' && !appConfig.motorcyclesEnabled) return;
    if (meta.vehicleType === 'truck' && !trucksEnabled) return;
    setRateSegment(meta.vehicleType);
    setRideCategory(meta.id);
  }, [initialCategory, appConfig.motorcyclesEnabled, trucksEnabled]);

  // Reset segment if Admin disables motorbikes or ride trucks
  useEffect(() => {
    if (!appConfig.motorcyclesEnabled && rateSegment === 'motorcycle') {
      setRateSegment('car');
      setRideCategory('car_economy');
    } else if (!trucksEnabled && rateSegment === 'truck') {
      setRateSegment('car');
      setRideCategory('car_economy');
    }
  }, [appConfig.motorcyclesEnabled, trucksEnabled, rateSegment]);

  // Check if signed-in rider is using a promo code for the first time
  useEffect(() => {
    if (!user) {
      setIsFirstTimePromoRider(true);
      return;
    }
    let cancelled = false;
    getDocs(
      query(
        collection(db, 'rides'),
        where('customerId', '==', user.uid),
        limit(25)
      )
    )
      .then((snap) => {
        if (cancelled) return;
        const usedBefore = snap.docs.some((d) => {
          const r = d.data() as Partial<RideRecord>;
          return Boolean(r.promoCode && r.status !== 'cancelled');
        });
        setIsFirstTimePromoRider(!usedBefore);
      })
      .catch(() => {
        if (!cancelled) setIsFirstTimePromoRider(true);
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Clear applied promo if Admin disables promo codes
  useEffect(() => {
    if (!appConfig.promoCodesEnabled && appliedPromo) {
      setAppliedPromo(null);
      setPromoFeedback(null);
    }
  }, [appConfig.promoCodesEnabled, appliedPromo]);

  // Clear boundary toast after 3.5s
  useEffect(() => {
    if (!boundaryNotice) return;
    const t = window.setTimeout(() => setBoundaryNotice(null), 3500);
    return () => window.clearTimeout(t);
  }, [boundaryNotice]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Unified Synchronize GPS: automatically selects the best available live location source
  // (phone GPS / Google Maps device location / incoming location coordinates), locks onto live GPS,
  // switches on continuous movement tracking, and streams live pickup coordinates during active rides.
  const runGpsScan = useCallback((isUserClick = false) => {
    if (isUserClick) {
      unlockVoiceNavigationAudio();
      void requestDeviceOrientationAccess();
    }
    if (!('geolocation' in navigator)) {
      const msg =
        'Phone GPS is unavailable on this browser. Please allow Location access in your device settings or type your pickup place.';
      setGpsStatus('off');
      setGpsFailureReason(msg);
      return;
    }
    if (stopGpsWatchRef.current) {
      stopGpsWatchRef.current();
      stopGpsWatchRef.current = null;
    }
    setGpsStatus('scanning');
    setGpsFailureReason(null);
    setShowPermissionPrompt(false);

    if (isUserClick) {
      livePickupSyncedRef.current = true;
      setLivePickupSynced(true);
    }

    let firstFixDelivered = false;
    stopGpsWatchRef.current = startWhatsAppStylePhoneGps({
      onFix: (fix) => {
        const prevFix = latestPhoneFixRef.current;
        const analysis = analyzeLocationFixQuality(fix, prevFix);
        const labelEnriched = Boolean(prevFix && fix.label !== prevFix.label);

        // Always deliver the first fix and real-world place name enrichments; filter noisy indoor drift afterwards
        if (firstFixDelivered && prevFix && !analysis.shouldAcceptUpdate && !labelEnriched) {
          return;
        }

        const isInitialLock = !firstFixDelivered;
        firstFixDelivered = true;
        const nowMs = Date.now();
        let computedSpeedKmh = 0;
        if (typeof fix.speedMps === 'number' && fix.speedMps >= 0) {
          computedSpeedKmh = fix.speedMps * 3.6;
        } else if (prevFix && fix.timestamp > prevFix.timestamp) {
          const elapsedSec = Math.max(0.5, (fix.timestamp - prevFix.timestamp) / 1000);
          if (analysis.movedMeters >= 7) {
            computedSpeedKmh = (analysis.movedMeters / elapsedSec) * 3.6;
          }
        }
        const safeSpeed = Math.min(180, Math.max(0, Number(computedSpeedKmh.toFixed(1))));
        const movedNow = safeSpeed >= 2.5 || (!isInitialLock && analysis.movedMeters >= 7);
        if (movedNow) {
          lastCustomerMoveMsRef.current = nowMs;
        }
        const activelyMoving =
          movedNow ||
          (lastCustomerMoveMsRef.current > 0 && nowMs - lastCustomerMoveMsRef.current < 12000);

        latestPhoneFixRef.current = fix;

        const coords = { lat: fix.lat, lng: fix.lng };
        setUserLocation(coords);
        setGpsAccuracyMeters(fix.accuracyMeters);
        setLatestPhoneFix(fix);
        setCustomerIsMoving(activelyMoving);
        setCustomerSpeedKmh(activelyMoving ? safeSpeed : 0);
        if (typeof fix.heading === 'number' && Number.isFinite(fix.heading)) {
          setCustomerHeading(fix.heading);
        }
        setGpsStatus('active');
        setGpsFailureReason(null);
        localCustomerGpsTimestampRef.current = nowMs;

        // Stream signed-in Google customer location + compass rotation to backend SSE hub
        // so their phone location syncs automatically to their laptop and drivers/admin maps
        const signedInUser = userRef.current;
        if (
          signedInUser &&
          (isInitialLock ||
            isUserClick ||
            nowMs - lastCustomerStreamPublishMsRef.current >= 1100)
        ) {
          lastCustomerStreamPublishMsRef.current = nowMs;
          const resolvedHeading =
            typeof fix.heading === 'number' && Number.isFinite(fix.heading)
              ? fix.heading
              : customerRotationDegRef.current ?? 0;
          const resolvedRotation = customerRotationDegRef.current ?? resolvedHeading;
          void publishLivePresenceToBackend({
            user: signedInUser,
            role: 'customer',
            lat: fix.lat,
            lng: fix.lng,
            timestamp: fix.timestamp,
            heading: resolvedHeading,
            rotationDeg: resolvedRotation,
            speedKmh: activelyMoving ? safeSpeed : 0,
            accuracyMeters: fix.accuracyMeters,
            isMoving: activelyMoving,
            displayName: signedInUser.displayName || 'Rider',
            photoUrl: signedInUser.photoURL,
            source: 'watchPosition',
          });
        }

        if (isInitialLock && isUserClick) {
          setBoundaryNotice(
            fix.accuracyMeters
              ? `GPS Synchronized · ${fix.nearestPlaceName} (±${fix.accuracyMeters}m)`
              : `GPS Synchronized · ${fix.nearestPlaceName}`
          );
        } else if (!isInitialLock && livePickupSyncedRef.current && analysis.movedMeters >= 15) {
          setBoundaryNotice(
            activelyMoving && safeSpeed >= 3
              ? `Moving (${Math.round(safeSpeed)} km/h) · ${fix.nearestPlaceName}`
              : `Live GPS updated · moved ${analysis.movedMeters}m (${fix.nearestPlaceName})`
          );
        }

        // Continuously update pickup point as the user moves while live tracking is synced
        if (livePickupSyncedRef.current || isInitialLock) {
          setPickup((prev) => {
            const isManualPickup =
              Boolean(prev) &&
              !livePickupSyncedRef.current &&
              !prev!.name.startsWith('Current Location') &&
              !prev!.name.startsWith('WhatsApp Location') &&
              !prev!.name.startsWith('Your Location');

            if (isManualPickup) {
              return prev;
            }
            livePickupSyncedRef.current = true;
            setLivePickupSynced(true);
            return {
              name: fix.label,
              lat: fix.lat,
              lng: fix.lng,
              zone: fix.zone,
            };
          });
          if (isInitialLock) {
            setMapClickTarget('dropoff');
          }
        }
      },
      onError: (msg) => {
        setGpsStatus('off');
        setGpsFailureReason(msg);
      },
    });
  }, []);

  const applySynchronizedFix = useCallback(
    (fix: PhoneLocationFix) => {
      latestPhoneFixRef.current = fix;
      const coords = { lat: fix.lat, lng: fix.lng };
      setUserLocation(coords);
      setGpsAccuracyMeters(fix.accuracyMeters);
      setLatestPhoneFix(fix);
      setGpsStatus('active');
      setGpsFailureReason(null);
      setShowPermissionPrompt(false);

      const isLiveGps = fix.source === 'gps';
      livePickupSyncedRef.current = isLiveGps;
      setLivePickupSynced(isLiveGps);

      setPickup({
        name: fix.label,
        lat: fix.lat,
        lng: fix.lng,
        zone: fix.zone,
      });
      setMapClickTarget('dropoff');
      setBoundaryNotice(
        `GPS Synchronized · ${fix.nearestPlaceName}${fix.accuracyMeters ? ` (±${fix.accuracyMeters}m)` : ''}`
      );

      if (user) {
        updateDoc(doc(db, 'users_customers', user.uid), {
          lastLat: fix.lat,
          lastLng: fix.lng,
          lastLocationLabel: fix.label.slice(0, 140),
          lastLocationSource: fix.source,
          updatedAt: serverTimestamp(),
        }).catch(() => {
          // Non-fatal if profile doc is not created yet
        });
      }

      if (!stopGpsWatchRef.current) {
        runGpsScan(false);
      }
    },
    [runGpsScan, user]
  );

  // Silently auto-apply incoming navigation/location coordinates (`?wa_loc=lat,lng`) without any WhatsApp modal
  useEffect(() => {
    const incomingCoords = parseIncomingPageLocationCommand();
    if (!incomingCoords) return;
    let cancelled = false;
    const baseFix = createPhoneLocationFix(incomingCoords.lat, incomingCoords.lng, {
      accuracyMeters: null,
      source: 'gps',
    });
    clearIncomingPageLocationCommand();
    applySynchronizedFix(baseFix);
    void enrichFixWithRealPlaceName(baseFix).then((enriched) => {
      if (!cancelled) {
        applySynchronizedFix(enriched);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applySynchronizedFix]);

  // Observe live browser GPS permission state so the prompt reflects granted/prompt/denied in real time
  useEffect(() => {
    return subscribeToGpsPermissionChanges((state) => {
      setGpsPermissionState(state);
      if (state === 'granted') {
        setShowPermissionPrompt(false);
      } else if (state === 'denied') {
        setShowPermissionPrompt(true);
      }
    });
  }, []);

  // Immediately sense current live phone location when GPS permission is already granted, and on resume
  useEffect(() => {
    let cancelled = false;
    let lastResumeMs = 0;

    const triggerCustomerLiveSync = (forceFresh = false) => {
      checkPhoneLocationPermission().then((perm) => {
        if (cancelled) return;
        setGpsPermissionState(perm);
        if (perm === 'granted') {
          if (forceFresh) {
            latestPhoneFixRef.current = null;
          }
          livePickupSyncedRef.current = true;
          setLivePickupSynced(true);
          runGpsScan(false);
        } else if (perm === 'prompt' || perm === 'denied') {
          setShowPermissionPrompt(true);
        }
      });
    };

    triggerCustomerLiveSync(false);

    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastResumeMs < 2500) return;
      lastResumeMs = now;
      triggerCustomerLiveSync(true);
    };
    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('focus', handleResume);
      if (stopGpsWatchRef.current) {
        stopGpsWatchRef.current();
        stopGpsWatchRef.current = null;
      }
    };
  }, [runGpsScan, user?.uid]);

  // Ensure customer profile doc exists when signed in
  useEffect(() => {
    if (!user) return;
    const customerRef = doc(db, 'users_customers', user.uid);
    setDoc(
      customerRef,
      {
        uid: user.uid,
        name: user.displayName || 'Nakonde Rider',
        phone: customerPhone || user.phoneNumber || '',
        email: user.email || '',
        photoUrl: user.photoURL || '',
        role: 'customer',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    ).catch(() => {
      // ignore if existing doc has immutable createdAt
    });
  }, [user, customerPhone]);

  // Listen to online active subscribed drivers in Nakonde when signed in
  useEffect(() => {
    if (!user) {
      setOnlineDrivers([]);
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
        const now = Date.now();
        const activeList: DriverPublic[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data() as DriverPublic;
          if (isSubscriptionCurrentlyActive(data.subscriptionStatus, data.subscriptionEndDate, now)) {
            activeList.push(data);
          }
        });
        setOnlineDrivers(activeList);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'drivers_public')
    );
    return unsub;
  }, [user]);

  const [liveBackendLocations, setLiveBackendLocations] = useState<
    Record<string, LiveDriverStreamRecord>
  >({});

  // Continuously capture phone/device compass orientation & rotation for customer marker
  // and stream rotation updates to the backend so phone turns mirror live on laptop/driver maps.
  useEffect(() => {
    let lastOrientationPushMs = 0;
    let lastPushedRotationDeg: number | null = null;

    return startDeviceOrientationTracker(
      (sample) => {
        customerRotationDegRef.current = sample.rotationDeg;
        setCustomerRotationDeg(sample.rotationDeg);

        const signedInUser = userRef.current;
        const latestFix = latestPhoneFixRef.current;
        if (!signedInUser || !latestFix || !isValidGeoCoord(latestFix)) return;

        const now = Date.now();
        const delta =
          lastPushedRotationDeg === null
            ? 180
            : Math.abs(((sample.rotationDeg - lastPushedRotationDeg + 540) % 360) - 180);

        if (delta < 8 || now - lastOrientationPushMs < 1200) return;
        lastOrientationPushMs = now;
        lastPushedRotationDeg = sample.rotationDeg;
        lastCustomerStreamPublishMsRef.current = now;

        void publishLivePresenceToBackend({
          user: signedInUser,
          role: 'customer',
          lat: latestFix.lat,
          lng: latestFix.lng,
          heading:
            typeof latestFix.heading === 'number' && Number.isFinite(latestFix.heading)
              ? latestFix.heading
              : sample.rotationDeg,
          rotationDeg: sample.rotationDeg,
          speedKmh: 0,
          accuracyMeters: latestFix.accuracyMeters,
          isMoving: false,
          displayName: signedInUser.displayName || 'Rider',
          photoUrl: signedInUser.photoURL,
          source: 'gps',
        });
      },
      { minIntervalMs: 180, minDeltaDeg: 4 }
    );
  }, []);

  // Background heartbeat & visibility flush for signed-in Google customer live presence
  useEffect(() => {
    if (!user || !userLocation) return;

    const flushCustomerPresence = () => {
      const latestFix = latestPhoneFixRef.current;
      const lat = latestFix?.lat ?? userLocation.lat;
      const lng = latestFix?.lng ?? userLocation.lng;
      if (!isValidGeoCoord({ lat, lng })) return;
      const headingVal =
        typeof latestFix?.heading === 'number' && Number.isFinite(latestFix.heading)
          ? latestFix.heading
          : customerRotationDegRef.current ?? 0;

      void publishLivePresenceToBackend({
        user,
        role: 'customer',
        lat,
        lng,
        heading: headingVal,
        rotationDeg: customerRotationDegRef.current ?? headingVal,
        speedKmh: 0,
        accuracyMeters: latestFix?.accuracyMeters ?? null,
        isMoving: false,
        displayName: user.displayName || 'Rider',
        photoUrl: user.photoURL,
        source: 'gps',
      });
    };

    const heartbeat = window.setInterval(flushCustomerPresence, 15000);
    const onVisibility = () => flushCustomerPresence();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onVisibility);

    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onVisibility);
    };
  }, [user, userLocation]);

  // Subscribe to the real-time backend location stream so:
  // 1) Proximity allocation always uses each online driver's latest Google-authenticated coordinates.
  // 2) If the customer is signed in on a laptop while their phone streams under the same Google account,
  //    their laptop automatically mirrors their phone's live location, orientation, and rotation.
  useEffect(() => {
    const applyOwnRemoteCustomerFeed = (record: LiveDriverStreamRecord) => {
      const myUid = userRef.current?.uid;
      if (!myUid || record.uid !== myUid || record.role !== 'customer') return;
      if (record.updatedAt <= localCustomerGpsTimestampRef.current + 1500) return;

      const coords = { lat: record.lat, lng: record.lng };
      setUserLocation(coords);
      setCustomerHeading(record.heading);
      customerRotationDegRef.current = record.rotationDeg;
      setCustomerRotationDeg(record.rotationDeg);
      setCustomerIsMoving(record.isMoving);
      setCustomerSpeedKmh(record.speedKmh);
      if (record.accuracyMeters !== null) {
        setGpsAccuracyMeters(record.accuracyMeters);
      }
      setGpsStatus('active');
    };

    return subscribeToLiveDriverStream({
      onSnapshot: (vehicles) => {
        const next: Record<string, LiveDriverStreamRecord> = {};
        for (const v of vehicles) {
          if (Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
            next[v.uid] = v;
            applyOwnRemoteCustomerFeed(v);
          }
        }
        setLiveBackendLocations(next);
      },
      onLocationUpdate: (vehicle) => {
        if (!Number.isFinite(vehicle.lat) || !Number.isFinite(vehicle.lng)) return;
        applyOwnRemoteCustomerFeed(vehicle);
        setLiveBackendLocations((prev) => {
          const prevRec = prev[vehicle.uid];
          // Only trigger React state refresh for proximity calculation when driver moved >= ~25m
          if (
            prevRec &&
            Math.abs(prevRec.lat - vehicle.lat) < 0.00025 &&
            Math.abs(prevRec.lng - vehicle.lng) < 0.00025
          ) {
            return prev;
          }
          return { ...prev, [vehicle.uid]: vehicle };
        });
      },
      onDriverOffline: (uid) => {
        setLiveBackendLocations((prev) => {
          if (!(uid in prev)) return prev;
          const next = { ...prev };
          delete next[uid];
          return next;
        });
      },
    });
  }, []);

  // Also subscribe directly to persisted Firestore `/live_locations` (driver roles)
  // so database-backed live tracking stays populated across server restarts & refreshes
  useEffect(() => {
    if (!user) return;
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
  }, [user]);

  // Real-time merged online driver fleet: overlays freshest SSE/DB coordinates, orientation & rotation onto Firestore drivers_public
  const liveOnlineDrivers = useMemo(() => {
    const now = Date.now();
    return onlineDrivers.map((d) => {
      const live = liveBackendLocations[d.uid];
      if (!live || live.role !== 'driver' || now - live.updatedAt > 90_000) return d;
      const liveHeading = Number.isFinite(live.heading) ? live.heading : d.heading;
      const liveRotation = Number.isFinite(live.rotationDeg)
        ? live.rotationDeg
        : typeof d.rotationDeg === 'number' && Number.isFinite(d.rotationDeg)
          ? d.rotationDeg
          : liveHeading;
      return {
        ...d,
        lat: Number.isFinite(live.lat) ? live.lat : d.lat,
        lng: Number.isFinite(live.lng) ? live.lng : d.lng,
        heading: liveHeading,
        rotationDeg: liveRotation,
        speedKmh: Number.isFinite(live.speedKmh) ? live.speedKmh : d.speedKmh,
        isMoving: Boolean(live.isMoving),
      };
    });
  }, [onlineDrivers, liveBackendLocations]);

  // Strictly Admin-approved, online, active-subscription, non-busy drivers
  // enriched with their freshest live GPS + orientation/rotation stream
  const freeStationaryDrivers = useMemo(() => {
    const now = Date.now();
    return liveOnlineDrivers.filter((d) => isApprovedAvailableDriver(d, now));
  }, [liveOnlineDrivers]);

  const [proximityAllocation, setProximityAllocation] = useState<ProximityAllocationResult | null>(
    null
  );
  const [proximityLoading, setProximityLoading] = useState(false);

  const proximityTarget = useMemo<LatLngLiteral | null>(() => {
    if (pickup) {
      return { lat: pickup.lat, lng: pickup.lng };
    }
    return userLocation;
  }, [pickup, userLocation]);

  const proximityRequestedVehicleType = useMemo<RequestedVehicleType>(() => {
    const meta = getRideCategoryMeta(rideCategory);
    if (!appConfig.motorcyclesEnabled && meta.vehicleType === 'motorcycle') return 'car';
    if (!trucksEnabled && meta.vehicleType === 'truck') return 'car';
    return meta.vehicleType;
  }, [rideCategory, appConfig.motorcyclesEnabled, trucksEnabled]);

  // Rounded fleet signature prevents spamming the Routes Matrix API on sub-30m GPS jitter
  const proximityFleetSignature = useMemo(() => {
    if (!proximityTarget) return '';
    const tKey = `${proximityTarget.lat.toFixed(4)},${proximityTarget.lng.toFixed(4)}|${proximityRequestedVehicleType}`;
    const dKey = freeStationaryDrivers
      .map((d) => `${d.uid}:${d.lat.toFixed(3)},${d.lng.toFixed(3)}:${d.vehicleType || 'car'}`)
      .sort()
      .join(';');
    return `${tKey}|${dKey}`;
  }, [proximityTarget, proximityRequestedVehicleType, freeStationaryDrivers]);

  const proximityInputsRef = useRef({
    target: proximityTarget,
    drivers: freeStationaryDrivers,
    reqType: proximityRequestedVehicleType,
  });
  proximityInputsRef.current = {
    target: proximityTarget,
    drivers: freeStationaryDrivers,
    reqType: proximityRequestedVehicleType,
  };

  // Async Proximity Allocation: computes distance matrix to all active online vehicles and returns nearest by travel time
  useEffect(() => {
    const { target, drivers, reqType } = proximityInputsRef.current;
    if (!proximityFleetSignature || !target || drivers.length === 0) {
      setProximityAllocation(null);
      setProximityLoading(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setProximityLoading(true);

    const debounceTimer = window.setTimeout(() => {
      const latest = proximityInputsRef.current;
      if (!latest.target || latest.drivers.length === 0) {
        if (active) setProximityLoading(false);
        return;
      }
      allocateNearestDriverByTravelTime(latest.target, latest.drivers, {
        requestedVehicleType: latest.reqType,
        selfUid: user?.uid,
        maxDrivers: 10,
        signal: controller.signal,
      })
        .then((result) => {
          if (!active) return;
          setProximityAllocation(result);
        })
        .catch((err) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
        })
        .finally(() => {
          if (active) setProximityLoading(false);
        });
    }, 280);

    return () => {
      active = false;
      window.clearTimeout(debounceTimer);
      controller.abort();
    };
  }, [proximityFleetSignature, user?.uid]);

  const handleApplyPromoCode = async () => {
    const cleanCode = sanitizePromoCode(promoInput);
    if (!cleanCode) {
      setAppliedPromo(null);
      setPromoFeedback(null);
      return;
    }
    if (!user) {
      onRequireAuth();
      return;
    }
    setPromoChecking(true);
    setPromoFeedback(null);
    try {
      let snap = await getDoc(doc(db, 'promo_codes_public', cleanCode));
      if (!snap.exists() && !cleanCode.endsWith('BX')) {
        const bxCode = formatPromoCodeWithBX(cleanCode);
        if (bxCode) {
          snap = await getDoc(doc(db, 'promo_codes_public', bxCode));
        }
      }
      if (!snap.exists()) {
        setAppliedPromo(null);
        setPromoFeedback({ type: 'err', text: `Promo code "${cleanCode}" was not found.` });
        return;
      }
      const data = snap.data() as PromoCodePublic;
      if (data.status !== 'active') {
        setAppliedPromo(null);
        setPromoFeedback({ type: 'err', text: `Promo code "${data.code}" is currently paused.` });
        return;
      }
      setPromoInput(data.code);
      setAppliedPromo(data);
      const effectivePct = isFirstTimePromoRider
        ? Math.max(10, data.discountPercent || 10)
        : data.discountPercent || 10;
      setPromoFeedback({
        type: 'ok',
        text: isFirstTimePromoRider
          ? `First-Time Promo Applied: ${data.code} (${effectivePct}% OFF your ride!)`
          : `Applied ${data.code} (${effectivePct}% discount)`,
      });
    } catch {
      setAppliedPromo(null);
      setPromoFeedback({ type: 'err', text: 'Could not verify promo code right now.' });
    } finally {
      setPromoChecking(false);
    }
  };

  const peakStatus = useMemo(() => isPeakHourActive(pricing, nowMs), [pricing, nowMs]);

  const effectivePromoDiscountPct = useMemo(() => {
    if (!appConfig.promoCodesEnabled || appliedPromo?.status !== 'active') return 0;
    const basePct = appliedPromo.discountPercent || appConfig.defaultPromoDiscountPercent || 10;
    return isFirstTimePromoRider ? Math.max(10, basePct) : basePct;
  }, [appConfig.promoCodesEnabled, appConfig.defaultPromoDiscountPercent, appliedPromo, isFirstTimePromoRider]);

  // Compute live fare quotes for every Car & Motorbike category (cheapest -> most expensive)
  const categoryQuotes = useMemo(() => {
    const pName = pickup?.name ?? 'Nakonde Market';
    const dName = dropoff?.name ?? 'Nakonde Town Center';
    const dZone = dropoff?.zone ?? 'town';
    const distKm =
      pickup && dropoff
        ? routeMetrics?.distanceKm ??
          Math.max(0.4, Number(haversineKm(pickup, dropoff).toFixed(2)))
        : 1.8;

    const map = {} as Record<
      RideCategory,
      {
        priceZmw: number;
        originalPriceZmw: number;
        discountZmw: number;
        baseBeforePeakZmw: number;
        peakSurchargeZmw: number;
        peakHourApplied: boolean;
        fareLabel: string;
      }
    >;

    for (const cat of RIDE_CATEGORIES) {
      const calc = calculateNakondeFare(
        pName,
        dName,
        dZone,
        distKm,
        pricing,
        cat.vehicleType,
        cat.id,
        nowMs
      );
      const promoAdj = applyPromoDiscount(calc.priceZmw, effectivePromoDiscountPct);
      map[cat.id] = {
        priceZmw: promoAdj.finalPriceZmw,
        originalPriceZmw: calc.priceZmw,
        discountZmw: promoAdj.discountZmw,
        baseBeforePeakZmw: calc.baseBeforePeakZmw,
        peakSurchargeZmw: calc.peakSurchargeZmw,
        peakHourApplied: calc.peakHourApplied,
        fareLabel: calc.fareLabel,
      };
    }
    return map;
  }, [pickup, dropoff, routeMetrics, pricing, nowMs, effectivePromoDiscountPct]);

  // Compute fare preview for selected category
  const estimatedMetrics = useMemo(() => {
    if (!pickup || !dropoff) return null;
    const distKm =
      routeMetrics?.distanceKm ??
      Math.max(0.4, Number(haversineKm(pickup, dropoff).toFixed(2)));
    const durationMins =
      routeMetrics?.durationMins ?? Math.max(3, Math.round(distKm * 3.5));

    const activeCatMeta = getRideCategoryMeta(rideCategory);
    const quote = categoryQuotes[rideCategory];

    return {
      distanceKm: distKm,
      durationMins,
      category: rideCategory,
      categoryName: activeCatMeta.name,
      categoryImage: activeCatMeta.image,
      vehicleType: activeCatMeta.vehicleType,
      originalPriceZmw: quote.originalPriceZmw,
      baseBeforePeakZmw: quote.baseBeforePeakZmw,
      peakSurchargeZmw: quote.peakSurchargeZmw,
      peakHourApplied: quote.peakHourApplied,
      priceZmw: quote.priceZmw,
      discountZmw: quote.discountZmw,
      fareLabel: quote.fareLabel,
    };
  }, [pickup, dropoff, routeMetrics, rideCategory, categoryQuotes]);

  const handleMapClick = useCallback(
    (coords: LatLngLiteral, pickedPlace?: MapPickedPlace) => {
      // Check all recently added Admin/custom map places first so tapped pins always reflect real updated map places
      let nearestCustomPlace: { name: string; zone: typeof cartography.places[number]['zone']; distanceKm: number } | null = null;
      for (const cp of cartography.places) {
        const dKm = haversineKm(coords, { lat: cp.lat, lng: cp.lng });
        if (!nearestCustomPlace || dKm < nearestCustomPlace.distanceKm) {
          nearestCustomPlace = {
            name: cp.name,
            zone: cp.zone,
            distanceKm: dKm,
          };
        }
      }
      const nearestBuiltin = findNearestNakondePlace(coords);
      const nearest =
        nearestCustomPlace && nearestCustomPlace.distanceKm <= nearestBuiltin.distanceKm
          ? {
              place: { name: nearestCustomPlace.name, zone: nearestCustomPlace.zone },
              distanceKm: nearestCustomPlace.distanceKm,
            }
          : nearestBuiltin;

      const isOutsideNakonde = !pickedPlace && nearest.distanceKm > 5;
      const loc: SelectedLocation = pickedPlace
        ? {
            name: pickedPlace.name,
            lat: pickedPlace.lat,
            lng: pickedPlace.lng,
            zone: nearest.place.zone,
            category: pickedPlace.address || pickedPlace.category || 'Live Map Place',
          }
        : {
            name:
              nearest.distanceKm < 0.16
                ? nearest.place.name
                : nearest.distanceKm <= 5
                  ? `Near ${nearest.place.name}`
                  : `Map Point (${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)})`,
            lat: coords.lat,
            lng: coords.lng,
            zone: nearest.place.zone,
          };

      const targetSlot = mapClickTarget;
      if (targetSlot === 'pickup') {
        setShowPermissionPrompt(false);
        livePickupSyncedRef.current = false;
        setLivePickupSynced(false);
        setPickup(loc);
        setMapClickTarget('dropoff');
      } else {
        setDropoff(loc);
      }

      if (isOutsideNakonde) {
        void reverseGeocodeCoords(coords.lat, coords.lng).then((geo) => {
          if (!geo?.shortName) return;
          const resolvedLoc: SelectedLocation = { ...loc, name: geo.shortName };
          if (targetSlot === 'pickup') {
            setPickup((prev) =>
              prev && prev.lat === coords.lat && prev.lng === coords.lng ? resolvedLoc : prev
            );
          } else {
            setDropoff((prev) =>
              prev && prev.lat === coords.lat && prev.lng === coords.lng ? resolvedLoc : prev
            );
          }
        });
      }
    },
    [mapClickTarget, cartography.places]
  );

  // Connection Drop & State Recovery: hydrate exact previous mid-ride state immediately on mount/restart
  // and replay any offline state transitions as soon as connectivity returns.
  useEffect(() => {
    if (!user?.uid) return;
    const recovered = loadRideRecoverySnapshot('customer', user.uid);
    if (
      recovered?.ride &&
      isRideStatusActive(recovered.ride.status) &&
      !isRidePermanentlyCancelled(recovered.ride.id)
    ) {
      prevActiveRideIdRef.current = recovered.ride.id;
      setActiveRide((curr) => curr ?? recovered.ride);
    }

    const handleOnline = () => {
      void flushOfflineRideTransitions();
    };
    window.addEventListener('online', handleOnline);
    void flushOfflineRideTransitions();
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [user?.uid]);

  // Live Customer Active Ride Subscription (strictly ignores permanently cancelled tombstones so cancelled rides never loop back)
  useEffect(() => {
    if (!user?.uid) {
      setActiveRide(null);
      prevActiveRideIdRef.current = null;
      return;
    }

    const getDocMillis = (ts: unknown): number => {
      if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
      if (ts && typeof (ts as { toMillis?: () => number }).toMillis === 'function') {
        return (ts as { toMillis: () => number }).toMillis();
      }
      return 0;
    };

    const q = query(
      collection(db, 'rides'),
      where('customerId', '==', user.uid),
      limit(25)
    );

    const unsub = onSnapshot(
      q,
      (snap) => {
        const allRides = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<RideRecord, 'id'>),
          }))
          .sort(
            (a, b) =>
              Math.max(getDocMillis(b.updatedAt), getDocMillis(b.createdAt)) -
              Math.max(getDocMillis(a.updatedAt), getDocMillis(a.createdAt))
          );

        const live = allRides.find(
          (r) => isRideStatusActive(r.status) && !isRidePermanentlyCancelled(r.id)
        );

        if (live) {
          prevActiveRideIdRef.current = live.id;
          recordActiveRideSession(live.id, 'customer');
          saveRideRecoverySnapshot('customer', user.uid, live);
          setActiveRide(live);
          return;
        }

        // No active ride remains: check if our previously tracked ride completed or was cancelled
        const prevId = prevActiveRideIdRef.current;
        if (prevId) {
          const prevDoc = allRides.find((r) => r.id === prevId);
          prevActiveRideIdRef.current = null;
          clearActiveRideBrowserStorage();
          clearRideRecoverySnapshot('customer', user.uid);

          if (prevDoc?.status === 'completed') {
            stopPassengerArrivalRingtone();
            closePassengerProximityNotification(prevDoc.id);
            setPassengerTrackingActive(false);
            setDriverNearbyBannerActive(false);
            setVoiceNavActive(false);
            if (!announcedCompletedIdsRef.current.has(prevDoc.id)) {
              announcedCompletedIdsRef.current.add(prevDoc.id);
              setArrivalCongratulation(
                prevDoc.endedLocationName || prevDoc.dropoffName || 'your destination'
              );
              speakNavigationEnd(
                prevDoc.endedLocationName || prevDoc.dropoffName || 'your destination',
                true,
                true
              );
            }
            // Always show the Final Trip Receipt Summary on completion
            setCompletedRideToRate(prevDoc);
            setRatingValue(5);
            setRatingComment('');
          } else if (prevDoc?.status === 'cancelled') {
            markRidePermanentlyCancelled(prevDoc.id);
            stopVoiceNavigation();
            stopPassengerArrivalRingtone();
            closePassengerProximityNotification(prevDoc.id);
            setPassengerTrackingActive(false);
            setDriverNearbyBannerActive(false);
            setVoiceNavActive(false);
            setBoundaryNotice('Ride cancelled. Active navigation cleared — returning home.');
            setActiveRide(null);
            onReturnHome?.();
            return;
          }
        }

        setActiveRide(null);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'rides')
    );

    return unsub;
  }, [user?.uid, onReturnHome]);

  // Live assigned driver coordinates merged from SSE/DB fleet stream
  const assignedDriverLive = useMemo(() => {
    if (!activeRide?.driverId) return null;
    const fleetMatch = liveOnlineDrivers.find((d) => d.uid === activeRide.driverId);
    const streamMatch = liveBackendLocations[activeRide.driverId];
    const resolvedCoord =
      normalizeGeoCoord(streamMatch ? { lat: streamMatch.lat, lng: streamMatch.lng } : null) ??
      normalizeGeoCoord(fleetMatch ? { lat: fleetMatch.lat, lng: fleetMatch.lng } : null) ??
      normalizeGeoCoord({ lat: activeRide.pickupLat, lng: activeRide.pickupLng });
    if (!resolvedCoord) return null;
    return {
      uid: activeRide.driverId,
      name: activeRide.driverName || fleetMatch?.displayName || 'Driver',
      carModel: activeRide.driverCar || fleetMatch?.carModel || 'Vehicle',
      carPlate: activeRide.driverPlate || fleetMatch?.carPlate || '',
      vehicleType: activeRide.driverVehicleType || fleetMatch?.vehicleType || 'car',
      rideCategory: activeRide.rideCategory || fleetMatch?.rideCategory,
      isOnline: true,
      lat: resolvedCoord.lat,
      lng: resolvedCoord.lng,
      heading: streamMatch?.heading ?? fleetMatch?.heading ?? 0,
      rotationDeg: streamMatch?.rotationDeg ?? fleetMatch?.rotationDeg ?? streamMatch?.heading ?? 0,
      isMoving: Boolean(streamMatch?.isMoving ?? fleetMatch?.isMoving),
      speedKmh: streamMatch?.speedKmh ?? fleetMatch?.speedKmh ?? 0,
    };
  }, [activeRide, liveOnlineDrivers, liveBackendLocations]);

  // Real-time pickup ETA & distance calculated live from driver & passenger coordinates
  // Enforces 0 mins ETA when the driver enters the designated 250m pickup zone.
  const approachingMetrics = useMemo(() => {
    if (!activeRide || !isPickupPhaseStatus(activeRide.status)) {
      return null;
    }
    const pickupCoord = normalizeGeoCoord({
      lat: activeRide.pickupLat,
      lng: activeRide.pickupLng,
    });
    const computed = computeSafeDriveMetrics(
      assignedDriverLive,
      pickupCoord,
      routeMetrics,
      activeRide.driverVehicleType || 'car',
      { allowZeroPickupEta: true, pickupZoneMeters: PICKUP_ZONE_RADIUS_METERS }
    );
    const hasLiveDriverCoords = Boolean(
      assignedDriverLive &&
        Number.isFinite(assignedDriverLive.lat) &&
        Number.isFinite(assignedDriverLive.lng) &&
        pickupCoord
    );
    const liveDistanceMeters =
      hasLiveDriverCoords && pickupCoord && assignedDriverLive
        ? Math.round(haversineKm(assignedDriverLive, pickupCoord) * 1000)
        : null;

    const syncedDist =
      typeof activeRide.pickupDistanceKm === 'number' &&
      Number.isFinite(activeRide.pickupDistanceKm) &&
      activeRide.pickupDistanceKm > 0
        ? Number(safeFormatNumber(activeRide.pickupDistanceKm, 1, '0.1'))
        : computed.distanceKm;
    const liveDistKm = hasLiveDriverCoords ? computed.distanceKm : syncedDist;
    const resolvedDistanceMeters = liveDistanceMeters ?? Math.round(liveDistKm * 1000);

    const inPickupZone =
      activeRide.status === 'arriving' ||
      (typeof activeRide.pickupEtaMins === 'number' &&
        activeRide.pickupEtaMins === 0 &&
        activeRide.driverId !== '') ||
      (liveDistanceMeters !== null && liveDistanceMeters <= PICKUP_ZONE_RADIUS_METERS);

    // Prefer live coordinate/route ETA whenever driver GPS is streaming; 0 mins inside pickup zone
    const syncedEta =
      typeof activeRide.pickupEtaMins === 'number' &&
      Number.isFinite(activeRide.pickupEtaMins) &&
      activeRide.pickupEtaMins >= 0
        ? Math.round(activeRide.pickupEtaMins)
        : computed.etaMins;
    const liveEta = inPickupZone ? 0 : hasLiveDriverCoords ? computed.etaMins : Math.max(1, syncedEta);

    return {
      etaMins: liveEta,
      distKm: liveDistKm,
      distanceMeters: resolvedDistanceMeters,
      inPickupZone,
    };
  }, [activeRide, assignedDriverLive, routeMetrics]);

  // Passenger State Machine:
  // 1) Driver Acceptance: Immediately transition 'Requesting' -> 'Driver Accepted' with live ETA -> 'Waiting for Arrival'
  // 2) Trip Start: Announces destination navigation hand-off when driver confirms pickup
  useEffect(() => {
    if (!activeRide?.id) {
      setDriverAcceptedFlashRideId(null);
      setDriverNearbyBannerActive(false);
      setPassengerTrackingActive(false);
      return;
    }

    const waitingForArrival = isPickupPhaseStatus(activeRide.status);
    setPassengerTrackingActive(waitingForArrival);

    if (!waitingForArrival) {
      setDriverNearbyBannerActive(false);
      closePassengerProximityNotification(activeRide.id);
      stopPassengerArrivalRingtone();
    }

    if (
      waitingForArrival &&
      activeRide.driverId &&
      !hasCustomerAnnouncedAcceptance(activeRide.id)
    ) {
      markCustomerAnnouncedAcceptance(activeRide.id);
      setDriverAcceptedFlashRideId(activeRide.id);
      const etaMins = approachingMetrics?.etaMins ?? 2;
      const vehLabel = formatVehicleTypeLabel(activeRide.driverVehicleType || 'car');
      speakApproachingDriver(vehLabel, activeRide.driverName || 'Your driver', Math.max(1, etaMins), true);
      setActiveRideNavSignal((n) => n + 1);
      window.setTimeout(() => {
        customerMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 250);
    }

    if (
      activeRide.status === 'in_progress' &&
      !announcedTripStartIdsRef.current.has(activeRide.id)
    ) {
      announcedTripStartIdsRef.current.add(activeRide.id);
      setDriverAcceptedFlashRideId(null);
      const vehLabel = formatVehicleTypeLabel(activeRide.driverVehicleType || 'car');
      speakPickupStarted(vehLabel, activeRide.dropoffName || 'your destination', routeMetrics?.steps?.[0], true);
      setActiveRideNavSignal((n) => n + 1);
    }
  }, [
    activeRide?.id,
    activeRide?.status,
    activeRide?.driverId,
    activeRide?.driverName,
    activeRide?.driverVehicleType,
    activeRide?.dropoffName,
    approachingMetrics?.etaMins,
    routeMetrics?.steps,
  ]);

  // Smoothly transition the 'Driver Accepted' announcement phase into 'Waiting for Arrival' after 4.5s
  useEffect(() => {
    if (!driverAcceptedFlashRideId) return;
    const timer = window.setTimeout(() => {
      setDriverAcceptedFlashRideId((curr) => (curr === driverAcceptedFlashRideId ? null : curr));
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [driverAcceptedFlashRideId]);

  // Proximity Alert: when assigned driver enters designated pickup zone (0 mins ETA / <= 250m or status === 'arriving'),
  // trigger high-priority push notification + audible ring/voiceover (works even in background)
  useEffect(() => {
    if (
      !activeRide?.id ||
      !activeRide.driverId ||
      !isPickupPhaseStatus(activeRide.status)
    ) {
      return;
    }
    if (!approachingMetrics?.inPickupZone) return;

    setDriverNearbyBannerActive(true);
    triggerPassengerDriverNearbyAlert({
      rideId: activeRide.id,
      driverName: activeRide.driverName,
      driverCar: activeRide.driverCar,
      driverPlate: activeRide.driverPlate,
      pickupName: activeRide.pickupName,
      distanceMeters: approachingMetrics.distanceMeters,
      driverPhoto: activeRide.driverPhoto,
    });
  }, [
    activeRide?.id,
    activeRide?.status,
    activeRide?.driverId,
    activeRide?.driverName,
    activeRide?.driverCar,
    activeRide?.driverPlate,
    activeRide?.pickupName,
    activeRide?.driverPhoto,
    approachingMetrics?.inPickupZone,
    approachingMetrics?.distanceMeters,
  ]);

  // Stream live customer GPS coordinates to the active ride doc while waiting for pickup
  useEffect(() => {
    if (!user?.uid || !activeRide?.id || !userLocation || !livePickupSynced) return;
    if (
      !isPreAcceptanceStatus(activeRide.status) &&
      !isPickupPhaseStatus(activeRide.status)
    ) {
      return;
    }
    const now = Date.now();
    if (now - lastRidePickupSyncMsRef.current < 4500) return;
    const movedMeters =
      haversineKm(
        { lat: activeRide.pickupLat, lng: activeRide.pickupLng },
        userLocation
      ) * 1000;
    if (movedMeters < 10) return;

    lastRidePickupSyncMsRef.current = now;
    updateDoc(doc(db, 'rides', activeRide.id), {
      pickupLat: userLocation.lat,
      pickupLng: userLocation.lng,
      updatedAt: serverTimestamp(),
    }).catch(() => {});
  }, [user?.uid, activeRide?.id, activeRide?.status, activeRide?.pickupLat, activeRide?.pickupLng, userLocation, livePickupSynced]);

  // Driver Acceptance Timeout (30s): atomically revoke unaccepted offer & silently re-dispatch
  // to the next nearest available driver WITHOUT alerting the passenger.
  useEffect(() => {
    if (!user?.uid || !activeRide || activeRide.status !== 'offered') return;
    if (activeRide.dispatchLocked || activeRide.driverId) return;
    if (!activeRide.offerExpiresAt || nowMs < activeRide.offerExpiresAt) return;
    const failoverKey = `${activeRide.id}:${activeRide.offerExpiresAt}`;
    if (failoverInFlightRef.current === failoverKey) return;
    failoverInFlightRef.current = failoverKey;

    void reDispatchTimedOutOfferAtomically({
      rideId: activeRide.id,
      customerId: user.uid,
      freeDrivers: freeStationaryDrivers,
    })
      .catch(() => {})
      .finally(() => {
        if (failoverInFlightRef.current === failoverKey) {
          failoverInFlightRef.current = null;
        }
      });
  }, [user?.uid, activeRide, nowMs, freeStationaryDrivers]);

  // Auto-dispatch to the nearest available driver immediately when a ride is in 'searching'/'pending'
  useEffect(() => {
    if (
      !user?.uid ||
      !activeRide ||
      activeRide.dispatchLocked ||
      activeRide.driverId ||
      (activeRide.status !== 'searching' && activeRide.status !== 'pending')
    ) {
      return;
    }
    if (freeStationaryDrivers.length === 0) return;

    const alreadyOffered = new Set(
      Array.isArray(activeRide.offeredDriverIds) ? activeRide.offeredDriverIds : []
    );
    const reqType = activeRide.requestedVehicleType || 'car';
    const pickupCoord = { lat: activeRide.pickupLat, lng: activeRide.pickupLng };

    const matchingCandidates = freeStationaryDrivers
      .filter((d) => {
        if (d.uid === user.uid || alreadyOffered.has(d.uid)) return false;
        if (reqType !== 'any' && (d.vehicleType || 'car') !== reqType) return false;
        return true;
      })
      .sort((a, b) => haversineKm(pickupCoord, a) - haversineKm(pickupCoord, b));

    const nearestDriver = matchingCandidates[0];
    if (!nearestDriver) return;

    const dispatchKey = `${activeRide.id}:${nearestDriver.uid}`;
    if (searchingDispatchInFlightRef.current === dispatchKey) return;
    searchingDispatchInFlightRef.current = dispatchKey;

    updateDoc(doc(db, 'rides', activeRide.id), {
      status: 'offered',
      currentOfferDriverId: nearestDriver.uid,
      offerExpiresAt: Date.now() + DRIVER_ACCEPTANCE_TIMEOUT_MS,
      offeredDriverIds: [...Array.from(alreadyOffered), nearestDriver.uid].slice(-20),
      notificationSent: false,
      updatedAt: serverTimestamp(),
    })
      .catch(() => {})
      .finally(() => {
        if (searchingDispatchInFlightRef.current === dispatchKey) {
          searchingDispatchInFlightRef.current = null;
        }
      });
  }, [user?.uid, activeRide, freeStationaryDrivers]);

  // Fresh Passenger Ride Request Command (clears any stale bookings first so cancelled rides never loop back)
  const handleRequestRide = async () => {
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!pickup || !dropoff || !estimatedMetrics || bookingBusy) return;

    unlockVoiceNavigationAudio();
    // Unlock OS push notifications & background audio directly from the Request Ride tap
    void enablePassengerBackgroundAlerts();
    setBookingBusy(true);
    setBookingError(null);
    setArrivalCongratulation(null);

    try {
      // 1. Permanently terminate any lingering stale bookings & wipe cached storage before creating a new ride
      await terminateCustomerStaleBookings(user.uid);
      clearActiveRideBrowserStorage();

      // 2. Select nearest available approved driver for the requested vehicle category
      const reqVehicle: VehicleType = estimatedMetrics.vehicleType;
      const eligible = freeStationaryDrivers
        .filter((d) => d.uid !== user.uid && (d.vehicleType || 'car') === reqVehicle)
        .sort((a, b) => haversineKm(pickup, a) - haversineKm(pickup, b));

      const allocated = proximityAllocation?.nearestDriver?.driver;
      const firstDriver =
        allocated &&
        allocated.uid !== user.uid &&
        eligible.some((d) => d.uid === allocated.uid)
          ? allocated
          : eligible[0] ?? null;

      // 3. Create brand-new Firestore ride document strictly compliant with firestore.rules isValidRide()
      const newRideRef = doc(collection(db, 'rides'));
      const promoActive = Boolean(
        appConfig.promoCodesEnabled && appliedPromo && appliedPromo.status === 'active'
      );
      const promoCommission = promoActive
        ? Math.min(500, Math.max(0, Number(appliedPromo?.commissionPerRideZmw ?? 0)))
        : 0;

      const payload = {
        customerId: user.uid,
        customerName: (user.displayName || 'Nakonde Rider').trim().slice(0, 100) || 'Nakonde Rider',
        customerPhone: (customerPhone || user.phoneNumber || '').trim().slice(0, 32),
        customerPhoto: (user.photoURL || '').slice(0, 500),
        requestedVehicleType: reqVehicle,
        rideCategory: estimatedMetrics.category,
        driverId: '',
        driverName: '',
        driverPhone: '',
        driverMomo: '',
        driverVehicleType: reqVehicle,
        driverCar: '',
        driverPlate: '',
        driverPhoto: '',
        pickupName: pickup.name.trim().slice(0, 160) || 'Pickup Location',
        pickupLat: pickup.lat,
        pickupLng: pickup.lng,
        dropoffName: dropoff.name.trim().slice(0, 160) || 'Destination',
        dropoffLat: dropoff.lat,
        dropoffLng: dropoff.lng,
        distanceKm: Math.min(500, Math.max(0, Number(safeFormatNumber(estimatedMetrics.distanceKm, 2, '0.4')))),
        durationMins: Math.min(720, Math.max(1, Math.round(estimatedMetrics.durationMins))),
        priceZmw: Math.min(10000, Math.max(0, Math.round(estimatedMetrics.priceZmw))),
        peakHourApplied: Boolean(estimatedMetrics.peakHourApplied),
        peakSurchargeZmw: Math.min(2000, Math.max(0, Math.round(estimatedMetrics.peakSurchargeZmw))),
        promoCode: promoActive && appliedPromo?.code ? appliedPromo.code.slice(0, 24) : '',
        promoOwnerUid: promoActive && appliedPromo?.ownerUid ? appliedPromo.ownerUid.slice(0, 128) : '',
        promoDiscountZmw: Math.min(2000, Math.max(0, Math.round(estimatedMetrics.discountZmw))),
        promoCommissionZmw: promoCommission,
        firstTimePromoApplied: Boolean(promoActive && isFirstTimePromoRider),
        status: firstDriver ? ('offered' as const) : ('searching' as const),
        dispatchLocked: false,
        assignedAt: 0,
        pickedUpAt: 0,
        currentOfferDriverId: firstDriver ? firstDriver.uid : '',
        offerExpiresAt: firstDriver ? Date.now() + DRIVER_ACCEPTANCE_TIMEOUT_MS : 0,
        offeredDriverIds: firstDriver ? [firstDriver.uid] : [],
        notificationSent: false,
        notifiedDriverIds: [],
        pickupEtaMins: 0,
        pickupDistanceKm: 0,
        pickupRouteMode: 'pending_choice' as const,
        paymentMethod: 'pending' as const,
        paidMarkedByDriver: false,
        rating: 0,
        ratingComment: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await setDoc(newRideRef, payload);
      recordActiveRideSession(newRideRef.id, 'customer');
      setBoundaryNotice(
        firstDriver
          ? `Ride request sent to ${firstDriver.displayName} (${firstDriver.carPlate})!`
          : 'Booking created — searching for the nearest online driver...'
      );
    } catch (err) {
      setBookingError(
        err instanceof Error
          ? `Could not place ride request: ${err.message}`
          : 'Could not place ride request. Please try again.'
      );
      handleFirestoreError(err, OperationType.CREATE, 'rides');
    } finally {
      setBookingBusy(false);
    }
  };

  // Passenger Permanent Cancellation at ANY Point Prior to Completion:
  // Immediately terminates the active ride state, clears all HUDs/snapshots without re-dispatch, and redirects home.
  const handleCancelActiveRide = useCallback(async () => {
    if (!activeRide || cancelBusy) return;
    setCancelBusy(true);
    setBookingBusy(false);
    setBookingError(null);
    stopVoiceNavigation();
    stopPassengerArrivalRingtone();
    closePassengerProximityNotification(activeRide.id);
    setPassengerTrackingActive(false);
    setDriverNearbyBannerActive(false);
    setDriverAcceptedFlashRideId(null);
    setVoiceNavActive(false);

    const rideToCancel = activeRide;
    // Immediately clear UI state, recovery snapshot, & tombstone locally so HUD clears right away with zero re-dispatch
    markRidePermanentlyCancelled(rideToCancel.id);
    prevActiveRideIdRef.current = null;
    lastScrolledPendingRideIdRef.current = null;
    clearActiveRideBrowserStorage();
    if (user?.uid) {
      clearRideRecoverySnapshot('customer', user.uid);
    }
    setActiveRide(null);

    try {
      await terminateRidePermanently({
        ride: rideToCancel,
        actor: 'customer',
      });
      setBoundaryNotice('Ride permanently cancelled. Returning to Home.');
    } catch (err) {
      console.warn('Customer cancel sync warning:', err);
      setBoundaryNotice('Ride cancelled. Returning to Home.');
    } finally {
      setCancelBusy(false);
      onReturnHome?.();
    }
  }, [activeRide, cancelBusy, user?.uid, onReturnHome]);

  const handleSubmitRating = async () => {
    if (!completedRideToRate || ratingSubmitting) return;
    setRatingSubmitting(true);
    try {
      await updateDoc(doc(db, 'rides', completedRideToRate.id), {
        rating: Math.min(5, Math.max(1, Math.round(ratingValue))),
        ratingComment: ratingComment.trim().slice(0, 300),
        updatedAt: serverTimestamp(),
      });
      setCompletedRideToRate(null);
      setRatingComment('');
      setBoundaryNotice('Thank you for rating your B-Express driver!');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${completedRideToRate.id}`);
    } finally {
      setRatingSubmitting(false);
    }
  };

  // Dynamic Blue (Pickup) -> Green (Destination) Dual-View Route Synchronization for Customer Map
  // Drop-off route activates immediately upon pickup confirmation ('picked_up') and persists through 'in_progress' until driver-initiated completion
  const isRideWaitingForDriver = isPreAcceptanceStatus(activeRide?.status);
  const isRideDropoffPhase = isDropoffPhaseStatus(activeRide?.status);
  const isRidePickedUpAwaitingNav = activeRide?.status === 'picked_up';
  const isRideInProgress = activeRide?.status === 'in_progress';
  const isRidePickupPhase = isPickupPhaseStatus(activeRide?.status);

  // Auto-scroll to top on mobile whenever a new pending/searching/offered booking starts so Cancel Ride is immediately visible
  useEffect(() => {
    if (!activeRide?.id || !isRideWaitingForDriver) return;
    if (lastScrolledPendingRideIdRef.current === activeRide.id) return;
    lastScrolledPendingRideIdRef.current = activeRide.id;
    customerScrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeRide?.id, isRideWaitingForDriver]);

  const mapRouteOrigin = useMemo<LatLngLiteral | null>(() => {
    if (isRidePickupPhase && assignedDriverLive) {
      return { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng };
    }
    if (isRideDropoffPhase && activeRide) {
      if (assignedDriverLive) {
        return { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng };
      }
      return { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    }
    if (voiceNavActive && userLocation && isValidGeoCoord(userLocation)) {
      return userLocation;
    }
    return pickup ? { lat: pickup.lat, lng: pickup.lng } : null;
  }, [isRidePickupPhase, isRideDropoffPhase, assignedDriverLive, activeRide, voiceNavActive, userLocation, pickup]);

  const mapRouteDestination = useMemo<LatLngLiteral | null>(() => {
    if (isRidePickupPhase && activeRide) {
      return { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    }
    if (isRideDropoffPhase && activeRide) {
      return { lat: activeRide.dropoffLat, lng: activeRide.dropoffLng };
    }
    return dropoff ? { lat: dropoff.lat, lng: dropoff.lng } : null;
  }, [isRidePickupPhase, isRideDropoffPhase, activeRide, dropoff]);

  const popularDestinations = useMemo(() => {
    const builtinIds = new Set(NAKONDE_PLACES.map((p) => p.id));
    const recentlyAddedCustomPlaces = cartography.places
      .filter((p) => !builtinIds.has(p.id))
      .slice(0, 4);
    const popularBuiltins = cartography.places.filter((p) => POPULAR_NAKONDE_IDS.includes(p.id));
    const merged = [...recentlyAddedCustomPlaces, ...popularBuiltins];
    return merged.length > 0
      ? merged
      : NAKONDE_PLACES.filter((p) => POPULAR_NAKONDE_IDS.includes(p.id));
  }, [cartography.places]);

  // Weekly Favorite Free Stationary Drivers preview
  const favoriteOnlineDrivers = useMemo(
    () =>
      [...freeStationaryDrivers]
        .sort((a, b) => (b.ratingAvg || 5) - (a.ratingAvg || 5))
        .slice(0, 3),
    [freeStationaryDrivers]
  );

  const carCount = freeStationaryDrivers.filter((d) => (d.vehicleType || 'car') === 'car').length;
  const motoCount = freeStationaryDrivers.filter((d) => d.vehicleType === 'motorcycle').length;
  const truckCount = freeStationaryDrivers.filter((d) => d.vehicleType === 'truck').length;

  return (
    <div ref={customerScrollContainerRef} className="flex-1 overflow-y-auto bg-blue-50/20 relative">
      <div className={`max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5 ${activeRide ? 'pb-24 sm:pb-5' : ''}`}>
        {/* Top Axis: Route Preview & Fare Estimator */}
        <div className="bg-white border border-blue-200 rounded-3xl p-4 sm:p-6 shadow-sm space-y-4">
          {/* Permission-Based Continuous GPS Updates Prompt (Passive — hidden while Active Navigation is underway) */}
          {!activeRide &&
            showPermissionPrompt &&
            gpsStatus !== 'active' &&
            !pickup && (
              <GpsPermissionPrompt
                role="customer"
                permissionState={gpsPermissionState}
                gpsStatus={gpsStatus}
                failureReason={gpsFailureReason}
                onEnableContinuousGps={() => runGpsScan(true)}
                onManualOption={() => {
                  setShowPermissionPrompt(false);
                  setMapClickTarget('pickup');
                  window.setTimeout(() => pickupInputRef.current?.focus(), 30);
                }}
                onDismiss={() => setShowPermissionPrompt(false)}
              />
            )}

          {/* Inline GPS Off / Retry Notice (No WhatsApp Dialogs) */}
          {gpsFailureReason && gpsStatus === 'off' && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl px-3.5 py-2.5 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{gpsFailureReason}</span>
              <button
                type="button"
                onClick={() => runGpsScan(true)}
                className="min-h-[34px] px-3 rounded-lg bg-blue-700 hover:bg-blue-800 text-white font-extrabold text-[11px] flex items-center gap-1.5 shrink-0"
              >
                <Crosshair className="w-3.5 h-3.5" />
                <span>Synchronize GPS</span>
              </button>
            </div>
          )}

          {gpsStatus === 'outside_nakonde' && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl px-3.5 py-2.5 text-xs text-blue-900 flex items-center justify-between gap-2">
              <span>GPS is outside Nakonde. Pickup pinned to Nakonde Market (tap map or search to change).</span>
              <button
                type="button"
                onClick={() => setMapClickTarget('pickup')}
                className="font-bold text-blue-700 underline shrink-0"
              >
                Adjust
              </button>
            </div>
          )}

          {/* Live Active Ride Session Panel (Searching / Blue Pickup / Green Destination) OR Fresh Booking Form */}
          {activeRide ? (
            <div
              className={`rounded-2xl border-2 overflow-hidden shadow-sm transition-colors ${
                isRideDropoffPhase
                  ? 'border-emerald-500 bg-emerald-50/40'
                  : driverNearbyBannerActive && isRidePickupPhase
                    ? 'border-amber-500 bg-amber-50/40'
                    : 'border-blue-600 bg-blue-50/40'
              }`}
            >
              <div
                className={`px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-white ${
                  isRideDropoffPhase
                    ? 'bg-emerald-700'
                    : driverNearbyBannerActive && isRidePickupPhase
                      ? 'bg-amber-600'
                      : 'bg-blue-700'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold uppercase tracking-wider text-white/90">
                    {isRideWaitingForDriver
                      ? 'Requesting · Connecting to Nearest Driver'
                      : isRidePickupPhase
                        ? driverNearbyBannerActive
                          ? 'Driver Nearby · Entered Pickup Zone'
                          : driverAcceptedFlashRideId === activeRide.id
                            ? 'Driver Accepted · Calculating Real-Time ETA'
                            : 'Waiting for Arrival · Live Blue Pickup Route'
                        : isRidePickedUpAwaitingNav
                          ? 'Pickup Confirmed · Drop-off Route Loaded'
                          : 'Active Drop-off Navigation · Green Road Route'}
                  </div>
                  <h2 className="text-base font-extrabold truncate">
                    {isRideWaitingForDriver
                      ? 'Requesting nearest available driver...'
                      : isRidePickupPhase
                        ? driverNearbyBannerActive || approachingMetrics?.etaMins === 0
                          ? `${activeRide.driverName || 'Your driver'} is nearby (0 mins ETA)!`
                          : driverAcceptedFlashRideId === activeRide.id
                            ? `Driver Accepted! ${activeRide.driverName || 'Your driver'} arriving in ${
                                approachingMetrics?.etaMins ?? 2
                              } ${(approachingMetrics?.etaMins ?? 2) === 1 ? 'min' : 'mins'}`
                            : `Waiting for Arrival · ETA ${approachingMetrics?.etaMins ?? 2} ${
                                (approachingMetrics?.etaMins ?? 2) === 1 ? 'min' : 'mins'
                              }`
                        : isRidePickedUpAwaitingNav
                          ? `Picked Up · Ready for ${activeRide.dropoffName}`
                          : `Heading to ${activeRide.dropoffName}`}
                  </h2>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-white/15 font-mono text-xs font-extrabold shrink-0">
                  K{activeRide.priceZmw}
                </span>
              </div>

              <div className="p-4 space-y-3.5 bg-white">
                {isRideWaitingForDriver && (
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-blue-50 border border-blue-200 rounded-xl p-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Loader2 className="w-5 h-5 text-blue-700 animate-spin shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-blue-950">
                          {activeRide.status === 'offered'
                            ? 'Requesting · Waiting for nearest driver to accept...'
                            : 'Requesting · Searching for the nearest online driver...'}
                        </div>
                        <div className="text-[11px] text-slate-600 truncate">
                          {activeRide.pickupName} → {activeRide.dropoffName}
                        </div>
                      </div>
                    </div>
                    {activeRide.status === 'offered' && activeRide.offerExpiresAt > nowMs && (
                      <span className="px-2.5 py-1 rounded-lg bg-blue-700 text-white font-mono text-xs font-extrabold inline-flex items-center gap-1 shrink-0">
                        <Clock className="w-3.5 h-3.5" />
                        {Math.max(1, Math.ceil((activeRide.offerExpiresAt - nowMs) / 1000))}s
                      </span>
                    )}
                  </div>
                )}

                {/* High-Priority Proximity Alert Banner when Driver Enters Pickup Zone (0 mins ETA) */}
                {isRidePickupPhase && driverNearbyBannerActive && (
                  <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 flex flex-wrap items-center justify-between gap-2.5 shadow-xs">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-amber-400 text-slate-950 flex items-center justify-center shrink-0">
                        <BellRing className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-amber-950">
                          Driver is Nearby · 0 mins ETA (Inside Pickup Zone)!
                        </div>
                        <div className="text-[11px] font-semibold text-amber-900">
                          {activeRide.driverName || 'Your driver'} ({activeRide.driverCar} ·{' '}
                          {activeRide.driverPlate}) is{' '}
                          {approachingMetrics && approachingMetrics.distanceMeters > 10
                            ? `~${approachingMetrics.distanceMeters} m away`
                            : 'at your pickup point'}
                          . Please prepare to board.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => stopPassengerArrivalRingtone()}
                      className="min-h-[36px] px-3 rounded-lg bg-amber-900 hover:bg-amber-950 text-white text-xs font-extrabold shrink-0"
                    >
                      Silence Ring
                    </button>
                  </div>
                )}

                {(isRidePickupPhase || isRideDropoffPhase) && (
                  <div className="space-y-3">
                    <div
                      className={`rounded-xl border p-3 flex flex-wrap items-center justify-between gap-3 ${
                        isRideDropoffPhase
                          ? 'bg-emerald-50/70 border-emerald-200'
                          : 'bg-blue-50/70 border-blue-200'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <img
                          src={activeRide.driverPhoto || DEFAULT_DRIVER_PHOTO}
                          alt={activeRide.driverName || 'Driver'}
                          referrerPolicy="no-referrer"
                          className={`w-12 h-12 rounded-xl object-cover border-2 shrink-0 ${
                            isRideDropoffPhase ? 'border-emerald-600' : 'border-blue-600'
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-extrabold text-blue-950 truncate">
                            {activeRide.driverName || 'B-Express Driver'}
                          </div>
                          <div className="text-xs text-slate-700 font-semibold truncate">
                            {activeRide.driverCar} ·{' '}
                            <span className="font-mono font-extrabold text-blue-950">
                              {activeRide.driverPlate}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-600 truncate">
                            {isRidePickedUpAwaitingNav
                              ? `Pickup Confirmed · Driver starting route to ${activeRide.dropoffName}`
                              : isRideInProgress
                                ? `Destination: ${activeRide.dropoffName}`
                                : approachingMetrics?.etaMins === 0
                                  ? `Live ETA: 0 mins (Nearby) · ${approachingMetrics.distanceMeters} m away`
                                  : `Live ETA: ${approachingMetrics?.etaMins ?? 2} ${
                                      (approachingMetrics?.etaMins ?? 2) === 1 ? 'minute' : 'minutes'
                                    } · ${
                                      approachingMetrics && approachingMetrics.distanceMeters < 1000
                                        ? `${approachingMetrics.distanceMeters} m away`
                                        : `${safeFormatNumber(approachingMetrics?.distKm, 1, '0.5')} km away`
                                    }`}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {isRidePickupPhase && (
                          <button
                            type="button"
                            onClick={() => {
                              unlockVoiceNavigationAudio();
                              speakApproachingDriver(
                                formatVehicleTypeLabel(activeRide.driverVehicleType || 'car'),
                                activeRide.driverName || 'Your driver',
                                Math.max(1, approachingMetrics?.etaMins ?? 1),
                                true
                              );
                            }}
                            className="min-h-[38px] px-3 rounded-xl bg-blue-100 hover:bg-blue-200 text-blue-950 text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors"
                          >
                            <Volume2 className="w-3.5 h-3.5 text-blue-700" />
                            <span>Hear ETA</span>
                          </button>
                        )}
                        {activeRide.driverPhone && (
                          <a
                            href={`tel:${activeRide.driverPhone.replace(/\s+/g, '')}`}
                            className="min-h-[38px] px-3 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors"
                          >
                            <Phone className="w-3.5 h-3.5" />
                            <span>Call Driver</span>
                          </a>
                        )}
                      </div>
                    </div>

                    {isRidePickupPhase && (
                      <div className="rounded-xl bg-blue-50 border border-blue-200 px-3 py-2 text-xs font-semibold text-blue-950 flex items-center gap-2">
                        <Navigation className="w-4 h-4 text-blue-700 shrink-0" />
                        <span>
                          {approachingMetrics?.etaMins === 0 ? (
                            <>
                              <strong>Driver Nearby (0 mins ETA)</strong> · Your driver has entered the pickup zone.
                            </>
                          ) : driverAcceptedFlashRideId === activeRide.id ? (
                            <>
                              <strong>Driver Accepted!</strong> Arriving in{' '}
                              <strong>
                                {approachingMetrics?.etaMins ?? 2}{' '}
                                {(approachingMetrics?.etaMins ?? 2) === 1 ? 'minute' : 'minutes'}
                              </strong>
                              . Transitioning to live arrival tracking below.
                            </>
                          ) : (
                            <>
                              <strong>Waiting for Arrival</strong> · Real-time ETA:{' '}
                              <strong>
                                {approachingMetrics?.etaMins ?? 2}{' '}
                                {(approachingMetrics?.etaMins ?? 2) === 1 ? 'minute' : 'minutes'}
                              </strong>
                              . High-priority alert will ring automatically when your driver enters the pickup zone.
                            </>
                          )}
                        </span>
                      </div>
                    )}

                    {isRideDropoffPhase && (
                      <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs font-semibold text-emerald-950 flex items-center gap-2">
                        <Navigation className="w-4 h-4 text-emerald-700 shrink-0" />
                        <span>
                          {isRidePickedUpAwaitingNav ? (
                            <>
                              <strong>Pickup Confirmed!</strong> Your drop-off road route to{' '}
                              <strong>{activeRide.dropoffName}</strong> is active below while your driver starts navigation.
                            </>
                          ) : (
                            <>
                              <strong>Active Drop-off Route</strong> · Following Nakonde roads to{' '}
                              <strong>{activeRide.dropoffName}</strong>. Your driver will finalize the trip and fare at the destination.
                            </>
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Action Row: Passenger can cancel at ANY point prior to completion (trip completion is strictly driver-initiated) */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1 relative z-30">
                  <div className="text-[11px] font-semibold text-slate-600 truncate">
                    {activeRide.pickupName} → {activeRide.dropoffName}
                  </div>
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
                    <button
                      type="button"
                      disabled={cancelBusy}
                      onClick={() => void handleCancelActiveRide()}
                      className="w-full sm:w-auto min-h-[48px] px-4 rounded-xl bg-red-600 hover:bg-red-700 active:bg-red-800 text-white text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-1.5 shadow-sm transition-colors touch-manipulation cursor-pointer disabled:opacity-60"
                    >
                      <XCircle className="w-4 h-4 shrink-0" />
                      <span>
                        {cancelBusy
                          ? 'Cancelling...'
                          : isRideWaitingForDriver
                            ? 'Cancel Ride Request'
                            : 'Cancel Ride'}
                      </span>
                    </button>
                    {!isRideWaitingForDriver && (
                      <div className="min-h-[40px] px-3 py-2 rounded-xl bg-blue-50 border border-blue-200 text-blue-950 text-[11px] font-extrabold inline-flex items-center justify-center gap-1.5">
                        <ShieldCheck className="w-4 h-4 text-blue-700 shrink-0" />
                        <span>
                          {isRideInProgress
                            ? 'Navigating to Destination'
                            : isRidePickedUpAwaitingNav
                              ? 'Pickup Confirmed'
                              : 'Waiting for Arrival'}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
          <>
              {completedRideToRate && (
                <div className="bg-emerald-50 border-2 border-emerald-500 rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <div className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">
                          Ride Completed · Final Receipt Summary
                        </div>
                        <div className="text-base font-extrabold text-emerald-950">
                          Final Fare: K
                          {completedRideToRate.finalFareZmw ?? completedRideToRate.priceZmw}
                        </div>
                        <div className="text-xs text-emerald-900 font-semibold mt-0.5">
                          {completedRideToRate.pickupName} →{' '}
                          {completedRideToRate.endedLocationName || completedRideToRate.dropoffName}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCompletedRideToRate(null)}
                      className="min-h-[34px] px-3 rounded-lg bg-white border border-emerald-300 text-xs font-extrabold text-emerald-900 hover:bg-emerald-100 transition-colors"
                    >
                      Done · Book Another Ride
                    </button>
                  </div>

                  {/* Actual Distance, Elapsed Time & Itemized Fare Breakdown */}
                  <div className="bg-white border border-emerald-200 rounded-xl p-3 space-y-2 text-xs">
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pb-2 border-b border-emerald-100">
                      <div>
                        <div className="text-[10px] font-bold uppercase text-slate-500">
                          Actual Distance
                        </div>
                        <div className="font-mono font-extrabold text-blue-950">
                          {safeFormatNumber(
                            completedRideToRate.actualDistanceKm ?? completedRideToRate.distanceKm,
                            2,
                            '0.4'
                          )}{' '}
                          km
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] font-bold uppercase text-slate-500">
                          Actual Time
                        </div>
                        <div className="font-mono font-extrabold text-blue-950">
                          {completedRideToRate.actualDurationMins ??
                            completedRideToRate.durationMins}{' '}
                          mins
                        </div>
                      </div>
                      {completedRideToRate.driverName && (
                        <div className="col-span-2 sm:col-span-1">
                          <div className="text-[10px] font-bold uppercase text-slate-500">
                            Driver
                          </div>
                          <div className="font-extrabold text-blue-950 truncate">
                            {completedRideToRate.driverName}
                            {completedRideToRate.driverPlate
                              ? ` (${completedRideToRate.driverPlate})`
                              : ''}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="space-y-1 text-[11px] font-semibold text-slate-700">
                      {typeof completedRideToRate.fareBaseZmw === 'number' && (
                        <div className="flex items-center justify-between">
                          <span>Base Fare</span>
                          <span className="font-mono">K{completedRideToRate.fareBaseZmw}</span>
                        </div>
                      )}
                      {typeof completedRideToRate.fareDistanceZmw === 'number' && (
                        <div className="flex items-center justify-between">
                          <span>Distance Charge</span>
                          <span className="font-mono">K{completedRideToRate.fareDistanceZmw}</span>
                        </div>
                      )}
                      {typeof completedRideToRate.fareTimeZmw === 'number' && (
                        <div className="flex items-center justify-between">
                          <span>Elapsed Time Charge</span>
                          <span className="font-mono">K{completedRideToRate.fareTimeZmw}</span>
                        </div>
                      )}
                      {(completedRideToRate.peakSurchargeZmw ?? 0) > 0 && (
                        <div className="flex items-center justify-between text-amber-800">
                          <span>Peak Surcharge</span>
                          <span className="font-mono">+K{completedRideToRate.peakSurchargeZmw}</span>
                        </div>
                      )}
                      {(completedRideToRate.promoDiscountZmw ?? 0) > 0 && (
                        <div className="flex items-center justify-between text-emerald-700">
                          <span>Promo Discount</span>
                          <span className="font-mono">-K{completedRideToRate.promoDiscountZmw}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between pt-1.5 border-t border-emerald-100 text-sm font-extrabold text-emerald-950">
                        <span>Total Final Fare</span>
                        <span className="font-mono">
                          K{completedRideToRate.finalFareZmw ?? completedRideToRate.priceZmw}
                        </span>
                      </div>
                    </div>
                  </div>

                  {completedRideToRate.driverId && (completedRideToRate.rating ?? 0) === 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="text-xs font-extrabold text-emerald-950">
                        Rate {completedRideToRate.driverName || 'your driver'}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {[1, 2, 3, 4, 5].map((star) => (
                          <button
                            key={star}
                            type="button"
                            onClick={() => setRatingValue(star)}
                            className="p-1.5 rounded-lg bg-white border border-emerald-200 hover:border-amber-400"
                          >
                            <Star
                              className={`w-5 h-5 ${
                                star <= ratingValue
                                  ? 'text-amber-400 fill-amber-400'
                                  : 'text-slate-300'
                              }`}
                            />
                          </button>
                        ))}
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={ratingComment}
                          onChange={(e) => setRatingComment(e.target.value)}
                          placeholder="Optional feedback about your driver..."
                          className="flex-1 min-h-[38px] px-3 rounded-xl bg-white border border-emerald-200 text-xs outline-none focus:border-emerald-600"
                        />
                        <button
                          type="button"
                          disabled={ratingSubmitting}
                          onClick={() => void handleSubmitRating()}
                          className="min-h-[38px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold disabled:opacity-60"
                        >
                          {ratingSubmitting ? 'Saving...' : 'Submit Rating'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-xl font-extrabold text-blue-950 tracking-tight">
                    Where are you going?
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {user
                      ? `${motoCount} Motorbike${motoCount === 1 ? '' : 's'} · ${carCount} Taxi Car${carCount === 1 ? '' : 's'} · ${truckCount} Ride Truck${truckCount === 1 ? '' : 's'} online`
                      : 'Motorbikes, Taxi Cars & Ride Trucks · Nakonde & Neighboring Towns'}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => runGpsScan(true)}
                    title="Automatically synchronize your live GPS and Google Maps navigation"
                    className={`min-h-[42px] px-3.5 border rounded-xl text-xs font-extrabold flex items-center gap-1.5 transition-colors whitespace-nowrap shadow-xs ${
                      gpsStatus === 'active' && livePickupSynced
                        ? 'bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white'
                        : 'bg-blue-700 hover:bg-blue-800 border-blue-700 text-white'
                    }`}
                  >
                    <Crosshair
                      className={`w-4 h-4 shrink-0 ${gpsStatus === 'scanning' ? 'animate-spin' : ''}`}
                    />
                    {gpsStatus === 'scanning'
                      ? 'Synchronizing GPS...'
                      : gpsStatus === 'active' && livePickupSynced
                        ? `GPS Synchronized${gpsAccuracyMeters ? ` (±${gpsAccuracyMeters}m)` : ''}`
                        : 'Synchronize GPS'}
                  </button>
                </div>
              </div>

              {/* From -> Where I'm Going Summary Bar */}
              <div className="bg-blue-50/70 border border-blue-200 rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="px-2 py-0.5 rounded-md bg-blue-700 text-white font-extrabold text-[10px] shrink-0">
                    From
                  </span>
                  <span className="font-semibold text-blue-950 truncate">
                    {pickup?.name || 'Optional: allow Current Location or add your starting place'}
                    {dropoff ? ` → ${dropoff.name}` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {routeMetrics && dropoff && (
                    <span className="font-mono font-extrabold text-emerald-700">
                      {routeMetrics.distanceKm} km · ~{routeMetrics.durationMins} mins
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMapClickTarget('dropoff');
                      dropoffInputRef.current?.focus();
                    }}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-[11px] transition-colors"
                  >
                    + Green Destination
                  </button>
                </div>
              </div>

              {arrivalCongratulation && (
                <div className="bg-emerald-50 border-2 border-emerald-500 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0" />
                    <div>
                      <div className="text-sm font-extrabold text-emerald-950">
                        Congratulations! You have reached your destination.
                      </div>
                      <div className="text-xs text-emerald-800">{arrivalCongratulation}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      unlockVoiceNavigationAudio();
                      speakNavigationEnd(arrivalCongratulation, true, true);
                    }}
                    className="min-h-[36px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold flex items-center gap-1.5"
                  >
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>Play Arrival Song</span>
                  </button>
                </div>
              )}

              <div className="space-y-3">
                <NakondeSearchBox
                  inputRef={pickupInputRef}
                  label="From · Where I Am (Blue Pin · Synchronized Live GPS)"
                  placeholder="Tap Synchronize GPS or type any street, Windsor, Nakonde..."
                  value={pickup}
                  accent="pickup"
                  showLocalKeywordHints={false}
                  nearCoords={userLocation}
                  missingLocationRole="customer"
                  onUseCurrentLocation={() => runGpsScan(true)}
                  currentLocationLoading={gpsStatus === 'scanning'}
                  onSelect={(loc) => {
                    setShowPermissionPrompt(false);
                    livePickupSyncedRef.current = false;
                    setLivePickupSynced(false);
                    setPickup(loc);
                    if (!dropoff) {
                      setMapClickTarget('dropoff');
                    }
                  }}
                  onClear={() => {
                    livePickupSyncedRef.current = false;
                    setLivePickupSynced(false);
                    setPickup(null);
                    setMapClickTarget('pickup');
                  }}
                />

                <NakondeSearchBox
                  inputRef={dropoffInputRef}
                  label="Where I'm Going (Green Pin · Search Any Street, Town or Local Area)"
                  placeholder="Type destination (any street, town, Windsor, Katozi, Ntindi, Nakonde...)"
                  value={dropoff}
                  accent="dropoff"
                  showLocalKeywordHints={true}
                  nearCoords={userLocation}
                  missingLocationRole="customer"
                  onSelect={(loc) => {
                    setArrivalCongratulation(null);
                    setDropoff(loc);
                  }}
                  onClear={() => {
                    setDropoff(null);
                    setRouteMetrics(null);
                    setArrivalCongratulation(null);
                  }}
                />

                {/* Three Categories in the Customer Panel: Motorbikes, Taxi Cars & Ride Trucks */}
                <div className="space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="block text-xs font-extrabold text-blue-950 uppercase tracking-wide">
                      Choose Category (Motorbikes · Taxi Cars · Ride Trucks)
                    </label>
                    {peakStatus.active ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-[11px] font-extrabold">
                        <RealIcon name="clock" alt="Peak Hours" className="w-4 h-4" />
                        Peak Hours Active (+{peakStatus.percent}%)
                      </span>
                    ) : (
                      <span className="text-[11px] font-semibold text-slate-500">
                        {peakStatus.windowLabel} (+{pricing.peakSurchargePercent ?? 5}%)
                      </span>
                    )}
                  </div>

                  {/* 3-Category Quick Switcher Tabs */}
                  <div className="grid grid-cols-3 gap-2">
                    {appConfig.motorcyclesEnabled && (
                      <button
                        type="button"
                        onClick={() => {
                          setRateSegment('motorcycle');
                          if (getRideCategoryMeta(rideCategory).vehicleType !== 'motorcycle') {
                            setRideCategory('moto_budget');
                          }
                        }}
                        className={`min-h-[54px] px-2.5 py-2 rounded-2xl border-2 text-left transition-all flex items-center gap-2 ${
                          rateSegment === 'motorcycle'
                            ? 'bg-sky-600 border-sky-700 text-white shadow-sm'
                            : 'bg-sky-50/60 hover:bg-sky-100/80 border-sky-200 text-sky-950'
                        }`}
                      >
                        <RealIcon name="moto" alt="Motorbikes" className="w-8 h-6 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs font-extrabold truncate">Motorbikes</div>
                          <div
                            className={`text-[10px] font-semibold truncate ${
                              rateSegment === 'motorcycle' ? 'text-sky-100' : 'text-sky-700'
                            }`}
                          >
                            {motoCount} online
                          </div>
                        </div>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setRateSegment('car');
                        if (getRideCategoryMeta(rideCategory).vehicleType !== 'car') {
                          setRideCategory('car_economy');
                        }
                      }}
                      className={`min-h-[54px] px-2.5 py-2 rounded-2xl border-2 text-left transition-all flex items-center gap-2 ${
                        rateSegment === 'car'
                          ? 'bg-blue-700 border-blue-800 text-white shadow-sm'
                          : 'bg-blue-50/60 hover:bg-blue-100/80 border-blue-200 text-blue-950'
                      }`}
                    >
                      <RealIcon name="car" alt="Taxi Cars" className="w-8 h-6 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold truncate">Taxi Cars</div>
                        <div
                          className={`text-[10px] font-semibold truncate ${
                            rateSegment === 'car' ? 'text-blue-100' : 'text-blue-700'
                          }`}
                        >
                          {carCount} online
                        </div>
                      </div>
                    </button>

                    {trucksEnabled && (
                      <button
                        type="button"
                        onClick={() => {
                          setRateSegment('truck');
                          if (getRideCategoryMeta(rideCategory).vehicleType !== 'truck') {
                            setRideCategory('truck_pickup');
                          }
                        }}
                        className={`min-h-[54px] px-2.5 py-2 rounded-2xl border-2 text-left transition-all flex items-center gap-2 ${
                          rateSegment === 'truck'
                            ? 'bg-amber-600 border-amber-700 text-white shadow-sm'
                            : 'bg-amber-50/70 hover:bg-amber-100/80 border-amber-200 text-amber-950'
                        }`}
                      >
                        <RealIcon name="truck" alt="Ride Trucks" className="w-8 h-6 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs font-extrabold truncate">Ride Trucks</div>
                          <div
                            className={`text-[10px] font-semibold truncate ${
                              rateSegment === 'truck' ? 'text-amber-100' : 'text-amber-800'
                            }`}
                          >
                            {truckCount} online · Goods
                          </div>
                        </div>
                      </button>
                    )}
                  </div>

                  {/* CATEGORY 1: Motorbikes */}
                  {appConfig.motorcyclesEnabled && rateSegment === 'motorcycle' && (
                    <div className="rounded-2xl border border-sky-400 bg-sky-50/60 p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-sky-950 flex items-center gap-2">
                          <RealIcon name="moto" alt="Motorbikes" className="w-7 h-5" />
                          Motorbikes ({appConfig.motoButtonText}) · {motoCount} online
                        </span>
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-sky-700">
                          Cheap → Express
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'motorcycle').map((cat) => {
                          const active = rideCategory === cat.id;
                          const quote = categoryQuotes[cat.id];
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => {
                                setRateSegment('motorcycle');
                                setRideCategory(cat.id);
                              }}
                              className={`rounded-2xl border-2 p-3 text-left transition-all flex sm:flex-col items-center sm:items-stretch gap-3 sm:gap-2 ${
                                active
                                  ? 'bg-white border-sky-600 ring-1 ring-sky-500 shadow-sm'
                                  : 'bg-white/90 border-sky-100 hover:border-sky-300'
                              }`}
                            >
                              <div className="w-24 sm:w-full h-16 sm:h-24 rounded-xl bg-white border border-sky-100 overflow-hidden flex items-center justify-center shrink-0 p-1">
                                <img
                                  src={cat.image}
                                  alt={cat.name}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-contain"
                                />
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="text-xs font-extrabold text-blue-950 truncate">
                                    {cat.name}
                                  </span>
                                  <span
                                    className={`text-[10px] font-extrabold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                                      active
                                        ? 'bg-sky-600 text-white'
                                        : 'bg-sky-50 text-sky-800'
                                    }`}
                                  >
                                    {cat.tierLabel}
                                  </span>
                                </div>
                                <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">
                                  {cat.description}
                                </p>
                                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                                  <span className="text-[10px] font-semibold text-slate-500">
                                    {cat.seats}
                                  </span>
                                  <div className="flex items-baseline gap-1">
                                    {quote.discountZmw > 0 && (
                                      <span className="text-[10px] font-mono line-through text-slate-400">
                                        K{quote.originalPriceZmw}
                                      </span>
                                    )}
                                    <span className="text-sm font-mono font-extrabold text-sky-950">
                                      K{quote.priceZmw}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* CATEGORY 2: Taxi Cars */}
                  {rateSegment === 'car' && (
                    <div className="rounded-2xl border border-blue-400 bg-blue-50/60 p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-blue-950 flex items-center gap-2">
                          <RealIcon name="car" alt="Taxi Cars" className="w-7 h-5" />
                          Taxi Cars ({appConfig.carButtonText}) · {carCount} online
                        </span>
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-blue-700">
                          Cheapest → VIP
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'car').map((cat) => {
                          const active = rideCategory === cat.id;
                          const quote = categoryQuotes[cat.id];
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => {
                                setRateSegment('car');
                                setRideCategory(cat.id);
                              }}
                              className={`rounded-2xl border-2 p-3 text-left transition-all flex sm:flex-col items-center sm:items-stretch gap-3 sm:gap-2 ${
                                active
                                  ? 'bg-white border-blue-700 ring-1 ring-blue-600 shadow-sm'
                                  : 'bg-white/90 border-blue-100 hover:border-blue-300'
                              }`}
                            >
                              <div className="w-24 sm:w-full h-16 sm:h-24 rounded-xl bg-white border border-blue-100 overflow-hidden flex items-center justify-center shrink-0 p-1">
                                <img
                                  src={cat.image}
                                  alt={cat.name}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-contain"
                                />
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="text-xs font-extrabold text-blue-950 truncate">
                                    {cat.name}
                                  </span>
                                  <span
                                    className={`text-[10px] font-extrabold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                                      active
                                        ? 'bg-blue-700 text-white'
                                        : 'bg-blue-50 text-blue-800'
                                    }`}
                                  >
                                    {cat.tierLabel}
                                  </span>
                                </div>
                                <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">
                                  {cat.description}
                                </p>
                                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                                  <span className="text-[10px] font-semibold text-slate-500">
                                    {cat.seats}
                                  </span>
                                  <div className="flex items-baseline gap-1">
                                    {quote.discountZmw > 0 && (
                                      <span className="text-[10px] font-mono line-through text-slate-400">
                                        K{quote.originalPriceZmw}
                                      </span>
                                    )}
                                    <span className="text-sm font-mono font-extrabold text-blue-950">
                                      K{quote.priceZmw}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* CATEGORY 3: Ride Trucks (Goods & Cargo Hire — Books Nearest Online Ride Truck) */}
                  {trucksEnabled && rateSegment === 'truck' && (
                    <div className="rounded-2xl border border-amber-400 bg-amber-50/70 p-3 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-amber-950 flex items-center gap-2">
                          <RealIcon name="truck" alt="Ride Trucks" className="w-7 h-5" />
                          Ride Trucks — Hire for Goods &amp; Cargo · {truckCount} online
                        </span>
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-amber-800">
                          1 Ton → 10 Ton · Nearest Truck
                        </span>
                      </div>
                      <p className="text-[11px] text-amber-900/90">
                        Select the truck size for your goods, luggage, furniture, or border cargo. Your booking automatically dispatches the nearest available online Ride Truck.
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'truck').map((cat) => {
                          const active = rideCategory === cat.id;
                          const quote = categoryQuotes[cat.id];
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => {
                                setRateSegment('truck');
                                setRideCategory(cat.id);
                              }}
                              className={`rounded-2xl border-2 p-3 text-left transition-all flex sm:flex-col items-center sm:items-stretch gap-3 sm:gap-2 ${
                                active
                                  ? 'bg-white border-amber-600 ring-1 ring-amber-500 shadow-sm'
                                  : 'bg-white/95 border-amber-100 hover:border-amber-400'
                              }`}
                            >
                              <div className="w-24 sm:w-full h-16 sm:h-24 rounded-xl bg-white border border-amber-100 overflow-hidden flex items-center justify-center shrink-0 p-1">
                                <img
                                  src={cat.image}
                                  alt={cat.name}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-contain"
                                />
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="text-xs font-extrabold text-amber-950 truncate">
                                    {cat.name}
                                  </span>
                                  <span
                                    className={`text-[10px] font-extrabold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                                      active
                                        ? 'bg-amber-600 text-white'
                                        : 'bg-amber-50 text-amber-900'
                                    }`}
                                  >
                                    {cat.seats}
                                  </span>
                                </div>
                                <p className="text-[11px] text-slate-600 mt-0.5 line-clamp-2">
                                  {cat.description}
                                </p>
                                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                                  <span className="text-[10px] font-semibold text-amber-800">
                                    {cat.tierLabel}
                                  </span>
                                  <div className="flex items-baseline gap-1">
                                    {quote.discountZmw > 0 && (
                                      <span className="text-[10px] font-mono line-through text-slate-400">
                                        K{quote.originalPriceZmw}
                                      </span>
                                    )}
                                    <span className="text-sm font-mono font-extrabold text-amber-950">
                                      K{quote.priceZmw}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {/* Optional phone for driver callback */}
                  <div>
                    <label className="block text-xs font-bold text-blue-950/70 mb-1">
                      Your Phone Number (so driver can call you)
                    </label>
                    <input
                      type="tel"
                      value={customerPhone}
                      onChange={(e) => setCustomerPhone(e.target.value)}
                      placeholder="e.g. 0977 123 456"
                      className="w-full min-h-[42px] px-3.5 py-2 bg-blue-50/50 focus:bg-white border border-blue-200 focus:border-blue-600 rounded-xl text-sm font-medium outline-none transition-colors"
                    />
                  </div>

                  {/* Promo Code Input when Admin enables Promo Codes */}
                  {appConfig.promoCodesEnabled && (
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-bold text-blue-950/70 flex items-center gap-1.5">
                          <RealIcon name="promoGift" alt="Promo" className="w-4 h-4" />
                          Promo Code ({isFirstTimePromoRider ? '10% Off First-Time Promo!' : `${appConfig.defaultPromoDiscountPercent}% Off · Optional`})
                        </label>
                        {onOpenPromos && (
                          <button
                            type="button"
                            onClick={onOpenPromos}
                            className="text-[11px] font-bold text-blue-700 hover:underline"
                          >
                            Apply for code
                          </button>
                        )}
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={promoInput}
                          onChange={(e) => setPromoInput(sanitizePromoCode(e.target.value))}
                          placeholder="e.g. NAKONDE10"
                          className="flex-1 min-h-[42px] px-3 bg-blue-50/50 focus:bg-white border border-blue-200 focus:border-blue-600 rounded-xl text-sm font-mono font-bold uppercase outline-none"
                        />
                        <button
                          type="button"
                          disabled={promoChecking}
                          onClick={handleApplyPromoCode}
                          className="min-h-[42px] px-3.5 bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-bold text-xs rounded-xl whitespace-nowrap"
                        >
                          {promoChecking ? '...' : 'Apply'}
                        </button>
                      </div>
                      {promoFeedback && (
                        <p
                          className={`text-[11px] font-semibold mt-1 ${
                            promoFeedback.type === 'ok' ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {promoFeedback.text}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Quick Nakonde Landmarks */}
              <div>
                <p className="text-xs font-bold text-blue-950/70 mb-2">
                  Popular Nakonde Stops
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {popularDestinations.map((place) => {
                    const active = dropoff?.name === place.name;
                    return (
                      <button
                        key={place.id}
                        type="button"
                        onClick={() => {
                          setDropoff({
                            name: place.name,
                            lat: place.lat,
                            lng: place.lng,
                            zone: place.zone,
                            category: place.category,
                          });
                          if (!pickup && userLocation && isValidGeoCoord(userLocation)) {
                            const nearestHere = findNearestNakondePlace(userLocation);
                            setPickup({
                              name:
                                nearestHere.distanceKm <= 0.16
                                  ? nearestHere.place.name
                                  : `Near ${nearestHere.place.name}`,
                              lat: userLocation.lat,
                              lng: userLocation.lng,
                              zone: nearestHere.place.zone,
                              category: 'Live GPS',
                            });
                          }
                        }}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                          active
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-blue-50/60 hover:bg-blue-100 text-blue-950 border-blue-200'
                        }`}
                      >
                        {place.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Fare Estimate + Blue Route Preview + Request CTA */}
              {estimatedMetrics ? (
                <div className="border-2 border-blue-600 rounded-2xl p-4 bg-blue-50/40 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={estimatedMetrics.categoryImage}
                        alt={estimatedMetrics.categoryName}
                        referrerPolicy="no-referrer"
                        className="w-20 h-14 rounded-xl object-contain bg-white p-1 border border-blue-200 shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="text-sm font-extrabold text-blue-950">
                          B-Express {estimatedMetrics.categoryName}
                        </p>
                        <p className="text-xs text-slate-600 truncate">
                          {estimatedMetrics.fareLabel}
                        </p>
                        <p className="text-[11px] font-mono tabular-nums text-blue-800 mt-0.5 flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-1">
                            <RealIcon name="mapPin" alt="Distance" className="w-4 h-4" /> {estimatedMetrics.distanceKm} km
                          </span>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1">
                            <RealIcon name="clock" alt="Duration" className="w-4 h-4" /> ~{estimatedMetrics.durationMins} mins
                          </span>
                          {estimatedMetrics.peakHourApplied && (
                            <>
                              <span>·</span>
                              <span className="text-amber-700 font-bold">
                                +{peakStatus.percent}% Peak (+K{estimatedMetrics.peakSurchargeZmw})
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="flex items-baseline justify-end gap-1.5">
                        {estimatedMetrics.discountZmw > 0 && (
                          <span className="text-xs font-mono line-through text-slate-400">
                            K{estimatedMetrics.originalPriceZmw}
                          </span>
                        )}
                        <span className="text-2xl font-extrabold font-mono tabular-nums text-blue-950">
                          K{estimatedMetrics.priceZmw}
                        </span>
                      </div>
                      {estimatedMetrics.discountZmw > 0 && (
                        <div className="text-[11px] font-mono font-bold text-emerald-700">
                          {effectivePromoDiscountPct}% OFF{isFirstTimePromoRider ? ' (1st-Time)' : ''} · Saved K{estimatedMetrics.discountZmw} ({appliedPromo?.code})
                        </div>
                      )}
                    </div>
                  </div>

                  {proximityAllocation?.nearestDriver && (
                    <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700">
                          {proximityAllocation.source === 'routes_matrix'
                            ? 'Nearest Driver · Live Travel Time Matrix'
                            : 'Nearest Driver · Estimated Travel Time'}
                        </div>
                        <div className="font-extrabold text-blue-950 truncate">
                          {proximityAllocation.nearestDriver.driver.displayName} ·{' '}
                          {proximityAllocation.nearestDriver.driver.carModel} (
                          {proximityAllocation.nearestDriver.driver.carPlate})
                        </div>
                      </div>
                      <div className="shrink-0 text-right font-mono">
                        <div className="text-xs font-extrabold text-emerald-800">
                          {proximityAllocation.nearestDriver.etaMinutes} min
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {proximityAllocation.nearestDriver.distanceKm.toFixed(1)} km
                        </div>
                      </div>
                    </div>
                  )}

                  {proximityLoading && !proximityAllocation?.nearestDriver && freeStationaryDrivers.length > 0 && (
                    <div className="bg-blue-50/80 border border-blue-200 rounded-xl px-3 py-2 text-[11px] font-semibold text-blue-800">
                      Calculating travel-time distance matrix for {freeStationaryDrivers.length} online vehicle
                      {freeStationaryDrivers.length === 1 ? '' : 's'}...
                    </div>
                  )}

                  {bookingError && (
                    <div className="bg-red-50 border border-red-200 rounded-xl px-3.5 py-2.5 text-xs font-semibold text-red-700">
                      {bookingError}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={bookingBusy}
                    onClick={() => void handleRequestRide()}
                    className="w-full min-h-[50px] px-5 py-3 rounded-2xl bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-extrabold text-sm shadow-sm flex items-center justify-center gap-2 transition-colors"
                  >
                    {bookingBusy ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Starting Fresh Ride Request...</span>
                      </>
                    ) : (
                      <>
                        <Navigation className="w-4 h-4" />
                        <span>
                          {appConfig.requestRideButtonText || 'Request Ride'} · {estimatedMetrics.categoryName} (K{estimatedMetrics.priceZmw})
                        </span>
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {dropoff && !pickup && (
                    <div className="border-2 border-blue-600 rounded-2xl p-4 bg-blue-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-0.5 min-w-0">
                        <p className="text-sm font-extrabold text-blue-950 truncate">
                          Destination ready: {dropoff.name}
                        </p>
                        <p className="text-xs text-slate-700">
                          Set your pickup location (or tap any road/place on the map) to initiate your ride.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => runGpsScan(true)}
                          className="min-h-[42px] px-3.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-extrabold flex items-center gap-1.5 transition-colors"
                        >
                          <Crosshair className="w-4 h-4 shrink-0" />
                          <span>Use My GPS Pickup</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMapClickTarget('pickup');
                            pickupInputRef.current?.focus();
                          }}
                          className="min-h-[42px] px-3 rounded-xl bg-white hover:bg-blue-100 border border-blue-300 text-blue-950 text-xs font-bold transition-colors"
                        >
                          Type Pickup
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {/* Category 1: Motorbikes Rate Card */}
                  {appConfig.motorcyclesEnabled && (
                    <div className="border border-sky-200 rounded-2xl p-4 bg-sky-50/40 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-extrabold text-blue-950 flex items-center gap-1.5">
                          <RealIcon name="moto" alt="Motorbikes" className="w-6 h-4" />
                          Motorbikes Rates
                        </span>
                        <span className="text-[10px] font-bold text-sky-700 uppercase">
                          Budget → Express
                        </span>
                      </div>
                      <div className="space-y-1.5 text-xs">
                        {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'motorcycle').map((cat) => (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => {
                              setRateSegment('motorcycle');
                              setRideCategory(cat.id);
                            }}
                            className="w-full flex items-center justify-between py-1 border-b last:border-b-0 border-sky-100 hover:text-sky-900 text-left"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <img
                                src={cat.image}
                                alt={cat.name}
                                referrerPolicy="no-referrer"
                                className="w-9 h-6 rounded bg-white p-0.5 object-contain border border-sky-100 shrink-0"
                              />
                              <span className="font-semibold text-slate-700 truncate">{cat.name}</span>
                            </div>
                            <span className="font-bold font-mono tabular-nums text-sky-900 shrink-0">
                              From K{categoryQuotes[cat.id].priceZmw}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Category 2: Taxi Cars Rate Card */}
                  <div className="border border-blue-200 rounded-2xl p-4 bg-blue-50/40 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-extrabold text-blue-950 flex items-center gap-1.5">
                        <RealIcon name="car" alt="Taxi Cars" className="w-6 h-4" />
                        Taxi Cars Rates
                      </span>
                      <span className="text-[10px] font-bold text-blue-700 uppercase">
                        Cheapest → VIP
                      </span>
                    </div>
                    <div className="space-y-1.5 text-xs">
                      {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'car').map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => {
                            setRateSegment('car');
                            setRideCategory(cat.id);
                          }}
                          className="w-full flex items-center justify-between py-1 border-b last:border-b-0 border-blue-100 hover:text-blue-900 text-left"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <img
                              src={cat.image}
                              alt={cat.name}
                              referrerPolicy="no-referrer"
                              className="w-9 h-6 rounded bg-white p-0.5 object-contain border border-blue-100 shrink-0"
                            />
                            <span className="font-semibold text-slate-700 truncate">{cat.name}</span>
                          </div>
                          <span className="font-bold font-mono tabular-nums text-blue-950 shrink-0">
                            From K{categoryQuotes[cat.id].priceZmw}
                          </span>
                        </button>
                      ))}
                      <div className="pt-1 text-[11px] text-slate-600 flex items-center justify-between">
                        <span>Peak Hours</span>
                        <span className="font-mono font-bold text-amber-800">
                          +{pricing.peakSurchargePercent ?? 5}%
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Category 3: Ride Trucks Rate Card */}
                  {trucksEnabled && (
                    <div className="border border-amber-200 rounded-2xl p-4 bg-amber-50/50 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-extrabold text-amber-950 flex items-center gap-1.5">
                          <RealIcon name="truck" alt="Ride Trucks" className="w-6 h-4" />
                          Ride Trucks Rates
                        </span>
                        <span className="text-[10px] font-bold text-amber-800 uppercase">
                          1T → 10T Cargo
                        </span>
                      </div>
                      <div className="space-y-1.5 text-xs">
                        {RIDE_CATEGORIES.filter((c) => c.vehicleType === 'truck').map((cat) => (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => {
                              setRateSegment('truck');
                              setRideCategory(cat.id);
                            }}
                            className="w-full flex items-center justify-between py-1 border-b last:border-b-0 border-amber-100 hover:text-amber-950 text-left"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <img
                                src={cat.image}
                                alt={cat.name}
                                referrerPolicy="no-referrer"
                                className="w-9 h-6 rounded bg-white p-0.5 object-contain border border-amber-100 shrink-0"
                              />
                              <span className="font-semibold text-slate-700 truncate">{cat.name}</span>
                            </div>
                            <span className="font-bold font-mono tabular-nums text-amber-950 shrink-0">
                              From K{categoryQuotes[cat.id].priceZmw}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  </div>
                </div>
              )}

              {/* Weekly Top-Rated Online Drivers */}
              {favoriteOnlineDrivers.length > 0 && (
                <div className="border border-blue-100 rounded-2xl p-3.5 bg-white space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-blue-950">
                      Top-Rated Online Drivers in Nakonde
                    </span>
                    <span className="text-[11px] font-semibold text-blue-600">
                      Priority Dispatch
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {favoriteOnlineDrivers.map((drv) => {
                      const tier = getDriverRideTierInfo(resolveDriverRideCategory(drv));
                      return (
                        <div
                          key={drv.uid}
                          className="flex items-center justify-between text-xs py-1 border-b last:border-b-0 border-blue-50"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <img
                              src={drv.driverPhoto || DEFAULT_DRIVER_PHOTO}
                              alt={drv.displayName}
                              referrerPolicy="no-referrer"
                              className="w-7 h-7 rounded-full object-cover border border-emerald-400 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-bold text-emerald-700 truncate">
                                  ● Online · {drv.displayName}
                                </span>
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                {tier.shortBadge} · {drv.carPlate}
                              </div>
                            </div>
                          </div>
                          <span className="font-mono font-bold text-blue-800 shrink-0">
                            ★ {(drv.ratingCount > 0 ? drv.ratingAvg : 5).toFixed(1)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Live Custom Navigation Map Positioned BELOW the App Axis */}
        <div
          ref={customerMapSectionRef}
          className="bg-white border-2 border-blue-200 rounded-3xl overflow-hidden shadow-sm transition-colors"
        >
          <div
            className={`px-4 sm:px-5 py-3 border-b flex flex-wrap items-center justify-between gap-2 transition-colors ${
              activeRide && isRideDropoffPhase
                ? 'bg-emerald-700 text-white border-emerald-600'
                : activeRide && isRidePickupPhase
                  ? 'bg-blue-700 text-white border-blue-600'
                  : 'bg-white text-blue-950 border-blue-100'
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-xs font-extrabold">
                {activeRide && isRidePickedUpAwaitingNav
                  ? `Pickup Confirmed · Green Route to ${activeRide.dropoffName}`
                  : activeRide && isRideInProgress
                    ? `Active Trip Tracking · Green Route to ${activeRide.dropoffName}`
                    : activeRide && isRidePickupPhase
                      ? `Active Pickup Tracking · Blue Route to ${activeRide.pickupName}`
                      : 'Nakonde Live Map & Online Vehicles'}
              </div>
              {!activeRide && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-extrabold">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-sky-900">
                    <RealIcon name="moto" alt="Motorbikes" tile={false} className="w-3.5 h-3.5 rounded-full" />
                    <span>{onlineDrivers.filter((d) => d.vehicleType === 'motorcycle').length}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-900">
                    <RealIcon name="car" alt="Taxi Cars" tile={false} className="w-3.5 h-3.5 rounded-full" />
                    <span>{onlineDrivers.filter((d) => d.vehicleType === 'car').length}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-900">
                    <RealIcon name="truck" alt="Ride Trucks" tile={false} className="w-3.5 h-3.5 rounded-full" />
                    <span>{onlineDrivers.filter((d) => d.vehicleType === 'truck').length}</span>
                  </span>
                </div>
              )}
            </div>
            {!activeRide ? (
              <div className="flex items-center gap-1 bg-blue-50 border border-blue-100 rounded-xl p-1">
                <button
                  type="button"
                  onClick={() => setMapClickTarget('pickup')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                    mapClickTarget === 'pickup'
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 hover:text-blue-900'
                  }`}
                >
                  Tap map: Pickup (Blue)
                </button>
                <button
                  type="button"
                  onClick={() => setMapClickTarget('dropoff')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                    mapClickTarget === 'dropoff'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-emerald-800'
                  }`}
                >
                  Tap map: Destination (Green)
                </button>
              </div>
            ) : (
              <span className="text-[11px] font-mono font-extrabold text-amber-300">
                {isRideInProgress
                  ? 'Live Trip Locked'
                  : isRidePickedUpAwaitingNav
                    ? 'Pickup Confirmed · Route Active'
                    : isRidePickupPhase && approachingMetrics
                      ? approachingMetrics.etaMins === 0
                        ? '0 mins (Driver Nearby)'
                        : `ETA ${approachingMetrics.etaMins} min`
                      : 'Connecting...'}
              </span>
            )}
          </div>

          <div className="relative h-[70vh] min-h-[490px] lg:min-h-[560px] w-full">
            <NakondeMap
              userLocation={userLocation}
              currentLocationLabel={
                livePickupSynced && gpsStatus === 'active'
                  ? customerIsMoving
                    ? `Moving${customerSpeedKmh >= 3 ? ` (${Math.round(customerSpeedKmh)} km/h)` : ''} · ${latestPhoneFix?.nearestPlaceName || 'You'}`
                    : `Live Tracking · ${latestPhoneFix?.nearestPlaceName || 'You'}`
                  : pickup?.name || 'Current Location'
              }
              gpsAccuracyMeters={gpsAccuracyMeters}
              gpsStatus={gpsStatus}
              userIsMoving={customerIsMoving}
              userSpeedKmh={customerSpeedKmh}
              userHeading={customerHeading}
              userRotationDeg={customerRotationDeg}
              followPhoneGps={
                voiceNavActive ||
                (livePickupSynced && gpsStatus === 'active' && !dropoff)
              }
              onRequestPhoneGps={() => {
                void requestDeviceOrientationAccess();
                latestPhoneFixRef.current = null;
                runGpsScan(true);
              }}
              onShareGoogleMapsLocation={(coords) => {
                localCustomerGpsTimestampRef.current = Date.now();
                const sharedFix = createPhoneLocationFix(coords.lat, coords.lng, {
                  accuracyMeters: null,
                  source: 'phone_coords',
                });
                latestPhoneFixRef.current = sharedFix;
                setLatestPhoneFix(sharedFix);
                setUserLocation(coords);
                setGpsStatus('active');
                setShowPermissionPrompt(false);
                livePickupSyncedRef.current = false;
                setLivePickupSynced(false);
                setPickup({
                  name: `Google Maps Pin · ${sharedFix.nearestPlaceName}`,
                  lat: coords.lat,
                  lng: coords.lng,
                  zone: sharedFix.zone,
                });
                setBoundaryNotice(`Google Maps location pinned · ${sharedFix.nearestPlaceName}`);
                if (user) {
                  void publishLivePresenceToBackend({
                    user,
                    role: 'customer',
                    lat: coords.lat,
                    lng: coords.lng,
                    heading: customerHeading ?? customerRotationDegRef.current ?? 0,
                    rotationDeg: customerRotationDegRef.current ?? customerHeading ?? 0,
                    speedKmh: 0,
                    accuracyMeters: null,
                    isMoving: false,
                    displayName: user.displayName || 'Rider',
                    photoUrl: user.photoURL,
                    source: 'google_maps_share',
                  });
                }
              }}
              pickup={
                activeRide
                  ? {
                      name: activeRide.pickupName,
                      lat: activeRide.pickupLat,
                      lng: activeRide.pickupLng,
                    }
                  : pickup
              }
              dropoff={
                activeRide
                  ? {
                      name: activeRide.dropoffName,
                      lat: activeRide.dropoffLat,
                      lng: activeRide.dropoffLng,
                    }
                  : dropoff
              }
              routeOrigin={mapRouteOrigin}
              routeDestination={mapRouteDestination}
              isTripStarted={Boolean(isRideDropoffPhase)}
              onlineDrivers={liveOnlineDrivers}
              assignedDriver={assignedDriverLive}
              approachingInfo={
                activeRide && isPickupPhaseStatus(activeRide.status) && approachingMetrics
                  ? {
                      driverName: activeRide.driverName || 'Driver',
                      carPlate: activeRide.driverPlate,
                      vehicleType: activeRide.driverVehicleType,
                      etaMins: approachingMetrics.etaMins,
                      distKm: approachingMetrics.distKm,
                      status: activeRide.status === 'arriving' ? 'arriving' : 'accepted',
                    }
                  : null
              }
              nearestAllocatedDriver={
                !activeRide && proximityAllocation?.nearestDriver
                  ? {
                      uid: proximityAllocation.nearestDriver.driver.uid,
                      etaMinutes: proximityAllocation.nearestDriver.etaMinutes,
                      distanceKm: proximityAllocation.nearestDriver.distanceKm,
                      source: proximityAllocation.nearestDriver.source,
                    }
                  : null
              }
              showDriverNamesOnMap={true}
              focusTarget={
                isRidePickupPhase && assignedDriverLive
                  ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                  : isRideDropoffPhase && assignedDriverLive
                    ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                    : voiceNavActive && userLocation
                      ? userLocation
                      : dropoff ?? pickup ?? userLocation ?? NAKONDE_CENTER
              }
              onMapClickSelect={activeRide ? undefined : handleMapClick}
              onLandmarkSelect={
                activeRide
                  ? undefined
                  : (place) => {
                      setArrivalCongratulation(null);
                      const loc: SelectedLocation = {
                        name: place.name,
                        lat: place.lat,
                        lng: place.lng,
                        zone: place.zone,
                        category: place.category,
                      };
                      if (mapClickTarget === 'pickup') {
                        setShowPermissionPrompt(false);
                        livePickupSyncedRef.current = false;
                        setLivePickupSynced(false);
                        setPickup(loc);
                        setMapClickTarget('dropoff');
                      } else {
                        setDropoff(loc);
                      }
                    }
              }
              onRouteComputed={setRouteMetrics}
              onBoundaryNotice={setBoundaryNotice}
            />

            {/* Floating Blue Pickup / Green Destination Navigation Card on Customer Map */}
            {((activeRide && (isRidePickupPhase || isRideDropoffPhase)) || (pickup && dropoff)) &&
              routeMetrics && (
                <div className="hidden sm:block absolute bottom-24 left-3 z-10 w-[360px] max-w-[calc(100%-120px)]">
                  <NavigationDirectionsCard
                    isTripStarted={Boolean(isRideDropoffPhase)}
                    title={
                      isRideInProgress
                        ? 'Active Drop-off Navigation (Green)'
                        : isRidePickedUpAwaitingNav
                          ? 'Pickup Confirmed · Drop-off Route Active (Green)'
                          : isRidePickupPhase
                            ? 'Driver Pickup Navigation (Blue)'
                            : 'Route & Voiceover Navigation Preview'
                    }
                    subtitle={
                      isRidePickupPhase && approachingMetrics
                        ? approachingMetrics.etaMins === 0
                          ? `0 mins (Driver Nearby) · ${approachingMetrics.distanceMeters} m`
                          : `${safeFormatNumber(approachingMetrics.distKm, 1, '0.5')} km · Arriving in ${approachingMetrics.etaMins} ${
                              approachingMetrics.etaMins === 1 ? 'min' : 'mins'
                            }`
                        : `${routeMetrics.distanceKm} km · ~${routeMetrics.durationMins} mins`
                    }
                    originLabel={
                      isRidePickupPhase
                        ? activeRide?.driverName || 'Driver Live GPS'
                        : activeRide?.pickupName || pickup?.name || 'Current Location'
                    }
                    destinationName={
                      isRidePickupPhase
                        ? activeRide?.pickupName || 'Your Pickup'
                        : activeRide?.dropoffName || dropoff?.name || 'Destination'
                    }
                    destinationCoords={mapRouteDestination}
                    userLocation={
                      assignedDriverLive
                        ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                        : userLocation
                    }
                    steps={routeMetrics.steps}
                    routeSource={routeMetrics.source}
                    autoStartSignal={activeRideNavSignal}
                    autoStartActive={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                    persistentHud={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                    suppressAutoStartSpeech={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                    disableAutoArrivalEnd={Boolean(activeRide)}
                    allowAutoVoice={true}
                    onArrived={activeRide ? undefined : (dest) => setArrivalCongratulation(dest)}
                    onCancelRide={activeRide ? () => void handleCancelActiveRide() : undefined}
                    actionBusy={cancelBusy}
                    onNavigationStateChange={setVoiceNavActive}
                  />
                </div>
              )}

            {/* Boundary Toast (non-blocking pointer-events-none so it never blocks Cancel or Map taps) */}
            {boundaryNotice && (
              <div className="pointer-events-none absolute top-14 left-1/2 -translate-x-1/2 z-20 bg-blue-950 text-white text-xs font-bold px-4 py-2 rounded-xl shadow-lg max-w-[calc(100%-24px)] text-center">
                {boundaryNotice}
              </div>
            )}
          </div>

          {/* Mobile-Visible Turn-by-Turn Directions synced to Custom Map Layer */}
          {((activeRide && (isRidePickupPhase || isRideDropoffPhase)) || (pickup && dropoff)) &&
            routeMetrics && (
              <div className="sm:hidden p-3 border-t border-blue-100 bg-slate-50/70">
                <NavigationDirectionsCard
                  isTripStarted={Boolean(isRideDropoffPhase)}
                  title={
                    isRideInProgress
                      ? 'Active Drop-off Navigation (Green)'
                      : isRidePickedUpAwaitingNav
                        ? 'Pickup Confirmed · Drop-off Route Active (Green)'
                        : isRidePickupPhase
                          ? 'Driver Pickup Navigation (Blue)'
                          : 'Custom Map Directions'
                  }
                  subtitle={
                    isRidePickupPhase && approachingMetrics
                      ? approachingMetrics.etaMins === 0
                        ? `0 mins (Driver Nearby) · ${approachingMetrics.distanceMeters} m`
                        : `${safeFormatNumber(approachingMetrics.distKm, 1, '0.5')} km · Arriving in ${approachingMetrics.etaMins} ${
                            approachingMetrics.etaMins === 1 ? 'min' : 'mins'
                          }`
                      : `${routeMetrics.distanceKm} km · ~${routeMetrics.durationMins} mins`
                  }
                  originLabel={
                    isRidePickupPhase
                      ? activeRide?.driverName || 'Driver Live GPS'
                      : activeRide?.pickupName || pickup?.name || 'Current Location'
                  }
                  destinationName={
                    isRidePickupPhase
                      ? activeRide?.pickupName || 'Your Pickup'
                      : activeRide?.dropoffName || dropoff?.name || 'Destination'
                  }
                  destinationCoords={mapRouteDestination}
                  userLocation={
                    assignedDriverLive
                      ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                      : userLocation
                  }
                  steps={routeMetrics.steps}
                  routeSource={routeMetrics.source}
                  autoStartSignal={activeRideNavSignal}
                  autoStartActive={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                  persistentHud={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                  suppressAutoStartSpeech={Boolean(isRidePickupPhase || isRideDropoffPhase)}
                  disableAutoArrivalEnd={Boolean(activeRide)}
                  allowAutoVoice={true}
                  onArrived={activeRide ? undefined : (dest) => setArrivalCongratulation(dest)}
                  onCancelRide={activeRide ? () => void handleCancelActiveRide() : undefined}
                  actionBusy={cancelBusy}
                  onNavigationStateChange={setVoiceNavActive}
                />
              </div>
            )}
        </div>
      </div>

      {/* Sticky Mobile Ride Bar: 1-Tap Cancel available at ANY point + Call Driver once assigned */}
      {activeRide && (
        <div
          className={`sm:hidden sticky bottom-0 left-0 right-0 z-40 backdrop-blur-md border-t-2 px-4 py-3 shadow-[0_-4px_16px_rgba(15,23,42,0.12)] flex items-center justify-between gap-2.5 ${
            driverNearbyBannerActive && isRidePickupPhase
              ? 'bg-amber-50/95 border-amber-400'
              : isRideDropoffPhase
                ? 'bg-emerald-50/95 border-emerald-400'
                : 'bg-white/95 border-blue-200'
          }`}
        >
          <div className="min-w-0 flex-1">
            <div
              className={`text-[10px] font-extrabold uppercase tracking-wider truncate ${
                driverNearbyBannerActive && isRidePickupPhase
                  ? 'text-amber-800'
                  : isRideDropoffPhase
                    ? 'text-emerald-700'
                    : 'text-blue-700'
              }`}
            >
              {isRideWaitingForDriver
                ? 'Requesting Driver'
                : isRidePickupPhase
                  ? driverNearbyBannerActive || approachingMetrics?.etaMins === 0
                    ? 'Driver Nearby · 0m ETA'
                    : driverAcceptedFlashRideId === activeRide.id
                      ? `Driver Accepted · ETA ${approachingMetrics?.etaMins ?? 2}m`
                      : `Waiting for Arrival · ETA ${approachingMetrics?.etaMins ?? 2}m`
                  : isRidePickedUpAwaitingNav
                    ? 'Pickup Confirmed · Route Active'
                    : 'Trip In Progress · Active'}
            </div>
            <div className="text-xs font-extrabold text-blue-950 truncate">
              {isRideDropoffPhase
                ? `→ ${activeRide.dropoffName}`
                : `${activeRide.pickupName} → ${activeRide.dropoffName}`}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!isRideWaitingForDriver && activeRide.driverPhone && (
              <a
                href={`tel:${activeRide.driverPhone.replace(/\s+/g, '')}`}
                className="min-h-[44px] px-3 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1 shadow-sm"
                aria-label="Call Driver"
              >
                <Phone className="w-4 h-4 shrink-0" />
                <span>Call</span>
              </a>
            )}
            <button
              type="button"
              disabled={cancelBusy}
              onClick={() => void handleCancelActiveRide()}
              className="min-h-[44px] px-3.5 rounded-xl bg-red-600 hover:bg-red-700 active:bg-red-800 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 shadow-sm touch-manipulation cursor-pointer disabled:opacity-60"
            >
              <XCircle className="w-4 h-4 shrink-0" />
              <span>{cancelBusy ? 'Cancelling...' : 'Cancel Ride'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
