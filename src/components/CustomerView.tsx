import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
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
  CheckCircle2,
  Clock,
  Crosshair,
  Navigation,
  Volume2,
  X,
} from 'lucide-react';
import { RealIcon } from './RealIcon';
import {
  DEFAULT_DRIVER_PHOTO,
  NAKONDE_CENTER,
  NAKONDE_PLACES,
  RIDE_CATEGORIES,
  applyPromoDiscount,
  calculateNakondeFare,
  computeDriverMatchScore,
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
  parseIncomingPageLocationCommand,
  reverseGeocodeCoords,
  startWhatsAppStylePhoneGps,
} from '../utils/phoneLocation';
import {
  allocateNearestDriverByTravelTime,
  computeDriverOrientationAlignment,
  isApprovedAvailableDriver,
  type DriverProximityMatch,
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
  buildAcceptDispatchTransition,
  buildPickupConfirmedTransition,
  buildPickupEnRouteTransition,
  formatDriverArrivalCountdownMessage,
  getDispatchRideState,
  triggerPassengerBrowserNotification,
} from '../utils/rideDispatchController';
import { useResolvedMapCartography } from '../hooks/useMapCartography';
import { computeEmbeddedRoadRoute, type MapRouteObjectRef } from '../utils/embeddedRoadRouter';
import {
  RIDE_SESSION_CANCELLED_EVENT,
  clearCustomerRideSessionStorage,
  getStoredCustomerRideId,
  isRidePermanentlyCancelled,
  markRidePermanentlyCancelled,
} from '../utils/rideSessionGuard';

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

const DRIVER_OFFER_COUNTDOWN_MS = 60_000; // 1-minute countdown per approved driver before switching to next nearest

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
  const [rideActionBusy, setRideActionBusy] = useState(false);
  const activeRideIdRef = useRef<string | null>(null);
  const cancelledRideIdsRef = useRef<Set<string>>(new Set());
  const spokenAcceptedRideIdsRef = useRef<Map<string, number>>(new Map());
  const [customerNavStartSignal, setCustomerNavStartSignal] = useState(0);
  const [customerNavEndSignal, setCustomerNavEndSignal] = useState(0);
  const [arrivalCongratulation, setArrivalCongratulation] = useState<string | null>(null);
  const [rideAcceptedNotice, setRideAcceptedNotice] = useState<string | null>(null);
  const stopGpsWatchRef = useRef<(() => void) | null>(null);
  const latestPhoneFixRef = useRef<PhoneLocationFix | null>(null);
  const lastCustomerMoveMsRef = useRef<number>(0);
  const customerRotationDegRef = useRef<number | null>(null);
  const localCustomerGpsTimestampRef = useRef<number>(0);
  const lastCustomerStreamPublishMsRef = useRef<number>(0);
  const lastRidePickupSyncMsRef = useRef<number>(0);
  const lastRidePickupSyncCoordsRef = useRef<LatLngLiteral | null>(null);
  const userRef = useRef<User | null>(user);
  const livePickupSyncedRef = useRef(false);
  const activeRideRef = useRef<RideRecord | null>(null);
  const prevRideStatusRef = useRef<string | null>(null);
  const liveOnlineDriversRef = useRef<DriverPublic[]>([]);
  const freeStationaryDriversRef = useRef<DriverPublic[]>([]);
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
  const [onlineDriversLoaded, setOnlineDriversLoaded] = useState(false);
  const [trackedActiveRideId, setTrackedActiveRideId] = useState<string | null>(null);
  const trackedActiveRideIdRef = useRef<string | null>(null);
  const customerMapSectionRef = useRef<HTMLDivElement | null>(null);
  const [activeRide, setActiveRide] = useState<RideRecord | null>(null);
  const [requestBusy, setRequestBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Rating State (used for both completed trips and post-cancel driver rating notice)
  const [selectedRating, setSelectedRating] = useState<number>(5);
  const [ratingComment, setRatingComment] = useState('');
  const [ratingSubmitting, setRatingSubmitting] = useState(false);
  const [cancelledRideToRate, setCancelledRideToRate] = useState<{
    id: string;
    driverId: string;
    driverName: string;
    driverPhoto: string;
    driverCar: string;
    driverPlate: string;
    driverVehicleType?: VehicleType;
    pickupName: string;
    dropoffName: string;
    priceZmw: number;
    distanceKm: number;
  } | null>(null);

  // Refresh clock every 1s while ringing a driver (or every 30s otherwise) for live countdown & Peak Hours
  useEffect(() => {
    const intervalMs = activeRide?.status === 'offered' ? 1000 : 30000;
    const t = window.setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [activeRide?.status]);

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
  }, [user, activeRide?.id]);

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

  // Keep activeRideRef & trackedActiveRideIdRef in sync for continuous GPS movement callback
  useEffect(() => {
    activeRideRef.current = activeRide;
  }, [activeRide]);

  useEffect(() => {
    trackedActiveRideIdRef.current = trackedActiveRideId;
  }, [trackedActiveRideId]);

  // Restore last active ride ID from sessionStorage on reload — skipping any permanently cancelled ride
  useEffect(() => {
    if (!user) {
      setTrackedActiveRideId(null);
      return;
    }
    const saved = getStoredCustomerRideId(user.uid);
    setTrackedActiveRideId(saved);
  }, [user]);

  // Listen for cross-component/tab permanent ride cancellations so cancelled sessions terminate immediately
  useEffect(() => {
    const onRideCancelled = (event: Event) => {
      const detail = (event as CustomEvent<{ rideId?: string | null }>).detail;
      const cancelledId = detail?.rideId;
      if (!cancelledId) return;
      cancelledRideIdsRef.current.add(cancelledId);
      spokenAcceptedRideIdsRef.current.delete(cancelledId);
      if (
        activeRideIdRef.current === cancelledId ||
        trackedActiveRideIdRef.current === cancelledId
      ) {
        activeRideIdRef.current = null;
        trackedActiveRideIdRef.current = null;
        prevRideStatusRef.current = null;
        setTrackedActiveRideId(null);
        setActiveRide((prev) => (prev?.id === cancelledId ? null : prev));
        clearCustomerRideSessionStorage(userRef.current?.uid);
        stopVoiceNavigation();
        setVoiceNavActive(false);
        setRideAcceptedNotice(null);
      }
    };
    window.addEventListener(RIDE_SESSION_CANCELLED_EVENT, onRideCancelled);
    return () => window.removeEventListener(RIDE_SESSION_CANCELLED_EVENT, onRideCancelled);
  }, []);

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

        // Stream live moving customer pickup coordinates to active ride so Driver & Admin see exact live position
        const currentRide = activeRideRef.current;
        if (
          signedInUser &&
          currentRide &&
          ['searching', 'offered', 'accepted', 'arriving'].includes(currentRide.status)
        ) {
          const prevSynced = lastRidePickupSyncCoordsRef.current;
          const movedFromRideMeters = prevSynced
            ? haversineKm(prevSynced, coords) * 1000
            : haversineKm(
                { lat: currentRide.pickupLat, lng: currentRide.pickupLng },
                coords
              ) * 1000;
          if (
            (isUserClick && isInitialLock) ||
            (nowMs - lastRidePickupSyncMsRef.current >= 4000 && movedFromRideMeters >= 10)
          ) {
            lastRidePickupSyncMsRef.current = nowMs;
            lastRidePickupSyncCoordsRef.current = coords;
            updateDoc(doc(db, 'rides', currentRide.id), {
              pickupLat: Number(fix.lat.toFixed(6)),
              pickupLng: Number(fix.lng.toFixed(6)),
              updatedAt: serverTimestamp(),
            }).catch(() => {
              // Non-fatal transient sync skip
            });
          }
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
        if (!activeRideRef.current && (livePickupSyncedRef.current || isInitialLock)) {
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
      setOnlineDriversLoaded(false);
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
        setOnlineDriversLoaded(true);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'drivers_public')
    );
    return unsub;
  }, [user]);

  const clearTrackedRideSession = useCallback(
    (uid?: string) => {
      setTrackedActiveRideId(null);
      trackedActiveRideIdRef.current = null;
      const targetUid = uid || userRef.current?.uid;
      if (targetUid) {
        clearCustomerRideSessionStorage(targetUid);
      }
    },
    []
  );

  // Sweeps any lingering pending/searching/offered/accepted/arriving rides owned by this customer
  // so cancelling a trip or starting a brand-new booking NEVER resurrects an old ride.
  const terminateAllStaleCustomerRides = useCallback(
    async (uid: string, excludeRideId?: string) => {
      try {
        const snap = await getDocs(
          query(collection(db, 'rides'), where('customerId', '==', uid), limit(30))
        );
        const staleStatuses = new Set(['pending', 'searching', 'offered', 'accepted', 'arriving']);
        const tasks: Promise<unknown>[] = [];
        for (const docSnap of snap.docs) {
          if (excludeRideId && docSnap.id === excludeRideId) continue;
          const data = docSnap.data() as Partial<RideRecord>;
          if (!data.status || !staleStatuses.has(data.status)) continue;
          cancelledRideIdsRef.current.add(docSnap.id);
          spokenAcceptedRideIdsRef.current.delete(docSnap.id);
          markRidePermanentlyCancelled(docSnap.id, uid);
          const isUnaccepted =
            !data.driverId && ['pending', 'searching', 'offered'].includes(data.status);
          tasks.push(
            updateDoc(doc(db, 'rides', docSnap.id), {
              status: 'cancelled',
              currentOfferDriverId: '',
              offerExpiresAt: 0,
              notificationSent: true,
              updatedAt: serverTimestamp(),
            }).catch(async () => {
              if (isUnaccepted) {
                try {
                  await deleteDoc(doc(db, 'rides', docSnap.id));
                } catch {
                  // Ignore already-deleted or closed docs
                }
              }
            })
          );
        }
        if (tasks.length > 0) {
          await Promise.allSettled(tasks);
        }
      } catch {
        // Non-fatal: local persistent cancellation guard still protects the UI
      }
    },
    []
  );

  // Direct authoritative listener on the currently booked/tracked ride document so new bookings
  // never get dropped by Firestore list query limits or sorting latency, while cancelled rides
  // are immediately and permanently terminated.
  useEffect(() => {
    if (!user || !trackedActiveRideId) return;
    if (
      cancelledRideIdsRef.current.has(trackedActiveRideId) ||
      isRidePermanentlyCancelled(trackedActiveRideId, user.uid)
    ) {
      clearTrackedRideSession(user.uid);
      if (activeRideIdRef.current === trackedActiveRideId) {
        activeRideIdRef.current = null;
        prevRideStatusRef.current = null;
        setActiveRide(null);
      }
      return;
    }

    const rideDocRef = doc(db, 'rides', trackedActiveRideId);
    const activeStatuses = new Set(['searching', 'offered', 'accepted', 'arriving', 'in_progress']);
    const unsub = onSnapshot(
      rideDocRef,
      (snap) => {
        if (!snap.exists()) {
          const prevId = activeRideIdRef.current;
          markRidePermanentlyCancelled(trackedActiveRideId, user.uid);
          clearTrackedRideSession(user.uid);
          if (prevId === trackedActiveRideId) {
            activeRideIdRef.current = null;
            prevRideStatusRef.current = null;
            setActiveRide(null);
            stopVoiceNavigation();
            setVoiceNavActive(false);
            setCustomerNavEndSignal((prev) => prev + 1);
            setRideAcceptedNotice(null);
            setDropoff(null);
            setRouteMetrics(null);
            setArrivalCongratulation(null);
            onReturnHome?.();
          }
          return;
        }
        const ride: RideRecord = {
          id: snap.id,
          ...(snap.data() as Omit<RideRecord, 'id'>),
        };
        const isCancelledLocally =
          cancelledRideIdsRef.current.has(ride.id) || isRidePermanentlyCancelled(ride.id, user.uid);

        if (activeStatuses.has(ride.status) && !isCancelledLocally) {
          activeRideIdRef.current = ride.id;
          setActiveRide(ride);
        } else {
          if (ride.status === 'cancelled') {
            cancelledRideIdsRef.current.add(ride.id);
            markRidePermanentlyCancelled(ride.id, user.uid);
          }
          const prevId = activeRideIdRef.current;
          clearTrackedRideSession(user.uid);
          if (prevId === ride.id) {
            activeRideIdRef.current = null;
            prevRideStatusRef.current = null;
            spokenAcceptedRideIdsRef.current.delete(ride.id);
            setActiveRide(null);
            stopVoiceNavigation();
            setVoiceNavActive(false);
            setCustomerNavEndSignal((prev) => prev + 1);
            setRouteMetrics(null);
            setArrivalCongratulation(null);
            setRideAcceptedNotice(null);
            if (ride.status === 'cancelled' && !ride.driverId) {
              // Driver denied & permanently cancelled the unaccepted ride — stay on booking map cleanly
              setBoundaryNotice(
                'Ride request was declined by the driver and permanently cancelled. You can book a new ride anytime.'
              );
            } else {
              setDropoff(null);
              if (ride.status === 'completed') {
                speakNavigationEnd(ride.dropoffName, true, true);
              }
              onReturnHome?.();
            }
          }
        }
      },
      () => {
        // Non-fatal; fallback list listener stays active
      }
    );
    return unsub;
  }, [user, trackedActiveRideId, clearTrackedRideSession, onReturnHome]);

  // Listen to customer's latest active ride (client-sorted to avoid composite index dependency)
  useEffect(() => {
    if (!user) {
      setActiveRide(null);
      return;
    }
    const q = query(
      collection(db, 'rides'),
      where('customerId', '==', user.uid),
      limit(200)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const sorted = snap.empty
          ? []
          : snap.docs
              .map((docSnap) => ({
                id: docSnap.id,
                ...(docSnap.data() as Omit<RideRecord, 'id'>),
              }))
              .sort((a, b) => {
                const aTs =
                  typeof (a.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                    ? (a.createdAt as { toMillis: () => number }).toMillis()
                    : a.createdAt === null
                      ? Date.now() + 60_000
                      : a.offerExpiresAt || 0;
                const bTs =
                  typeof (b.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                    ? (b.createdAt as { toMillis: () => number }).toMillis()
                    : b.createdAt === null
                      ? Date.now() + 60_000
                      : b.offerExpiresAt || 0;
                return bTs - aTs;
              });

        const activeStatuses = new Set(['searching', 'offered', 'accepted', 'arriving', 'in_progress']);
        const latestActive = sorted.find(
          (ride) =>
            activeStatuses.has(ride.status) &&
            !cancelledRideIdsRef.current.has(ride.id) &&
            !isRidePermanentlyCancelled(ride.id, user.uid)
        );

        const prevId = activeRideIdRef.current;
        if (latestActive) {
          activeRideIdRef.current = latestActive.id;
          setActiveRide(latestActive);
          if (trackedActiveRideIdRef.current !== latestActive.id) {
            trackedActiveRideIdRef.current = latestActive.id;
            setTrackedActiveRideId(latestActive.id);
            try {
              window.sessionStorage.setItem(
                `bexpress_customer_active_ride_${user.uid}`,
                latestActive.id
              );
            } catch {
              // Non-fatal
            }
          }
        } else {
          // If a directly-tracked NON-CANCELLED ride is still being observed by its dedicated doc listener
          // and is NOT present in this list snapshot yet, defer to the direct doc listener.
          const trackedId = trackedActiveRideIdRef.current;
          if (
            trackedId &&
            !cancelledRideIdsRef.current.has(trackedId) &&
            !isRidePermanentlyCancelled(trackedId, user.uid) &&
            !sorted.some((r) => r.id === trackedId)
          ) {
            return;
          }
          setActiveRide(null);
          clearTrackedRideSession(user.uid);
          if (prevId) {
            activeRideIdRef.current = null;
            prevRideStatusRef.current = null;
            spokenAcceptedRideIdsRef.current.delete(prevId);
            const endedRide = sorted.find((r) => r.id === prevId);
            if (endedRide?.status === 'cancelled') {
              cancelledRideIdsRef.current.add(prevId);
              markRidePermanentlyCancelled(prevId, user.uid);
            }
            stopVoiceNavigation();
            setVoiceNavActive(false);
            setCustomerNavEndSignal((prev) => prev + 1);
            setRouteMetrics(null);
            setArrivalCongratulation(null);
            setRideAcceptedNotice(null);
            setCancelledRideToRate(null);
            if (endedRide?.status === 'cancelled' && !endedRide.driverId) {
              setBoundaryNotice(
                'Ride request was declined by the driver and permanently cancelled. You can book a new ride anytime.'
              );
            } else {
              setDropoff(null);
              if (endedRide?.status === 'completed') {
                speakNavigationEnd(endedRide.dropoffName, true, true);
              }
              onReturnHome?.();
            }
          }
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'rides')
    );
    return unsub;
  }, [user, onReturnHome, clearTrackedRideSession]);

  // Automatically react on Customer interface when Motorbike/Car/Truck accepts, picks up, OR reaches destination!
  useEffect(() => {
    const currentStatus = activeRide?.status ?? null;
    const prevStatus = prevRideStatusRef.current;
    prevRideStatusRef.current = currentStatus;

    if (!activeRide || !currentStatus) {
      setRideAcceptedNotice(null);
      return;
    }

    const vehicleLabel =
      activeRide.driverVehicleType === 'truck'
        ? 'ride truck'
        : activeRide.driverVehicleType === 'motorcycle'
          ? 'motorbike'
          : 'taxi car';

    const customMapObjects: MapRouteObjectRef[] = [
      ...(Array.isArray(cartography?.buildings)
        ? cartography.buildings.map((b) => ({ name: b?.name, lat: b?.lat, lng: b?.lng }))
        : []),
      ...(Array.isArray(cartography?.places)
        ? cartography.places.map((p) => ({ name: p?.name, lat: p?.lat, lng: p?.lng }))
        : []),
    ];

    // 0. Driver accepted or started pickup navigation ('accepted' | 'arriving'):
    //    Calculate exact drive time & trigger the voiceover:
    //    "Driver accepted your request, arriving in [X] minutes."
    if (currentStatus === 'accepted' || currentStatus === 'arriving') {
      const driverPos =
        liveOnlineDriversRef.current.find((d) => d.uid === activeRide.driverId) ||
        onlineDrivers.find((d) => d.uid === activeRide.driverId);
      const roadEstimate = driverPos
        ? computeEmbeddedRoadRoute(
            { lat: driverPos?.lat, lng: driverPos?.lng },
            { lat: activeRide?.pickupLat, lng: activeRide?.pickupLng },
            cartography?.roads ?? [],
            {
              vehicleType: activeRide?.driverVehicleType || driverPos?.vehicleType || 'car',
              destinationName: activeRide?.pickupName || 'Pickup Location',
              mapObjects: customMapObjects,
            }
          )
        : null;
      const driverReportedEta =
        typeof activeRide?.pickupEtaMins === 'number' &&
        Number.isFinite(activeRide.pickupEtaMins) &&
        activeRide.pickupEtaMins > 0
          ? Math.max(1, Math.round(activeRide.pickupEtaMins))
          : null;
      const driverReportedDist =
        typeof activeRide?.pickupDistanceKm === 'number' &&
        Number.isFinite(activeRide.pickupDistanceKm) &&
        activeRide.pickupDistanceKm >= 0
          ? activeRide.pickupDistanceKm
          : null;
      const etaMins =
        driverReportedEta ??
        Math.max(1, Math.round(roadEstimate?.durationMins ?? 2));
      const distKm = driverReportedDist ?? roadEstimate?.distanceKm;

      if (prevStatus !== currentStatus || !routeMetrics) {
        if (roadEstimate || driverReportedEta !== null) {
          setRouteMetrics({
            distanceKm: distKm ?? 0,
            durationMins: etaMins,
            source: roadEstimate?.snappedToEmbeddedNetwork ? 'google_routes' : 'direct_estimate',
            steps: roadEstimate?.steps ?? [],
          });
        }
      }

      const driverLabel = activeRide?.driverName || 'Your driver';
      const transition =
        currentStatus === 'arriving'
          ? buildPickupEnRouteTransition({
              driverName: driverLabel,
              pickupName: activeRide?.pickupName || 'Pickup Location',
              etaMins,
              distanceKm: distKm,
            })
          : buildAcceptDispatchTransition({
              driverName: driverLabel,
              pickupName: activeRide?.pickupName || 'Pickup Location',
              etaMins,
            });
      setRideAcceptedNotice(transition.passengerNotification.body);
      setVoiceNavActive(true);

      const lastSpokenEta = spokenAcceptedRideIdsRef.current.get(activeRide.id);
      const justAcceptedNow =
        prevStatus !== 'accepted' && prevStatus !== 'arriving' && prevStatus !== null;
      const neverSpokenForThisRide = lastSpokenEta === undefined;
      const driverUpdatedEta =
        lastSpokenEta !== undefined &&
        driverReportedEta !== null &&
        driverReportedEta !== lastSpokenEta;

      if (justAcceptedNow || neverSpokenForThisRide || driverUpdatedEta) {
        spokenAcceptedRideIdsRef.current.set(activeRide.id, etaMins);
        setCustomerNavStartSignal((prev) => prev + 1);
        triggerPassengerBrowserNotification(
          transition.passengerNotification,
          `bexpress-accepted-${activeRide.id}-${etaMins}`,
          activeRide.driverPhoto || undefined
        );
        speakApproachingDriver(vehicleLabel, driverLabel, etaMins, true);
        if (justAcceptedNow) {
          window.setTimeout(() => {
            customerMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 240);
        }
      }
    }

    // 1. Driver confirmed pickup -> transition to "En Route to Destination" & enable GREEN drop-off navigation!
    if (
      currentStatus === 'in_progress' &&
      prevStatus !== 'in_progress'
    ) {
      const driverPosNow =
        liveOnlineDriversRef.current.find((d) => d.uid === activeRide.driverId) ||
        onlineDrivers.find((d) => d.uid === activeRide.driverId);
      const destOrigin = driverPosNow
        ? { lat: driverPosNow.lat, lng: driverPosNow.lng }
        : { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
      const destRoad = computeEmbeddedRoadRoute(
        destOrigin,
        { lat: activeRide.dropoffLat, lng: activeRide.dropoffLng },
        cartography.roads,
        {
          vehicleType: activeRide.driverVehicleType || driverPosNow?.vehicleType || 'car',
          destinationName: activeRide.dropoffName,
          mapObjects: customMapObjects,
        }
      );
      setRouteMetrics({
        distanceKm: destRoad.distanceKm,
        durationMins: destRoad.durationMins,
        source: destRoad.snappedToEmbeddedNetwork ? 'google_routes' : 'direct_estimate',
        steps: destRoad.steps,
      });
      const pickupTransition = buildPickupConfirmedTransition({
        driverName: activeRide.driverName || 'Your driver',
        dropoffName: activeRide.dropoffName,
      });
      setRideAcceptedNotice(pickupTransition.passengerNotification.body);
      setVoiceNavActive(pickupTransition.navigationEnabled);
      setArrivalCongratulation(null);
      setCustomerNavStartSignal((prev) => prev + 1);
      if (prevStatus !== null) {
        triggerPassengerBrowserNotification(
          pickupTransition.passengerNotification,
          `bexpress-destination-${activeRide.id}`,
          activeRide.driverPhoto || undefined
        );
        speakPickupStarted(vehicleLabel, activeRide.dropoffName, destRoad.steps[0], true);
        window.setTimeout(() => {
          customerMapSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 240);
      }
    }

    // 2. Customer reached destination -> play celebratory Congratulations Arrival Song + Voice Note & show banner!
    if (
      currentStatus === 'completed' &&
      prevStatus !== null &&
      prevStatus !== 'completed'
    ) {
      setRideAcceptedNotice(null);
      setVoiceNavActive(false);
      setCustomerNavEndSignal((prev) => prev + 1);
      setArrivalCongratulation(activeRide.dropoffName);
      speakNavigationEnd(activeRide.dropoffName, true, true);
    }
  }, [activeRide, onlineDrivers, routeMetrics?.steps, cartography.roads]);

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

  useEffect(() => {
    liveOnlineDriversRef.current = liveOnlineDrivers;
  }, [liveOnlineDrivers]);

  // Strictly Admin-approved, online, active-subscription, non-busy drivers
  // enriched with their freshest live GPS + orientation/rotation stream
  const freeStationaryDrivers = useMemo(() => {
    const now = Date.now();
    return liveOnlineDrivers.filter((d) => isApprovedAvailableDriver(d, now));
  }, [liveOnlineDrivers]);

  useEffect(() => {
    freeStationaryDriversRef.current = freeStationaryDrivers;
  }, [freeStationaryDrivers]);

  const [proximityAllocation, setProximityAllocation] = useState<ProximityAllocationResult | null>(
    null
  );
  const [proximityLoading, setProximityLoading] = useState(false);

  const proximityTarget = useMemo<LatLngLiteral | null>(() => {
    if (activeRide) {
      return { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    }
    if (pickup) {
      return { lat: pickup.lat, lng: pickup.lng };
    }
    return userLocation;
  }, [activeRide, pickup, userLocation]);

  const proximityRequestedVehicleType = useMemo<RequestedVehicleType>(() => {
    if (activeRide) {
      return activeRide.requestedVehicleType || 'any';
    }
    const meta = getRideCategoryMeta(rideCategory);
    if (!appConfig.motorcyclesEnabled && meta.vehicleType === 'motorcycle') return 'car';
    if (!trucksEnabled && meta.vehicleType === 'truck') return 'car';
    return meta.vehicleType;
  }, [activeRide, rideCategory, appConfig.motorcyclesEnabled, trucksEnabled]);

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

  const travelTimeByDriverId = useMemo(() => {
    const map = new Map<string, DriverProximityMatch>();
    if (!proximityAllocation) return map;
    for (const entry of proximityAllocation.rankedDrivers) {
      map.set(entry.driver.uid, entry);
    }
    return map;
  }, [proximityAllocation]);

  // Nearest-Neighbor + Orientation/Rotation Dispatch Algorithm:
  // Ranks approved, online, available drivers by shortest live distance combined with live vehicle
  // orientation & rotation bearing alignment toward the customer's live pickup coordinates.
  const rankEligibleDrivers = useCallback(
    (
      pickupPoint: LatLngLiteral,
      reqType: RequestedVehicleType,
      excludeIds: Set<string>,
      selfUid?: string,
      maxDrivers = 5
    ) => {
      const now = Date.now();
      const basePool = freeStationaryDriversRef.current.filter((d) => {
        if (!isApprovedAvailableDriver(d, now)) return false;
        const drvType: VehicleType = d.vehicleType || 'car';
        if (reqType !== 'any' && drvType !== reqType) return false;
        return true;
      });

      const nonSelfPool = selfUid ? basePool.filter((d) => d.uid !== selfUid) : basePool;
      const poolToRank = nonSelfPool.length > 0 ? nonSelfPool : basePool;

      const matrixMatchesPickup = Boolean(
        proximityTarget && haversineKm(proximityTarget, pickupPoint) <= 0.05
      );

      const topNearestPool = poolToRank
        .map((d) => {
          const straightKm = haversineKm(pickupPoint, { lat: d.lat, lng: d.lng });
          const matrixMatch = matrixMatchesPickup ? travelTimeByDriverId.get(d.uid) : undefined;
          const alignment = computeDriverOrientationAlignment(pickupPoint, d);
          const distanceMeters = matrixMatch
            ? matrixMatch.distanceMeters
            : Math.round(straightKm * 1240);
          const effectiveDistanceMeters = distanceMeters + alignment.orientationPenaltyMeters;
          const distKm = matrixMatch ? matrixMatch.distanceKm : Number(straightKm.toFixed(3));
          const baseDurationSeconds = matrixMatch
            ? matrixMatch.durationSeconds
            : Math.max(30, Math.round(((straightKm * 1.24) / 30) * 3600));
          const durationSeconds = baseDurationSeconds + alignment.orientationPenaltySeconds;
          const etaMinutes = Math.max(1, Math.round(durationSeconds / 60));
          const score = computeDriverMatchScore(distKm, d.ratingAvg || 5, d.ratingCount || 0);
          return {
            driver: d,
            straightKm,
            distanceMeters,
            effectiveDistanceMeters,
            distKm,
            durationSeconds,
            etaMinutes,
            orientationDeltaDeg: alignment.orientationDeltaDeg,
            isHeadingTowardPickup: alignment.isHeadingTowardPickup,
            score,
            matrixSource: matrixMatch?.source ?? ('estimated' as const),
          };
        })
        .sort((a, b) => {
          // Nearest-Neighbor weighted by vehicle orientation/rotation alignment toward the passenger
          if (a.effectiveDistanceMeters !== b.effectiveDistanceMeters) {
            return a.effectiveDistanceMeters - b.effectiveDistanceMeters;
          }
          if (a.distanceMeters !== b.distanceMeters) {
            return a.distanceMeters - b.distanceMeters;
          }
          if (a.straightKm !== b.straightKm) {
            return a.straightKm - b.straightKm;
          }
          return a.durationSeconds - b.durationSeconds;
        })
        .slice(0, Math.max(1, Math.min(5, maxDrivers)));

      return topNearestPool.filter((entry) => !excludeIds.has(entry.driver.uid));
    },
    [proximityTarget, travelTimeByDriverId]
  );

  const rankEligibleDriversRef = useRef(rankEligibleDrivers);
  useEffect(() => {
    rankEligibleDriversRef.current = rankEligibleDrivers;
  }, [rankEligibleDrivers]);

  // Immediate failover check ONLY when the currently-offered driver actually goes offline or becomes busy
  // (never bounce just because the driver moved / GPS jittered while deciding!)
  const activeOfferDriverAvailable = useMemo(() => {
    if (!onlineDriversLoaded) return true;
    if (!activeRide || activeRide.status !== 'offered' || !activeRide.currentOfferDriverId) {
      return true;
    }
    return onlineDrivers.some(
      (d) => d.uid === activeRide.currentOfferDriverId && d.isOnline && !d.isBusy
    );
  }, [onlineDriversLoaded, activeRide, onlineDrivers]);

  // Strict One-Shot 1-to-5 nearest approved online driver switcher:
  // Offers each eligible nearest driver AT MOST ONCE (never resets offeredDriverIds to re-ring
  // or spam the same driver over and over). Stops immediately on accept, deny, or cancel.
  useEffect(() => {
    if (!user || !activeRide) return;
    if (activeRide.driverId) return;
    if (activeRide.status !== 'offered' && activeRide.status !== 'searching') return;
    if (cancelledRideIdsRef.current.has(activeRide.id)) return;

    const rideId = activeRide.id;
    const pickupPoint = { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    const reqType: RequestedVehicleType = activeRide.requestedVehicleType || 'any';
    const currentOfferedIds = Array.isArray(activeRide.offeredDriverIds)
      ? activeRide.offeredDriverIds.filter((id): id is string => typeof id === 'string')
      : [];
    const alreadyNotifiedIds = new Set<string>([
      ...currentOfferedIds,
      ...(Array.isArray(activeRide.notifiedDriverIds)
        ? activeRide.notifiedDriverIds.filter((id): id is string => typeof id === 'string')
        : []),
    ]);
    let cancelledEffect = false;

    const dispatchNext = async () => {
      // Never re-offer or update a ride that was already cancelled, accepted, or cleared
      if (
        cancelledEffect ||
        cancelledRideIdsRef.current.has(rideId) ||
        activeRideIdRef.current !== rideId ||
        (activeRideRef.current &&
          activeRideRef.current.status !== 'offered' &&
          activeRideRef.current.status !== 'searching')
      ) {
        return;
      }
      const now = Date.now();
      let candidates = rankEligibleDriversRef.current(
        pickupPoint,
        reqType,
        alreadyNotifiedIds,
        user.uid,
        5
      );
      if (candidates.length === 0 && reqType !== 'any') {
        candidates = rankEligibleDriversRef.current(
          pickupPoint,
          'any',
          alreadyNotifiedIds,
          user.uid,
          5
        );
      }

      if (
        cancelledEffect ||
        cancelledRideIdsRef.current.has(rideId) ||
        activeRideIdRef.current !== rideId
      ) {
        return;
      }

      const rideRef = doc(db, 'rides', rideId);
      if (candidates.length === 0) {
        // No untried driver left right now — NEVER re-ring previously notified drivers in a loop.
        // Wait quietly in 'searching' until a new online driver joins or the customer cancels.
        if (activeRide.status === 'offered' || activeRide.currentOfferDriverId) {
          try {
            await updateDoc(rideRef, {
              status: 'searching',
              currentOfferDriverId: '',
              offerExpiresAt: 0,
              offeredDriverIds: currentOfferedIds.slice(0, 20),
              notificationSent: true,
              updatedAt: serverTimestamp(),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message.toLowerCase() : '';
            if (!msg.includes('permission') && !msg.includes('not-found')) {
              console.warn('Ride searching fallback skipped:', err);
            }
          }
        }
        return;
      }

      const nextDriver = candidates[0].driver;
      if (alreadyNotifiedIds.has(nextDriver.uid)) {
        return;
      }
      try {
        await updateDoc(rideRef, {
          status: 'offered',
          currentOfferDriverId: nextDriver.uid,
          offerExpiresAt: now + DRIVER_OFFER_COUNTDOWN_MS,
          offeredDriverIds: [...currentOfferedIds, nextDriver.uid].slice(0, 20),
          notificationSent: false,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!msg.includes('permission') && !msg.includes('not-found')) {
          console.warn('Ride offer switch skipped:', err);
        }
      }
    };

    if (activeRide.status === 'searching') {
      let untriedNow = rankEligibleDriversRef.current(
        pickupPoint,
        reqType,
        alreadyNotifiedIds,
        user.uid,
        5
      );
      if (untriedNow.length === 0 && reqType !== 'any') {
        untriedNow = rankEligibleDriversRef.current(
          pickupPoint,
          'any',
          alreadyNotifiedIds,
          user.uid,
          5
        );
      }
      if (untriedNow.length > 0) {
        void dispatchNext();
      }
      return () => {
        cancelledEffect = true;
      };
    }

    // While 'offered': if the ringing driver goes offline or becomes busy on another ride,
    // wait 2s to confirm it isn't a brief snapshot flicker before switching to the next untried driver.
    if (activeRide.currentOfferDriverId && !activeOfferDriverAvailable) {
      const failoverTimer = window.setTimeout(() => {
        void dispatchNext();
      }, 2000);
      return () => {
        cancelledEffect = true;
        window.clearTimeout(failoverTimer);
      };
    }

    // Wait until the 1-minute (60s) countdown expires, then try the next untried driver (never looping)
    const remainingMs = Math.max(0, activeRide.offerExpiresAt - Date.now());
    const timer = window.setTimeout(() => {
      void dispatchNext();
    }, remainingMs + 250);

    return () => {
      cancelledEffect = true;
      window.clearTimeout(timer);
    };
  }, [
    user,
    activeRide?.id,
    activeRide?.status,
    activeRide?.currentOfferDriverId,
    activeRide?.offerExpiresAt,
    activeRide?.requestedVehicleType,
    activeOfferDriverAvailable,
    freeStationaryDrivers.length,
  ]);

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

  const handleRequestRide = async () => {
    setActionError(null);
    unlockVoiceNavigationAudio();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!pickup || !dropoff || !estimatedMetrics) {
      setActionError('Please select a pickup location and a destination on the Nakonde Map.');
      return;
    }

    const activeCatMeta = getRideCategoryMeta(rideCategory);
    const motoDisabled = !appConfig.motorcyclesEnabled && activeCatMeta.vehicleType === 'motorcycle';
    const truckDisabled = !trucksEnabled && activeCatMeta.vehicleType === 'truck';
    const effectiveChoice: RequestedVehicleType =
      motoDisabled || truckDisabled ? 'car' : activeCatMeta.vehicleType;
    const effectiveCategory: RideCategory =
      motoDisabled || truckDisabled ? 'car_economy' : rideCategory;

    const now = Date.now();
    setRequestBusy(true);

    // Clean state machine reset BEFORE initiating a new booking:
    // Clear all cached/stale session keys and sweep-cancel any orphaned rides for this customer
    // so initiating a new booking NEVER loops back a previously cancelled ride.
    activeRideIdRef.current = null;
    prevRideStatusRef.current = null;
    clearTrackedRideSession(user.uid);
    stopVoiceNavigation();
    setVoiceNavActive(false);
    setRideAcceptedNotice(null);
    setArrivalCongratulation(null);
    setCancelledRideToRate(null);
    await terminateAllStaleCustomerRides(user.uid);

    // Run fresh travel-time proximity allocation before dispatching the ride
    let nearestDriver: DriverPublic | null = null;
    try {
      const freshAllocation = await allocateNearestDriverByTravelTime(
        { lat: pickup.lat, lng: pickup.lng },
        freeStationaryDrivers,
        {
          requestedVehicleType: effectiveChoice,
          selfUid: user.uid,
          maxDrivers: 5,
        }
      );
      if (freshAllocation.nearestDriver) {
        setProximityAllocation(freshAllocation);
        nearestDriver = freshAllocation.nearestDriver.driver;
      }
    } catch {
      // Fallback cleanly to synchronous ranked pool below
    }

    if (!nearestDriver) {
      const eligible = rankEligibleDrivers(
        { lat: pickup.lat, lng: pickup.lng },
        effectiveChoice,
        new Set(),
        user.uid
      );
      nearestDriver = eligible[0]?.driver ?? null;
    }

    // If no driver of the specific requested vehicle type is online right now,
    // immediately reach out to the nearest approved online driver of any available vehicle type
    if (!nearestDriver) {
      const anyEligible = rankEligibleDrivers(
        { lat: pickup.lat, lng: pickup.lng },
        'any',
        new Set(),
        user.uid
      );
      nearestDriver = anyEligible[0]?.driver ?? null;
    }

    const matchedVehicleType: VehicleType =
      nearestDriver?.vehicleType ||
      (effectiveChoice === 'truck'
        ? 'truck'
        : effectiveChoice === 'motorcycle'
          ? 'motorcycle'
          : 'car');
    const matchedFare = calculateNakondeFare(
      pickup.name,
      dropoff.name,
      dropoff.zone,
      estimatedMetrics.distanceKm,
      pricing,
      matchedVehicleType,
      effectiveCategory,
      now
    );

    const activePromo =
      appConfig.promoCodesEnabled && appliedPromo?.status === 'active' ? appliedPromo : null;
    const discountPct = activePromo
      ? isFirstTimePromoRider
        ? Math.max(10, activePromo.discountPercent || 10)
        : activePromo.discountPercent || 10
      : 0;
    const promoAdjusted = applyPromoDiscount(matchedFare.priceZmw, discountPct);
    const safeCustomerPhoto =
      user.photoURL && user.photoURL.length <= 500
        ? user.photoURL
        : DEFAULT_DRIVER_PHOTO.length <= 500
          ? DEFAULT_DRIVER_PHOTO
          : '';

    if (!isValidGeoCoord({ lat: pickup.lat, lng: pickup.lng }) || !isValidGeoCoord({ lat: dropoff.lat, lng: dropoff.lng })) {
      setActionError('Invalid pickup or destination coordinates. Please re-select your location on the map.');
      setRequestBusy(false);
      return;
    }

    const safeDistanceKm = Math.max(0, Math.min(500, Number(estimatedMetrics.distanceKm) || 0));
    const safeDurationMins = Math.max(0, Math.min(720, Math.round(Number(estimatedMetrics.durationMins) || 0)));
    const safePriceZmw = Math.max(0, Math.min(10000, Math.round(Number(promoAdjusted.finalPriceZmw) || 0)));
    const safePromoDiscountZmw = Math.max(0, Math.min(2000, Math.round(Number(promoAdjusted.discountZmw) || 0)));
    const safePromoCommissionZmw = Math.max(0, Math.min(500, Math.round(Number(activePromo?.commissionPerRideZmw || 0))));
    const safePeakSurchargeZmw = Math.max(0, Math.min(2000, Math.round(Number(matchedFare.peakSurchargeZmw || 0))));
    const safePickupName = (pickup.name || 'Live GPS Pickup').trim().slice(0, 160) || 'Live GPS Pickup';
    const safeDropoffName = (dropoff.name || 'Destination').trim().slice(0, 160) || 'Destination';
    const safeCustomerName = (user.displayName || 'Nakonde Rider').trim().slice(0, 100) || 'Nakonde Rider';
    const safeCustomerPhone = (customerPhone.trim() || user.phoneNumber || 'Not provided').slice(0, 32);

    const newRideBase: Omit<RideRecord, 'id' | 'createdAt' | 'updatedAt'> = {
      customerId: user.uid,
      customerName: safeCustomerName,
      customerPhone: safeCustomerPhone,
      customerPhoto: safeCustomerPhoto,
      requestedVehicleType: effectiveChoice,
      rideCategory: effectiveCategory,
      driverVehicleType: matchedVehicleType,
      driverId: '',
      driverName: '',
      driverPhone: '',
      driverMomo: '',
      driverCar: '',
      driverPlate: '',
      driverPhoto: '',
      pickupName: safePickupName,
      pickupLat: Number(pickup.lat),
      pickupLng: Number(pickup.lng),
      dropoffName: safeDropoffName,
      dropoffLat: Number(dropoff.lat),
      dropoffLng: Number(dropoff.lng),
      distanceKm: safeDistanceKm,
      durationMins: safeDurationMins,
      priceZmw: safePriceZmw,
      peakHourApplied: Boolean(matchedFare.peakHourApplied),
      peakSurchargeZmw: safePeakSurchargeZmw,
      firstTimePromoApplied: Boolean(activePromo && isFirstTimePromoRider),
      promoCode: (activePromo?.code || '').slice(0, 24),
      promoOwnerUid: (activePromo?.ownerUid || '').slice(0, 128),
      promoDiscountZmw: safePromoDiscountZmw,
      promoCommissionZmw: safePromoCommissionZmw,
      status: nearestDriver ? 'offered' : 'searching',
      pickedUpAt: 0,
      currentOfferDriverId: nearestDriver ? nearestDriver.uid : '',
      offerExpiresAt: nearestDriver ? now + DRIVER_OFFER_COUNTDOWN_MS : 0,
      offeredDriverIds: nearestDriver ? [nearestDriver.uid] : [],
      notificationSent: false,
      notifiedDriverIds: [],
      paymentMethod: 'pending',
      paidMarkedByDriver: false,
      rating: 0,
      ratingComment: '',
    };

    try {
      const createdRideRef = await addDoc(collection(db, 'rides'), {
        ...newRideBase,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      // Immediately track & display the newly initiated ride so UI never stalls or drops past query limits
      activeRideIdRef.current = createdRideRef.id;
      trackedActiveRideIdRef.current = createdRideRef.id;
      prevRideStatusRef.current = newRideBase.status;
      setTrackedActiveRideId(createdRideRef.id);
      try {
        window.sessionStorage.setItem(
          `bexpress_customer_active_ride_${user.uid}`,
          createdRideRef.id
        );
      } catch {
        // Non-fatal
      }
      setActiveRide({
        id: createdRideRef.id,
        ...newRideBase,
        createdAt: null,
        updatedAt: null,
      });
    } catch (err) {
      console.error('Ride request failed:', err);
      const errMsg = err instanceof Error ? err.message : '';
      setActionError(
        errMsg.toLowerCase().includes('permission')
          ? 'Please sign in with a verified Google account to book a ride.'
          : 'Could not send your ride request right now. Please check your connection and try again.'
      );
    } finally {
      setRequestBusy(false);
    }
  };

  const handleCancelRide = useCallback(async () => {
    if (!activeRide || rideActionBusy) return;
    setRideActionBusy(true);
    setActionError(null);
    const rideId = activeRide.id;
    const customerUid = user?.uid;

    // 1. Permanently lock out this ride ID in memory, sessionStorage, and localStorage
    cancelledRideIdsRef.current.add(rideId);
    spokenAcceptedRideIdsRef.current.delete(rideId);
    markRidePermanentlyCancelled(rideId, customerUid);

    const assignedDriverSnapshot = activeRide.driverId
      ? {
          id: activeRide.id,
          driverId: activeRide.driverId,
          driverName: activeRide.driverName || 'Your Driver',
          driverPhoto: activeRide.driverPhoto || DEFAULT_DRIVER_PHOTO,
          driverCar: activeRide.driverCar || 'Vehicle',
          driverPlate: activeRide.driverPlate || '',
          driverVehicleType: activeRide.driverVehicleType,
          pickupName: activeRide.pickupName,
          dropoffName: activeRide.dropoffName,
          priceZmw: activeRide.priceZmw,
          distanceKm: activeRide.distanceKm,
        }
      : null;

    const isUnacceptedPending =
      !activeRide.driverId &&
      ['pending', 'searching', 'offered'].includes(activeRide.status);

    // 2. Synchronously terminate the active local booking session so UI resets cleanly right away
    activeRideIdRef.current = null;
    prevRideStatusRef.current = null;
    clearTrackedRideSession(customerUid);
    stopVoiceNavigation();
    setVoiceNavActive(false);
    setCustomerNavEndSignal((prev) => prev + 1);
    setRideAcceptedNotice(null);
    setActiveRide(null);
    setRouteMetrics(null);
    setArrivalCongratulation(null);

    try {
      // 3. Persist permanent cancellation to Firestore (with direct delete fallback for unaccepted pending rides)
      try {
        await updateDoc(doc(db, 'rides', rideId), {
          status: 'cancelled',
          currentOfferDriverId: '',
          offerExpiresAt: 0,
          notificationSent: true,
          updatedAt: serverTimestamp(),
        });
      } catch (updateErr) {
        if (isUnacceptedPending) {
          try {
            await deleteDoc(doc(db, 'rides', rideId));
          } catch (deleteErr) {
            const delMsg = deleteErr instanceof Error ? deleteErr.message.toLowerCase() : '';
            if (!delMsg.includes('not-found') && !delMsg.includes('permission')) {
              throw deleteErr;
            }
          }
        } else {
          const msg = updateErr instanceof Error ? updateErr.message.toLowerCase() : '';
          if (!msg.includes('permission') && !msg.includes('not-found')) {
            throw updateErr;
          }
        }
      }

      // 4. Sweep any other lingering stale rides for this customer so a future booking NEVER loops an old ride
      if (customerUid) {
        await terminateAllStaleCustomerRides(customerUid, rideId);
      }

      if (assignedDriverSnapshot) {
        setDropoff(null);
        setSelectedRating(5);
        setRatingComment('');
        setCancelledRideToRate(assignedDriverSnapshot);
      } else {
        setBoundaryNotice('Ride request cancelled cleanly. You can adjust your destination or book a new ride.');
      }
    } catch (err) {
      console.error('Cancel ride failed:', err);
      setActionError('Ride session closed locally. Check your connection if retrying a new booking.');
    } finally {
      setRideActionBusy(false);
    }
  }, [activeRide, rideActionBusy, clearTrackedRideSession, terminateAllStaleCustomerRides, user?.uid]);

  const handleSubmitCancelledRating = useCallback(async () => {
    if (!cancelledRideToRate || ratingSubmitting) return;
    setRatingSubmitting(true);
    try {
      await updateDoc(doc(db, 'rides', cancelledRideToRate.id), {
        rating: selectedRating,
        ratingComment: ratingComment.trim().slice(0, 300),
        updatedAt: serverTimestamp(),
      });
      setRatingComment('');
      setSelectedRating(5);
      setCancelledRideToRate(null);
      setBoundaryNotice(`Thank you! You rated ${cancelledRideToRate.driverName} ${selectedRating}/5 stars.`);
      onReturnHome?.();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${cancelledRideToRate.id}`);
    } finally {
      setRatingSubmitting(false);
    }
  }, [cancelledRideToRate, ratingSubmitting, selectedRating, ratingComment, onReturnHome]);

  const handleArriveAndFinishRide = useCallback(async () => {
    if (!activeRide || rideActionBusy) return;
    if (!['accepted', 'arriving', 'in_progress'].includes(activeRide.status)) return;
    setRideActionBusy(true);
    const rideId = activeRide.id;
    const endCoords =
      userLocation && isValidGeoCoord(userLocation)
        ? { lat: Number(userLocation.lat.toFixed(6)), lng: Number(userLocation.lng.toFixed(6)) }
        : { lat: activeRide.dropoffLat, lng: activeRide.dropoffLng };
    const endedLocationName = (activeRide.dropoffName || 'Destination').slice(0, 160);

    try {
      activeRideIdRef.current = null;
      clearTrackedRideSession(user?.uid);
      stopVoiceNavigation();
      setVoiceNavActive(false);
      await updateDoc(doc(db, 'rides', rideId), {
        status: 'completed',
        completedAt: Date.now(),
        endedLat: endCoords.lat,
        endedLng: endCoords.lng,
        endedLocationName,
        updatedAt: serverTimestamp(),
      });
      speakNavigationEnd(endedLocationName, true, true);
      setActiveRide(null);
      setDropoff(null);
      setRouteMetrics(null);
      setArrivalCongratulation(null);
      onReturnHome?.();
    } catch (err) {
      activeRideIdRef.current = rideId;
      handleFirestoreError(err, OperationType.UPDATE, `rides/${rideId}`);
    } finally {
      setRideActionBusy(false);
    }
  }, [activeRide, rideActionBusy, userLocation, onReturnHome, clearTrackedRideSession, user?.uid]);

  const handleSubmitRating = async () => {
    if (!activeRide) return;
    setRatingSubmitting(true);
    try {
      await updateDoc(doc(db, 'rides', activeRide.id), {
        rating: selectedRating,
        ratingComment: ratingComment.trim().slice(0, 300),
        updatedAt: serverTimestamp(),
      });
      setRatingComment('');
      setSelectedRating(5);
      setActiveRide(null);
      setDropoff(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `rides/${activeRide.id}`);
    } finally {
      setRatingSubmitting(false);
    }
  };

  // Determine offered or assigned driver live coordinates for instant blue pickup route & tracking
  const offeredDriverLive = useMemo(() => {
    if (!activeRide || activeRide.status !== 'offered' || !activeRide.currentOfferDriverId) {
      return null;
    }
    return liveOnlineDrivers.find((d) => d.uid === activeRide.currentOfferDriverId) ?? null;
  }, [activeRide, liveOnlineDrivers]);

  const assignedDriverLive = useMemo(() => {
    if (
      !activeRide ||
      !activeRide.driverId ||
      !['accepted', 'arriving', 'in_progress'].includes(activeRide.status)
    ) {
      return null;
    }
    const found = liveOnlineDrivers.find((d) => d.uid === activeRide.driverId);
    const lat = found?.lat ?? activeRide.pickupLat + 0.004;
    const lng = found?.lng ?? activeRide.pickupLng + 0.004;
    const resolvedVType = activeRide.driverVehicleType || found?.vehicleType || 'car';
    const resolvedCategory =
      activeRide.rideCategory ||
      resolveDriverRideCategory({
        vehicleType: resolvedVType,
        rideCategory: found?.rideCategory,
        carModel: activeRide.driverCar || found?.carModel,
      });
    // Calculate real road distance & exact waiting minutes along embedded + Admin-updated map roads
    const pickupRoadRoute = computeEmbeddedRoadRoute(
      { lat, lng },
      { lat: activeRide.pickupLat, lng: activeRide.pickupLng },
      cartography.roads,
      {
        vehicleType: resolvedVType,
        destinationName: activeRide.pickupName,
      }
    );
    const distToPickup = pickupRoadRoute.distanceKm;
    const etaMins = Math.max(1, Math.round(pickupRoadRoute.durationMins));
    return {
      uid: activeRide.driverId,
      name: activeRide.driverName,
      carModel: activeRide.driverCar,
      carPlate: activeRide.driverPlate,
      vehicleType: resolvedVType,
      rideCategory: resolvedCategory,
      isOnline: true,
      lat,
      lng,
      heading: found?.heading ?? 0,
      rotationDeg: found?.rotationDeg ?? found?.heading ?? 0,
      isMoving: Boolean(found?.isMoving),
      speedKmh: found?.speedKmh ?? 0,
      distKm: Number(distToPickup.toFixed(2)),
      etaMins,
    };
  }, [activeRide, liveOnlineDrivers, cartography.roads]);

  const isTripStarted = activeRide?.status === 'in_progress';

  // Live customer pickup coordinates: follows customer's live GPS while waiting for pickup
  const liveActivePickupCoords = useMemo<LatLngLiteral | null>(() => {
    if (!activeRide) return null;
    const bookedPickup = { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    if (
      userLocation &&
      isValidGeoCoord(userLocation) &&
      haversineKm(bookedPickup, userLocation) <= 5
    ) {
      return userLocation;
    }
    return bookedPickup;
  }, [activeRide, userLocation]);

  const approachingInfo = useMemo(() => {
    if (
      !activeRide ||
      !assignedDriverLive ||
      (activeRide.status !== 'accepted' && activeRide.status !== 'arriving')
    ) {
      return null;
    }
    return {
      driverName: assignedDriverLive.name,
      carPlate: assignedDriverLive.carPlate,
      vehicleType: assignedDriverLive.vehicleType,
      etaMins: routeMetrics?.durationMins ?? assignedDriverLive.etaMins,
      distKm: routeMetrics?.distanceKm ?? assignedDriverLive.distKm,
      status: activeRide.status,
    };
  }, [activeRide, assignedDriverLive, routeMetrics?.durationMins, routeMetrics?.distanceKm]);

  const mapRouteOrigin = useMemo(() => {
    if (activeRide) {
      // Immediately trigger the BLUE pickup route upon booking from the nearest offered/assigned driver to pickup
      if (activeRide.status === 'offered' && offeredDriverLive) {
        return { lat: offeredDriverLive.lat, lng: offeredDriverLive.lng };
      }
      if ((activeRide.status === 'accepted' || activeRide.status === 'arriving') && assignedDriverLive) {
        return { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng };
      }
      // Once driver picks up passenger, route live from driver/customer current GPS directly to destination (GREEN)
      if (activeRide.status === 'in_progress') {
        if (assignedDriverLive) {
          return { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng };
        }
        if (userLocation) {
          return userLocation;
        }
      }
      return liveActivePickupCoords ?? { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
    }
    return pickup ? { lat: pickup.lat, lng: pickup.lng } : null;
  }, [activeRide, offeredDriverLive, assignedDriverLive, userLocation, liveActivePickupCoords, pickup]);

  const mapRouteDestination = useMemo(() => {
    if (activeRide) {
      if (
        (activeRide.status === 'offered' && offeredDriverLive) ||
        activeRide.status === 'accepted' ||
        activeRide.status === 'arriving'
      ) {
        return liveActivePickupCoords ?? { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
      }
      return { lat: activeRide.dropoffLat, lng: activeRide.dropoffLng };
    }
    return dropoff ? { lat: dropoff.lat, lng: dropoff.lng } : null;
  }, [activeRide, offeredDriverLive, liveActivePickupCoords, dropoff]);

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
    <div className="flex-1 overflow-y-auto bg-blue-50/20">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-5">
        {/* Top Axis: Booking Form & Live Active Ride Controls */}
        <div className="bg-white border border-blue-200 rounded-3xl p-4 sm:p-6 shadow-sm space-y-4">
          {/* Post-Cancel Rate Your Driver Notice */}
          {cancelledRideToRate && !activeRide && (
            <div className="border-2 border-amber-500 rounded-2xl p-5 bg-amber-50/40 space-y-4 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <img
                    src={cancelledRideToRate.driverPhoto || DEFAULT_DRIVER_PHOTO}
                    alt={cancelledRideToRate.driverName}
                    referrerPolicy="no-referrer"
                    className="w-12 h-12 rounded-2xl object-cover border-2 border-amber-500 shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-[11px] font-extrabold uppercase tracking-wider text-amber-800">
                      Ride Cancelled · Rate Your Driver
                    </div>
                    <h3 className="text-base font-extrabold text-slate-900 truncate">
                      How was your ride with {cancelledRideToRate.driverName}?
                    </h3>
                    <p className="text-xs text-slate-600 truncate">
                      {cancelledRideToRate.driverCar}
                      {cancelledRideToRate.driverPlate ? ` · ${cancelledRideToRate.driverPlate}` : ''} ·{' '}
                      {cancelledRideToRate.pickupName} → {cancelledRideToRate.dropoffName}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setCancelledRideToRate(null);
                    onReturnHome?.();
                  }}
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-amber-100 hover:text-slate-900"
                  aria-label="Close rating notice"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2.5">
                <label className="block text-xs font-bold text-slate-800">
                  Tap 1–5 Stars to Rate {cancelledRideToRate.driverName}
                </label>
                <div className="flex items-center gap-2">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      type="button"
                      onClick={() => setSelectedRating(star)}
                      className={`min-h-[44px] min-w-[44px] rounded-xl border flex items-center justify-center transition-all ${
                        star <= selectedRating
                          ? 'bg-amber-100 border-amber-500 ring-1 ring-amber-400 scale-105'
                          : 'bg-white border-slate-200 opacity-40 grayscale hover:opacity-80'
                      }`}
                    >
                      <RealIcon name="star" alt={`${star} Star`} tile={false} className="w-6 h-6" />
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  value={ratingComment}
                  onChange={(e) => setRatingComment(e.target.value)}
                  placeholder="Optional comment about your driver..."
                  className="w-full min-h-[42px] px-3 py-2 bg-white border border-amber-200 rounded-xl text-sm outline-none focus:border-amber-500"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={ratingSubmitting}
                    onClick={() => void handleSubmitCancelledRating()}
                    className="w-full min-h-[46px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-extrabold text-sm rounded-xl transition-colors"
                  >
                    {ratingSubmitting ? 'Submitting Rating...' : `Submit ${selectedRating}-Star Rating`}
                  </button>
                  <button
                    type="button"
                    disabled={ratingSubmitting}
                    onClick={() => {
                      setCancelledRideToRate(null);
                      onReturnHome?.();
                    }}
                    className="w-full min-h-[46px] bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 font-bold text-sm rounded-xl transition-colors"
                  >
                    Skip &amp; Return Home
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Permission-Based Continuous GPS Updates Prompt */}
          {showPermissionPrompt &&
            gpsStatus !== 'active' &&
            !pickup &&
            !activeRide &&
            !cancelledRideToRate && (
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

          {/* Active Ride States */}
          {activeRide ? (
            <div className="space-y-4">
              {/* Pending / Searching / Offered */}
              {(activeRide.status === 'searching' ||
                activeRide.status === 'offered' ||
                (activeRide.status as string) === 'pending') && (
                <div className="border-2 border-blue-600 rounded-2xl p-4 sm:p-5 bg-blue-50/60 space-y-4 relative z-20">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-xs font-extrabold uppercase tracking-wider text-blue-700 block">
                        {activeRide.status === 'offered'
                          ? 'Alerting Nearest Online Driver'
                          : 'Requesting Nearest Online Driver'}
                      </span>
                      <div className="mt-0.5">
                        <span className="text-sm font-extrabold font-mono tabular-nums text-blue-950">
                          {activeRide.distanceKm} km · K{activeRide.priceZmw}
                        </span>
                        {(activeRide.promoDiscountZmw || 0) > 0 && (
                          <div className="text-[10px] font-mono font-bold text-emerald-700">
                            Was K{activeRide.priceZmw + (activeRide.promoDiscountZmw || 0)} · {activeRide.promoCode} (-K{activeRide.promoDiscountZmw})
                          </div>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={rideActionBusy}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleCancelRide();
                      }}
                      className="min-h-[40px] px-3.5 rounded-xl bg-red-600 hover:bg-red-700 active:bg-red-800 text-white font-extrabold text-xs shadow-xs transition-colors shrink-0 touch-manipulation cursor-pointer disabled:opacity-60"
                    >
                      {rideActionBusy ? 'Cancelling...' : 'Cancel'}
                    </button>
                  </div>

                  {/* Visual Ride Request Banner: Vehicle/Motorbike Icon + Customer Exact Pickup Place */}
                  <div className="bg-white border-2 border-blue-300 rounded-2xl p-3.5 flex items-center gap-3 shadow-xs">
                    <div className="w-14 h-12 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
                      <RealIcon
                        name={
                          activeRide.requestedVehicleType === 'truck'
                            ? 'truck'
                            : activeRide.requestedVehicleType === 'car'
                              ? 'car'
                              : 'moto'
                        }
                        alt={
                          activeRide.requestedVehicleType === 'truck'
                            ? 'Ride Truck'
                            : activeRide.requestedVehicleType === 'car'
                              ? 'Taxi Car'
                              : 'Motorbike'
                        }
                        className="w-11 h-9"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] font-extrabold uppercase tracking-wide text-blue-700">
                        {activeRide.requestedVehicleType === 'truck'
                          ? 'Ride Truck Requested'
                          : activeRide.requestedVehicleType === 'car'
                            ? 'Taxi Car Requested'
                            : 'Motorbike Requested'}{' '}
                        · Your Live Place
                      </div>
                      <div className="text-sm font-extrabold text-blue-950 truncate">
                        {activeRide.pickupName}
                      </div>
                      <div className="text-xs font-semibold text-emerald-700 truncate">
                        Going to: {activeRide.dropoffName}
                      </div>
                    </div>
                  </div>
                  {(() => {
                    const pickupPt = { lat: activeRide.pickupLat, lng: activeRide.pickupLng };
                    const top5Nearest = rankEligibleDrivers(
                      pickupPt,
                      activeRide.requestedVehicleType || 'any',
                      new Set(),
                      user?.uid,
                      5
                    );
                    const offeredDriver = activeRide.currentOfferDriverId
                      ? freeStationaryDrivers.find((d) => d.uid === activeRide.currentOfferDriverId)
                      : null;
                    const activeIdx = offeredDriver
                      ? top5Nearest.findIndex((item) => item.driver.uid === offeredDriver.uid)
                      : -1;
                    const switchSecsLeft =
                      activeRide.status === 'offered' && activeRide.offerExpiresAt > nowMs
                        ? Math.ceil((activeRide.offerExpiresAt - nowMs) / 1000)
                        : 0;
                    const triedSet = new Set(activeRide.offeredDriverIds || []);
                    const totalSlots = Math.max(1, Math.min(5, top5Nearest.length));
                    const activeSlotNumber =
                      activeIdx >= 0 ? activeIdx + 1 : Math.min(totalSlots, Math.max(1, triedSet.size));

                    return (
                      <div className="space-y-2.5">
                        <div>
                          <h3 className="text-lg font-extrabold text-blue-950">
                            {activeRide.status === 'offered'
                              ? `Ringing nearest online driver (${activeSlotNumber} of ${totalSlots})...`
                              : `Scanning 1–5 nearest online ${
                                  activeRide.requestedVehicleType === 'truck'
                                    ? 'ride trucks'
                                    : activeRide.requestedVehicleType === 'motorcycle'
                                      ? 'motorbikes'
                                      : 'taxi cars'
                                }...`}
                          </h3>
                          <p className="text-xs text-slate-600 mt-1">
                            Matching nearest approved online drivers by live GPS location, orientation &amp; rotation. 1-minute countdown per driver
                            {switchSecsLeft > 0 ? ` · Switching to next nearest driver in ${switchSecsLeft}s if unanswered.` : '.'}
                          </p>
                        </div>

                        {/* Top 1-to-5 Nearest Online Drivers Queue Indicator */}
                        {top5Nearest.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {top5Nearest.map((entry, idx) => {
                              const isCurrent = entry.driver.uid === activeRide.currentOfferDriverId;
                              const wasTried = !isCurrent && triedSet.has(entry.driver.uid);
                              return (
                                <span
                                  key={entry.driver.uid}
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-extrabold border ${
                                    isCurrent
                                      ? 'bg-emerald-600 text-white border-emerald-700 animate-pulse'
                                      : wasTried
                                        ? 'bg-slate-100 text-slate-500 border-slate-200 line-through'
                                        : 'bg-white text-blue-900 border-blue-200'
                                  }`}
                                >
                                  <span>#{idx + 1}</span>
                                  <span>{entry.driver.displayName.split(' ')[0]}</span>
                                  <span className="font-mono">
                                    {entry.etaMinutes}m · {entry.distKm.toFixed(1)}km
                                  </span>
                                </span>
                              );
                            })}
                          </div>
                        )}

                        {offeredDriver && (
                          <div className="bg-white border border-blue-200 rounded-xl p-3 flex items-center justify-between gap-2.5 text-xs">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <img
                                src={offeredDriver.driverPhoto || DEFAULT_DRIVER_PHOTO}
                                alt={offeredDriver.displayName}
                                referrerPolicy="no-referrer"
                                className="w-10 h-10 rounded-xl object-cover border border-blue-300 shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="font-extrabold text-blue-950 truncate">
                                  {offeredDriver.displayName}
                                </div>
                                <div className="text-[11px] text-slate-600 truncate">
                                  {offeredDriver.carModel} ·{' '}
                                  <span className="font-mono font-bold">{offeredDriver.carPlate}</span>
                                </div>
                              </div>
                            </div>
                            <span className="px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-mono font-bold text-[11px] shrink-0">
                              {haversineKm(pickupPt, {
                                lat: offeredDriver.lat,
                                lng: offeredDriver.lng,
                              }).toFixed(2)}{' '}
                              km · {switchSecsLeft > 0 ? `${switchSecsLeft}s / 60s` : 'Switching...'}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {(() => {
                    const secs =
                      activeRide.status === 'offered' && activeRide.offerExpiresAt > nowMs
                        ? Math.min(60, Math.max(0, Math.ceil((activeRide.offerExpiresAt - nowMs) / 1000)))
                        : 0;
                    const pct = activeRide.status === 'offered' ? Math.max(4, Math.round((secs / 60) * 100)) : 65;
                    return (
                      <div className="w-full h-2 bg-blue-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full bg-blue-600 rounded-full transition-all duration-700 ${
                            activeRide.status === 'searching' ? 'animate-pulse' : ''
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    );
                  })()}
                  <div className="text-xs text-slate-700 space-y-1 pt-1 border-t border-blue-200">
                    <div>
                      <span className="font-bold text-blue-700">Pickup:</span> {activeRide.pickupName}
                    </div>
                    <div>
                      <span className="font-bold text-emerald-700">Destination:</span> {activeRide.dropoffName}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={rideActionBusy}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleCancelRide();
                    }}
                    className="w-full min-h-[52px] bg-red-600 hover:bg-red-700 active:bg-red-800 text-white font-extrabold text-sm rounded-xl shadow-sm transition-colors touch-manipulation relative z-20 cursor-pointer disabled:opacity-60"
                  >
                    {rideActionBusy ? 'Cancelling Request...' : 'Cancel Ride Request'}
                  </button>
                </div>
              )}

              {/* Driver Accepted & Coming / Arrived / In Progress */}
              {['accepted', 'arriving', 'in_progress'].includes(activeRide.status) && (
                <div
                  className={`rounded-2xl p-4 sm:p-5 space-y-4 shadow-sm border-2 transition-colors ${
                    isTripStarted
                      ? 'border-emerald-600 bg-emerald-50/40'
                      : 'border-blue-600 bg-blue-50/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-xs font-extrabold px-2.5 py-1 rounded-lg text-white ${
                        isTripStarted ? 'bg-emerald-600' : 'bg-blue-700'
                      }`}
                    >
                      {(activeRide.status === 'accepted' || activeRide.status === 'arriving') &&
                        `BLUE PICKUP NAVIGATION · ${activeRide.driverName}`}
                      {activeRide.status === 'in_progress' &&
                        `GREEN DESTINATION NAVIGATION · ${getDispatchRideState(activeRide.status)}`}
                    </span>
                    <div className="text-right">
                      <span className="text-lg font-extrabold font-mono tabular-nums text-blue-950">
                        K{activeRide.priceZmw}
                      </span>
                      <div className="text-[11px] font-mono text-slate-600">
                        {activeRide?.distanceKm ?? 0} km
                        {(activeRide.promoDiscountZmw || 0) > 0 && (
                          <span className="text-emerald-700 font-bold ml-1">
                            ({activeRide.promoCode} -K{activeRide.promoDiscountZmw})
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Calculated Pickup Arrival Notification Banner (Blue) -> En Route to Destination (Green) */}
                  {!isTripStarted ? (
                    (() => {
                      const reportedEta =
                        typeof activeRide?.pickupEtaMins === 'number' &&
                        Number.isFinite(activeRide.pickupEtaMins) &&
                        activeRide.pickupEtaMins > 0
                          ? Math.max(1, Math.round(activeRide.pickupEtaMins))
                          : null;
                      const liveWaitMins = Math.max(
                        1,
                        Math.round(
                          reportedEta ??
                            routeMetrics?.durationMins ??
                            assignedDriverLive?.etaMins ??
                            2
                        )
                      );
                      const reportedDist =
                        typeof activeRide?.pickupDistanceKm === 'number' &&
                        Number.isFinite(activeRide.pickupDistanceKm) &&
                        activeRide.pickupDistanceKm > 0
                          ? activeRide.pickupDistanceKm
                          : null;
                      const liveWaitDist =
                        reportedDist ?? routeMetrics?.distanceKm ?? assignedDriverLive?.distKm;
                      const arrivalHeadline = formatDriverArrivalCountdownMessage(liveWaitMins);
                      return (
                        <div className="bg-blue-700 text-white rounded-xl px-3.5 py-3 flex items-center gap-2.5 shadow-xs">
                          <Navigation className="w-5 h-5 shrink-0 fill-white" />
                          <div className="text-xs leading-snug">
                            <div className="font-extrabold text-amber-200">
                              {arrivalHeadline}
                            </div>
                            <div className="text-blue-100 mt-0.5">
                              {activeRide.status === 'arriving'
                                ? `${activeRide.driverName} is heading to pick you up at ${activeRide.pickupName}`
                                : `${activeRide.driverName} accepted your ride and is preparing pickup to ${activeRide.pickupName}`}
                              {typeof liveWaitDist === 'number' ? ` (${liveWaitDist} km away)` : ''}.
                            </div>
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="bg-emerald-600 text-white rounded-xl px-3.5 py-2.5 flex items-center gap-2.5 shadow-xs">
                      <Navigation className="w-5 h-5 shrink-0 fill-white" />
                      <div className="text-xs leading-snug">
                        <div className="font-extrabold">
                          En Route to Destination · Pickup Confirmed
                        </div>
                        <div className="text-emerald-100">
                          Navigation enabled from {activeRide.pickupName} to {activeRide.dropoffName}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Driver & Customer Faces Row */}
                  <div className="flex items-center justify-between gap-3 bg-white border border-blue-100 rounded-xl p-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={activeRide.driverPhoto || DEFAULT_DRIVER_PHOTO}
                        alt={activeRide.driverName}
                        referrerPolicy="no-referrer"
                        className="w-14 h-14 rounded-2xl object-cover border-2 border-blue-600 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h3 className="text-base font-extrabold text-slate-900 truncate">
                            {activeRide.driverName}
                          </h3>
                          <RealIcon
                            name={
                              activeRide.driverVehicleType === 'truck'
                                ? 'truck'
                                : activeRide.driverVehicleType === 'motorcycle'
                                  ? 'moto'
                                  : 'car'
                            }
                            alt={formatVehicleTypeLabel(activeRide.driverVehicleType)}
                            className="w-6 h-5 shrink-0"
                          />
                        </div>
                        <p className="text-xs font-medium text-slate-600 truncate">
                          {activeRide.driverCar} ·{' '}
                          <span className="font-mono font-bold text-blue-950">
                            {activeRide.driverPlate}
                          </span>
                        </p>
                        <p className="text-xs font-bold font-mono tabular-nums mt-0.5 text-blue-700">
                          {activeRide.status !== 'in_progress'
                            ? (() => {
                                const pickupMins = Math.max(
                                  1,
                                  Math.round(
                                    (typeof activeRide?.pickupEtaMins === 'number' &&
                                    Number.isFinite(activeRide.pickupEtaMins) &&
                                    activeRide.pickupEtaMins > 0
                                      ? activeRide.pickupEtaMins
                                      : null) ??
                                      routeMetrics?.durationMins ??
                                      assignedDriverLive?.etaMins ??
                                      2
                                  )
                                );
                                const pickupKm =
                                  (typeof activeRide?.pickupDistanceKm === 'number' &&
                                  Number.isFinite(activeRide.pickupDistanceKm) &&
                                  activeRide.pickupDistanceKm > 0
                                    ? activeRide.pickupDistanceKm
                                    : null) ??
                                  routeMetrics?.distanceKm ??
                                  assignedDriverLive?.distKm;
                                return `Arrive for pickup in ${pickupMins} ${pickupMins === 1 ? 'min' : 'mins'}${typeof pickupKm === 'number' ? ` (${pickupKm} km away)` : ''}`;
                              })()
                            : `Destination ETA: ~${routeMetrics?.durationMins ?? activeRide?.durationMins ?? 1} mins`}
                        </p>
                      </div>
                    </div>

                    {/* Customer Face Avatar */}
                    <div className="flex flex-col items-center shrink-0">
                      <img
                        src={activeRide.customerPhoto || user?.photoURL || DEFAULT_DRIVER_PHOTO}
                        alt={activeRide.customerName}
                        referrerPolicy="no-referrer"
                        className="w-10 h-10 rounded-full object-cover border-2 border-blue-200"
                      />
                      <span className="text-[10px] font-bold text-slate-500 mt-0.5">You</span>
                    </div>
                  </div>

                  {/* Call Driver & Synchronize GPS Buttons */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <a
                      href={`tel:${activeRide.driverPhone}`}
                      className={`w-full min-h-[46px] font-bold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors ${
                        isTripStarted
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                          : 'bg-blue-700 hover:bg-blue-800 text-white'
                      }`}
                    >
                      <RealIcon name="phone" alt="Call Driver" className="w-5 h-5" />
                      Call Driver ({activeRide.driverPhone})
                    </a>
                    <button
                      type="button"
                      onClick={() => runGpsScan(true)}
                      className={`w-full min-h-[46px] font-extrabold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors ${
                        gpsStatus === 'active'
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                          : 'bg-blue-900 hover:bg-blue-950 text-white'
                      }`}
                    >
                      <Crosshair className={`w-4 h-4 shrink-0 ${gpsStatus === 'scanning' ? 'animate-spin' : ''}`} />
                      {gpsStatus === 'scanning'
                        ? 'Synchronizing GPS...'
                        : gpsStatus === 'active'
                          ? `GPS Synchronized${gpsAccuracyMeters ? ` (±${gpsAccuracyMeters}m)` : ''}`
                          : 'Synchronize GPS'}
                    </button>
                  </div>

                  {/* Blue -> Green B-Express Voice Navigation Status Banner inside sheet */}
                  <NavigationDirectionsCard
                    isTripStarted={Boolean(isTripStarted)}
                    title={
                      isTripStarted
                        ? 'En Route to Destination · Live Green Navigation'
                        : 'En Route to Pickup · Driver Coming Now'
                    }
                    subtitle={
                      isTripStarted
                        ? `${routeMetrics?.distanceKm ?? activeRide?.distanceKm ?? 0} km · ~${routeMetrics?.durationMins ?? activeRide?.durationMins ?? 1} mins`
                        : `${formatDriverArrivalCountdownMessage(
                            (typeof activeRide?.pickupEtaMins === 'number' &&
                            Number.isFinite(activeRide.pickupEtaMins) &&
                            activeRide.pickupEtaMins > 0
                              ? activeRide.pickupEtaMins
                              : null) ??
                              routeMetrics?.durationMins ??
                              assignedDriverLive?.etaMins ??
                              2
                          )} · ${activeRide.driverName}`
                    }
                    originLabel={
                      isTripStarted
                        ? pickup?.name || activeRide.pickupName
                        : `${activeRide.driverName} (Live)`
                    }
                    destinationName={isTripStarted ? activeRide.dropoffName : activeRide.pickupName}
                    destinationCoords={
                      isTripStarted
                        ? { lat: activeRide.dropoffLat, lng: activeRide.dropoffLng }
                        : liveActivePickupCoords ?? { lat: activeRide.pickupLat, lng: activeRide.pickupLng }
                    }
                    userLocation={
                      assignedDriverLive
                        ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                        : userLocation
                    }
                    steps={routeMetrics?.steps ?? []}
                    routeSource={routeMetrics?.source}
                    autoStartActive={true}
                    suppressAutoStartSpeech={true}
                    disableAutoArrivalEnd={!isTripStarted}
                    autoStartSignal={customerNavStartSignal}
                    autoEndSignal={customerNavEndSignal}
                    allowAutoVoice={true}
                    onArrived={(dest) => {
                      if (isTripStarted) {
                        void handleArriveAndFinishRide();
                      } else {
                        setArrivalCongratulation(dest);
                      }
                    }}
                    onConfirmArrival={() => void handleArriveAndFinishRide()}
                    onCancelRide={() => void handleCancelRide()}
                    actionBusy={rideActionBusy}
                    onNavigationStateChange={setVoiceNavActive}
                  />

                  {/* Direct Arrival & Cancel Ride Controls (Releases Driver & Returns to Homepage) */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                    {(activeRide.status === 'in_progress' || activeRide.status === 'arriving') && (
                      <button
                        type="button"
                        disabled={rideActionBusy}
                        onClick={() => void handleArriveAndFinishRide()}
                        className="w-full min-h-[46px] bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                      >
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>{rideActionBusy ? 'Ending Ride...' : 'I Have Arrived · End Ride'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={rideActionBusy}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleCancelRide();
                      }}
                      className={`w-full min-h-[46px] bg-red-600 hover:bg-red-700 text-white font-extrabold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 transition-colors disabled:opacity-60 ${
                        activeRide.status === 'accepted' ? 'sm:col-span-2' : ''
                      }`}
                    >
                      <X className="w-4 h-4 shrink-0" />
                      <span>{rideActionBusy ? 'Cancelling...' : 'Cancel Ride'}</span>
                    </button>
                  </div>

                  <div className="text-xs text-slate-700 space-y-1 pt-2 border-t border-blue-100">
                    <div>
                      <span className="font-bold text-blue-700">Pickup (Blue):</span>{' '}
                      {activeRide.pickupName}
                    </div>
                    <div>
                      <span className="font-bold text-emerald-700">Destination (Green):</span>{' '}
                      {activeRide.dropoffName}
                    </div>
                  </div>
                </div>
              )}

              {/* Completed: Celebratory Congratulations Message + Voice Note + Direct Payment + Rating */}
              {activeRide.status === 'completed' && (
                <div className="border-2 border-emerald-600 rounded-2xl p-5 bg-white space-y-4 shadow-sm">
                  <div className="bg-emerald-600 text-white rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 shadow-xs">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <CheckCircle2 className="w-7 h-7 text-amber-300 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <h3 className="text-base font-extrabold leading-tight">
                          Congratulations! You have reached your destination.
                        </h3>
                        <p className="text-xs text-emerald-100 mt-0.5 truncate">
                          Arrived safely at {activeRide.dropoffName} with {activeRide.driverName}.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        unlockVoiceNavigationAudio();
                        speakNavigationEnd(activeRide.dropoffName, true, true);
                      }}
                      className="min-h-[38px] px-3 rounded-xl bg-white hover:bg-emerald-50 text-emerald-900 font-extrabold text-xs flex items-center gap-1.5 shrink-0 transition-colors"
                    >
                      <Volume2 className="w-4 h-4 text-emerald-700" />
                      <span>Play Arrival Song</span>
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 text-emerald-700">
                      <RealIcon name="shield" alt="Arrived" className="w-6 h-6 shrink-0" />
                      <h4 className="text-sm font-extrabold text-slate-900">
                        Trip Completed · {activeRide.dropoffName}
                      </h4>
                    </div>
                    <img
                      src={activeRide.driverPhoto || DEFAULT_DRIVER_PHOTO}
                      alt={activeRide.driverName}
                      referrerPolicy="no-referrer"
                      className="w-11 h-11 rounded-full object-cover border-2 border-emerald-500"
                    />
                  </div>

                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-1.5">
                    <p className="text-sm font-extrabold text-blue-950">
                      Pay Driver Directly - Cash or Mobile Money to Driver
                    </p>
                    <div className="text-xs text-slate-700 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        Distance: <span className="font-mono font-bold text-blue-950">{activeRide.distanceKm} km</span>
                      </span>
                      <span>
                        Final Fare: <span className="font-extrabold font-mono text-base text-blue-950">K{activeRide.priceZmw}</span>
                      </span>
                      {(activeRide.promoDiscountZmw || 0) > 0 && (
                        <span className="text-emerald-700 font-bold font-mono">
                          (Orig. K{activeRide.priceZmw + (activeRide.promoDiscountZmw || 0)} · {activeRide.promoCode} -K{activeRide.promoDiscountZmw})
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-600">
                      Payment is strictly between you and {activeRide.driverName} (not through app).
                    </p>
                    <p className="text-xs font-semibold text-blue-900 pt-1">
                      Driver MoMo / Phone:{' '}
                      <span className="font-mono">{activeRide.driverMomo || activeRide.driverPhone}</span>
                    </p>
                  </div>

                  <div className="space-y-2.5 pt-1">
                    <label className="block text-xs font-bold text-slate-800">
                      Rate {activeRide.driverName} (1–5 Stars)
                    </label>
                    <div className="flex items-center gap-2">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setSelectedRating(star)}
                          className={`min-h-[44px] min-w-[44px] rounded-xl border flex items-center justify-center transition-all ${
                            star <= selectedRating
                              ? 'bg-blue-50 border-blue-600 ring-1 ring-blue-500 scale-105'
                              : 'bg-slate-50 border-blue-100 opacity-35 grayscale hover:opacity-75'
                          }`}
                        >
                          <RealIcon name="star" alt={`${star} Star`} tile={false} className="w-6 h-6" />
                        </button>
                      ))}
                    </div>
                    <input
                      type="text"
                      value={ratingComment}
                      onChange={(e) => setRatingComment(e.target.value)}
                      placeholder="Optional note about your driver..."
                      className="w-full min-h-[42px] px-3 py-2 bg-blue-50/50 border border-blue-200 rounded-xl text-sm outline-none focus:border-blue-600"
                    />
                    <button
                      type="button"
                      disabled={ratingSubmitting}
                      onClick={handleSubmitRating}
                      className="w-full min-h-[48px] bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-bold text-sm rounded-xl transition-colors"
                    >
                      {ratingSubmitting ? 'Submitting Rating...' : 'Submit Rating & Finish'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Booking Form */
            <>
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

                  {actionError && (
                    <div className="bg-red-50 border border-red-200 text-red-800 text-xs font-medium rounded-xl px-3 py-2.5">
                      {actionError}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={requestBusy}
                    onClick={handleRequestRide}
                    className={`w-full min-h-[48px] active:scale-[0.99] disabled:opacity-60 text-white font-extrabold text-sm rounded-xl shadow-sm transition-all flex items-center justify-center gap-2 ${
                      estimatedMetrics.vehicleType === 'truck'
                        ? 'bg-amber-600 hover:bg-amber-700'
                        : 'bg-blue-700 hover:bg-blue-800'
                    }`}
                  >
                    {requestBusy
                      ? `Connecting to Nearest ${formatVehicleTypeLabel(estimatedMetrics.vehicleType)}...`
                      : estimatedMetrics.vehicleType === 'truck'
                        ? `BOOK NEAREST RIDE TRUCK · ${estimatedMetrics.categoryName} (K${estimatedMetrics.priceZmw})`
                        : `${appConfig.requestRideButtonText} · ${estimatedMetrics.categoryName} (K${estimatedMetrics.priceZmw})`}
                  </button>

                  <p className="text-[11px] text-slate-600 text-center flex items-center justify-center gap-1.5">
                    <RealIcon name="shield" alt="Verified" className="w-4 h-4" />
                    {estimatedMetrics.vehicleType === 'truck'
                      ? 'Nearest available Nakonde Ride Truck will be dispatched immediately to carry your goods.'
                      : 'Ride starts immediately once nearest Nakonde driver accepts.'}
                  </p>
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
          className={`bg-white border-2 rounded-3xl overflow-hidden shadow-sm transition-colors ${
            isTripStarted
              ? 'border-emerald-600'
              : activeRide && (activeRide.status === 'accepted' || activeRide.status === 'arriving')
                ? 'border-blue-600'
                : 'border-blue-200'
          }`}
        >
          <div
            className={`px-4 sm:px-5 py-3 border-b flex flex-wrap items-center justify-between gap-2 transition-colors ${
              isTripStarted
                ? 'bg-emerald-600 text-white border-emerald-700'
                : activeRide && (activeRide.status === 'accepted' || activeRide.status === 'arriving')
                  ? 'bg-blue-700 text-white border-blue-800'
                  : 'bg-white text-blue-950 border-blue-100'
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-xs font-extrabold">
                {isTripStarted
                  ? `GREEN DESTINATION NAVIGATION · En Route to ${activeRide?.dropoffName || 'Destination'}`
                  : activeRide && (activeRide.status === 'accepted' || activeRide.status === 'arriving')
                    ? `BLUE PICKUP NAVIGATION · ${activeRide.driverName || 'Driver'} Coming (${Math.max(1, Math.round((typeof activeRide?.pickupEtaMins === 'number' && Number.isFinite(activeRide.pickupEtaMins) && activeRide.pickupEtaMins > 0 ? activeRide.pickupEtaMins : null) ?? routeMetrics?.durationMins ?? assignedDriverLive?.etaMins ?? 2))} min)`
                    : 'Nakonde Live Map & Online Vehicles'}
              </div>
              {!(activeRide && ['accepted', 'arriving', 'in_progress'].includes(activeRide.status)) && (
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
            {!activeRide && (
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
                Boolean(isTripStarted) ||
                activeRide?.status === 'accepted' ||
                activeRide?.status === 'arriving' ||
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
                if (!activeRideRef.current) {
                  livePickupSyncedRef.current = false;
                  setLivePickupSynced(false);
                  setPickup({
                    name: `Google Maps Pin · ${sharedFix.nearestPlaceName}`,
                    lat: coords.lat,
                    lng: coords.lng,
                    zone: sharedFix.zone,
                  });
                }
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
                      lat: liveActivePickupCoords?.lat ?? activeRide.pickupLat,
                      lng: liveActivePickupCoords?.lng ?? activeRide.pickupLng,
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
              isTripStarted={Boolean(isTripStarted)}
              onlineDrivers={liveOnlineDrivers}
              assignedDriver={assignedDriverLive}
              approachingInfo={approachingInfo}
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
                (isTripStarted || activeRide?.status === 'accepted' || activeRide?.status === 'arriving') &&
                assignedDriverLive
                  ? { lat: assignedDriverLive.lat, lng: assignedDriverLive.lng }
                  : voiceNavActive && userLocation
                    ? userLocation
                    : dropoff ?? pickup ?? userLocation ?? NAKONDE_CENTER
              }
              onMapClickSelect={handleMapClick}
              onLandmarkSelect={(place) => {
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
              }}
              onRouteComputed={setRouteMetrics}
              onBoundaryNotice={setBoundaryNotice}
            />

            {/* Floating Blue Classic Map Voice Navigation Card on Map (for pre-booking route preview) */}
            {!activeRide && pickup && dropoff && routeMetrics && (
              <div className="hidden sm:block absolute bottom-24 left-3 z-10 w-[360px] max-w-[calc(100%-120px)]">
                <NavigationDirectionsCard
                  isTripStarted={false}
                  title="Before Ride Starts · Route & Voice Preview"
                  subtitle={`${routeMetrics.distanceKm} km · ~${routeMetrics.durationMins} mins`}
                  originLabel={pickup.name || 'Current Location'}
                  destinationName={dropoff.name}
                  destinationCoords={mapRouteDestination}
                  userLocation={userLocation}
                  steps={routeMetrics.steps}
                  routeSource={routeMetrics.source}
                  allowAutoVoice={true}
                  onArrived={(dest) => setArrivalCongratulation(dest)}
                  onNavigationStateChange={setVoiceNavActive}
                />
              </div>
            )}

            {/* Boundary Toast */}
            {boundaryNotice && (
              <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 bg-blue-950 text-white text-xs font-bold px-4 py-2 rounded-xl shadow-lg whitespace-nowrap">
                {boundaryNotice}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
