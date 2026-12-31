import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { collection, doc, limit, onSnapshot, query, serverTimestamp, updateDoc, where } from 'firebase/firestore';
import { Award, BellRing, Briefcase, CheckCircle2, ExternalLink, LogIn, LogOut, X } from 'lucide-react';
import { AdminView } from './components/AdminView';
import { AndroidInstallBanner } from './components/AndroidInstallBanner';
import { CustomerView } from './components/CustomerView';
import { DriverView } from './components/DriverView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HomeView } from './components/HomeView';
import { IntroPage } from './components/IntroPage';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PromoCreatorsView } from './components/PromoCreatorsView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { RealIcon, type RealIconName } from './components/RealIcon';
import {
  BRAND_MARK_IMAGE,
  DEFAULT_APP_CONFIG,
  DEFAULT_PRICING,
  MAIN_ADMIN_EMAIL,
  haversineKm,
} from './data/nakondePlaces';
import { auth, db, googleProvider } from './firebase';
import { detectEmbedContext, notifyParentWindow } from './utils/embedCompat';
import {
  emitDriverAudioEvent,
  primeDriverAudioChannel,
  setDriverAudioChannelOnline,
} from './utils/driverAudioChannel';
import {
  isRideLockedByOtherDriver,
  refreshLiveDriverCoordinates,
  subscribeToRideLockEvents,
  useLiveDriverPool,
} from './utils/liveDriverPool';
import { computeGeodeticDistanceMeters } from './utils/geodetic';
import {
  clearNotifiedSubscriptionKey,
  notifyAdminSubscriptionEscalation,
  requestAdminNotificationPermission,
} from './utils/adminNotificationChannel';
import {
  PICKUP_ZONE_RADIUS_METERS,
  closePassengerProximityNotification,
  setPassengerTrackingActive,
  triggerPassengerDriverNearbyAlert,
  triggerPassengerRideAcceptedAlert,
} from './utils/passengerAlertChannel';
import {
  dispatchSearchingRideAtomically,
  fetchActiveRideForReconnection,
  flushOfflineRideTransitions,
  isActiveTrackingStatus,
  isPickupPhaseStatus,
  isPreAcceptanceStatus,
  loadRideRecoverySnapshot,
  reDispatchTimedOutOfferAtomically,
} from './utils/rideStateEngine';
import {
  hasDriverHandledOffer,
  hasDriverNotifiedOffer,
  isRidePermanentlyCancelled,
  markDriverHandledOffer,
  markDriverNotifiedOffer,
  subscribeToRideCancellationEvents,
} from './utils/rideSessionManager';
import { shouldForwardPromoForApproval } from './utils/promoRecovery';
import type {
  AdminTaskKey,
  AdminUser,
  AppConfig,
  AppPage,
  HomepageAdvert,
  PricingSettings,
  PromoCodeRecord,
  RideCategory,
  RideRecord,
  SubscriptionRecord,
} from './types';

const VALID_PAGES: ReadonlySet<AppPage> = new Set([
  'intro',
  'home',
  'customer',
  'driver',
  'promos',
  'admin',
]);

const ADMIN_TASK_LABELS: Record<AdminTaskKey, string> = {
  overview: 'Overview & Map',
  alerts: 'Notification Alarm & Alerts',
  subscriptions: 'Driver Subscriptions',
  promos: 'Promo Codes Approval',
  drivers: 'Drivers Management',
  adverts: 'Home Adverts',
  rides: 'Rides & Pickups',
  rankings: 'Weekly Top Drivers',
  pricing: 'Rates & Peak Hours',
  app_controls: 'App Controls CMS',
};

function resolveInitialRideIdFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const rideId = (params.get('rideId') || '').trim();
    return rideId || null;
  } catch {
    return null;
  }
}

function resolveInitialPage(embedCtx: ReturnType<typeof detectEmbedContext>): AppPage {
  if (typeof window === 'undefined') return 'intro';
  try {
    const params = new URLSearchParams(window.location.search);
    const paramPage = (params.get('page') || params.get('view') || '').trim().toLowerCase() as AppPage;
    if (VALID_PAGES.has(paramPage)) return paramPage;
    const hashRaw = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase() as AppPage;
    if (VALID_PAGES.has(hashRaw)) return hashRaw;
    if ((params.get('rideId') || '').trim()) return 'driver';
  } catch {
    // Ignore malformed query/hash
  }
  // When opened inside a third-party app container, iframe, or installed phone app, land directly on Home
  if (embedCtx.isEmbeddedApp) return 'home';
  return 'intro';
}

function AppContent() {
  const embedCtx = useMemo(() => detectEmbedContext(), []);
  const [page, setPage] = useState<AppPage>(() => resolveInitialPage(embedCtx));
  const [preferredCategory, setPreferredCategory] = useState<RideCategory | undefined>(undefined);
  const [introAutoAdvance, setIntroAutoAdvance] = useState(!embedCtx.isEmbeddedApp);
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [pricing, setPricing] = useState<PricingSettings>(DEFAULT_PRICING);
  const [appConfig, setAppConfig] = useState<AppConfig>(DEFAULT_APP_CONFIG);
  // Continuous, UI-independent real-time driver availability pool across Motorbikes, Taxis, and Ride Trucks
  const liveDriverPool = useLiveDriverPool(user?.uid);
  const onlineDrivers = liveDriverPool.allOnlineDrivers;
  const availableDrivers = liveDriverPool.availableDrivers;
  const [bgPassengerPendingRide, setBgPassengerPendingRide] = useState<RideRecord | null>(null);
  const [homepageAdverts, setHomepageAdverts] = useState<HomepageAdvert[]>([]);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [livePendingPromos, setLivePendingPromos] = useState<PromoCodeRecord[]>([]);
  const [optimisticPendingPromos, setOptimisticPendingPromos] = useState<PromoCodeRecord[]>([]);
  const [pendingPromoLimit, setPendingPromoLimit] = useState(1000);
  const [livePendingSubs, setLivePendingSubs] = useState<SubscriptionRecord[]>([]);
  const [optimisticPendingSubs, setOptimisticPendingSubs] = useState<SubscriptionRecord[]>([]);
  const [pendingDriversCount, setPendingDriversCount] = useState(0);
  const [pendingAssistantsCount, setPendingAssistantsCount] = useState(0);
  const [unreadAlertsCount, setUnreadAlertsCount] = useState(0);
  const [helperAdminProfile, setHelperAdminProfile] = useState<AdminUser | null>(null);
  const [congratsDismissedLocal, setCongratsDismissedLocal] = useState(false);
  const [adminFocusSection, setAdminFocusSection] = useState<AdminTaskKey | undefined>(undefined);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [bgDriverOffer, setBgDriverOffer] = useState<RideRecord | null>(null);
  const [bgDriverActiveRide, setBgDriverActiveRide] = useState<RideRecord | null>(null);
  const [bgPassengerRide, setBgPassengerRide] = useState<RideRecord | null>(null);
  const [dismissedSubBannerKeys, setDismissedSubBannerKeys] = useState<string[]>([]);
  const [focusedDriverRideId, setFocusedDriverRideId] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const view = (params.get('view') || params.get('page') || '').trim().toLowerCase();
      if (view === 'customer' || window.location.hash.toLowerCase().includes('customer')) {
        return null;
      }
    }
    return resolveInitialRideIdFromUrl();
  });

  // Non-Interference Lock: Active navigation ALWAYS overrides passive views ('intro', 'home', 'promos')
  // until the active ride transitions to 'completed' or 'cancelled'.
  const activeNavLockPage: 'driver' | 'customer' | null = bgDriverActiveRide
    ? 'driver'
    : bgPassengerRide
      ? 'customer'
      : null;

  useEffect(() => {
    const onQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  // Sync URL hash & notify third-party host containers for smooth Android Back button & iframe embedding
  const navigateToPage = useCallback(
    (nextPage: AppPage) => {
      const isPassivePage = nextPage === 'intro' || nextPage === 'home' || nextPage === 'promos';
      const resolvedPage: AppPage =
        activeNavLockPage && isPassivePage ? activeNavLockPage : nextPage;
      setPage(resolvedPage);
      try {
        if (typeof window !== 'undefined' && resolvedPage !== 'intro') {
          const targetHash = `#${resolvedPage}`;
          if (window.location.hash !== targetHash) {
            window.history.pushState({ page: resolvedPage }, '', targetHash);
          }
        }
      } catch {
        // Ignore history errors in sandboxed iframes
      }
      notifyParentWindow({ type: 'navigate', page: resolvedPage });
    },
    [activeNavLockPage]
  );

  // Immediately clear active navigation lock and redirect back to home/booking screen on cancel or completion
  const handleImmediateReturnToScreen = useCallback(
    (role: 'driver' | 'customer', targetPage: AppPage) => {
      if (role === 'driver') {
        setBgDriverActiveRide(null);
      } else {
        setBgPassengerRide(null);
        setPassengerTrackingActive(false);
      }
      setPage(targetPage);
      try {
        if (typeof window !== 'undefined' && targetPage !== 'intro') {
          const targetHash = `#${targetPage}`;
          if (window.location.hash !== targetHash) {
            window.history.pushState({ page: targetPage }, '', targetHash);
          }
        }
      } catch {
        // Ignore history errors in sandboxed iframes
      }
      notifyParentWindow({ type: 'navigate', page: targetPage });
    },
    []
  );

  // Immediately override passive views whenever an active driver or passenger navigation session is live
  useEffect(() => {
    if (!activeNavLockPage) return;
    if (page === 'intro' || page === 'home' || page === 'promos') {
      setIntroAutoAdvance(false);
      navigateToPage(activeNavLockPage);
    }
  }, [activeNavLockPage, page, navigateToPage]);

  // Keep the driver's background audio/MediaSession/WakeLock voiceover channel warm even when
  // the online driver temporarily switches to Home/Customer/Promos or minimizes the app.
  const signedInUserIsOnlineDriver = Boolean(
    user && onlineDrivers.some((d) => d.uid === user.uid && d.isOnline)
  );
  useEffect(() => {
    if (page === 'driver') {
      setBgDriverOffer(null);
    }
    if (signedInUserIsOnlineDriver) {
      setDriverAudioChannelOnline(true);
      const unlockOnce = () => {
        primeDriverAudioChannel();
      };
      window.addEventListener('pointerdown', unlockOnce, { passive: true, once: true });
      window.addEventListener('touchstart', unlockOnce, { passive: true, once: true });
      return () => {
        window.removeEventListener('pointerdown', unlockOnce);
        window.removeEventListener('touchstart', unlockOnce);
      };
    }
  }, [page, signedInUserIsOnlineDriver]);

  // Background one-shot real-time listener for incoming 'pending' ride documents when an online
  // driver is on another tab or app is minimized. Strictly suppressed while driver has an active locked ride.
  useEffect(() => {
    if (!user || !signedInUserIsOnlineDriver || page === 'driver' || bgDriverActiveRide) {
      setBgDriverOffer(null);
      return;
    }

    const driverRecord = onlineDrivers.find((d) => d.uid === user.uid);
    const myVehicleType = driverRecord?.vehicleType || 'car';

    const targetedQuery = query(
      collection(db, 'rides'),
      where('currentOfferDriverId', '==', user.uid),
      limit(20)
    );
    const openPendingQuery = query(
      collection(db, 'rides'),
      where('status', '==', 'pending'),
      limit(30)
    );

    const targetedMap = new Map<string, RideRecord>();
    const openMap = new Map<string, RideRecord>();

    const reconcile = () => {
      const now = Date.now();
      const combined = new Map<string, RideRecord>();
      openMap.forEach((r, id) => combined.set(id, r));
      targetedMap.forEach((r, id) => combined.set(id, r));

      const valid: RideRecord[] = [];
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
        valid.push(offer);
      });

      if (valid.length === 0) {
        setBgDriverOffer(null);
        emitDriverAudioEvent({ type: 'silence_offer' });
        return;
      }

      valid.sort((a, b) => {
        const aTargeted = a.currentOfferDriverId === user.uid ? 1 : 0;
        const bTargeted = b.currentOfferDriverId === user.uid ? 1 : 0;
        if (aTargeted !== bTargeted) return bTargeted - aTargeted;
        return (b.offerExpiresAt || 0) - (a.offerExpiresAt || 0);
      });

      const offer = valid[0];
      setBgDriverOffer(offer);

      const alreadyNotifiedRemote =
        Array.isArray(offer.notifiedDriverIds) && offer.notifiedDriverIds.includes(user.uid);

      if (!hasDriverNotifiedOffer(offer.id) && !alreadyNotifiedRemote) {
        markDriverNotifiedOffer(offer.id);
        emitDriverAudioEvent({
          type: 'incoming_offer',
          rideId: offer.id,
          customerName: offer.customerName,
          priceZmw: offer.priceZmw,
          pickupName: offer.pickupName,
          dropoffName: offer.dropoffName,
          customerPhoto: offer.customerPhoto,
          onNotificationOpen: () => {
            setFocusedDriverRideId(offer.id);
            navigateToPage('driver');
          },
        });

        // Persist acknowledgment immediately to Firestore so switching to DriverView or DB updates NEVER re-trigger
        const prevNotified = Array.isArray(offer.notifiedDriverIds)
          ? offer.notifiedDriverIds
          : [];
        const nextNotified = prevNotified.includes(user.uid)
          ? prevNotified
          : [...prevNotified, user.uid].slice(-20);
        void updateDoc(doc(db, 'rides', offer.id), {
          notificationSent: true,
          notifiedDriverIds: nextNotified,
          updatedAt: serverTimestamp(),
        }).catch(() => {
          // Local lock already guards against replay
        });
      }
    };

    const unsubTargeted = onSnapshot(
      targetedQuery,
      (snap) => {
        targetedMap.clear();
        snap.forEach((docSnap) => {
          targetedMap.set(docSnap.id, {
            id: docSnap.id,
            ...(docSnap.data() as Omit<RideRecord, 'id'>),
          });
        });
        reconcile();
      },
      () => {}
    );
    const unsubOpen = onSnapshot(
      openPendingQuery,
      (snap) => {
        openMap.clear();
        snap.forEach((docSnap) => {
          openMap.set(docSnap.id, {
            id: docSnap.id,
            ...(docSnap.data() as Omit<RideRecord, 'id'>),
          });
        });
        reconcile();
      },
      () => {}
    );

    return () => {
      unsubTargeted();
      unsubOpen();
    };
  }, [user, signedInUserIsOnlineDriver, onlineDrivers, page, bgDriverActiveRide, navigateToPage]);

  // Immediately drop & silence background driver offers when another driver atomically locks the ride via SSE
  useEffect(() => {
    const uid = user?.uid;
    if (!uid) return;
    return subscribeToRideLockEvents((event) => {
      if (event.lockedByDriverId === uid) return;
      markDriverHandledOffer(event.rideId);
      setBgDriverOffer((curr) => (curr && curr.id === event.rideId ? null : curr));
      emitDriverAudioEvent({ type: 'silence_offer', rideId: event.rideId });
    });
  }, [user?.uid]);

  // Synchronous cancellation sync: immediately terminate all global cached ride states the moment
  // any booking is cancelled so background monitors can never re-dispatch or loop the cancelled ride.
  useEffect(() => {
    return subscribeToRideCancellationEvents((cancelledRideId) => {
      setBgPassengerPendingRide((curr) => (curr?.id === cancelledRideId ? null : curr));
      setBgPassengerRide((curr) => {
        if (curr?.id === cancelledRideId) {
          setPassengerTrackingActive(false);
          closePassengerProximityNotification(cancelledRideId);
          return null;
        }
        return curr;
      });
      setBgDriverActiveRide((curr) => (curr?.id === cancelledRideId ? null : curr));
      setBgDriverOffer((curr) => {
        if (curr?.id === cancelledRideId) {
          emitDriverAudioEvent({ type: 'silence_offer', rideId: cancelledRideId });
          return null;
        }
        return curr;
      });
    });
  }, []);

  // Global Unblockable Passenger Pending-Ride Monitor:
  // Operates continuously and independently of UI transitions or persistent HUD locks so pending/searching/offered
  // rides are always dynamically matched & escalated across all online vehicle categories without interruption.
  useEffect(() => {
    if (!user?.uid) {
      setBgPassengerPendingRide(null);
      return;
    }
    const q = query(
      collection(db, 'rides'),
      where('customerId', '==', user.uid),
      limit(50)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list: RideRecord[] = [];
        snap.forEach((docSnap) => {
          const r = { id: docSnap.id, ...(docSnap.data() as Omit<RideRecord, 'id'>) };
          if (
            isPreAcceptanceStatus(r.status) &&
            !r.dispatchLocked &&
            !r.driverId &&
            !isRidePermanentlyCancelled(r.id)
          ) {
            list.push(r);
          }
        });
        setBgPassengerPendingRide(list[0] ?? null);
      },
      () => {}
    );
    return unsub;
  }, [user?.uid]);

  // Continuous background dispatch & timeout escalation for any active pending/searching/offered passenger ride
  useEffect(() => {
    if (!user?.uid || !bgPassengerPendingRide) return;
    if (bgPassengerPendingRide.dispatchLocked || bgPassengerPendingRide.driverId) return;

    const hasTargetedDriver =
      typeof bgPassengerPendingRide.currentOfferDriverId === 'string' &&
      bgPassengerPendingRide.currentOfferDriverId.trim() !== '';

    if (
      bgPassengerPendingRide.status === 'searching' ||
      (bgPassengerPendingRide.status === 'pending' && !hasTargetedDriver)
    ) {
      if (availableDrivers.length === 0) return;
      void dispatchSearchingRideAtomically({
        rideId: bgPassengerPendingRide.id,
        customerId: user.uid,
        freeDrivers: availableDrivers,
      });
      return;
    }

    if (
      (bgPassengerPendingRide.status === 'pending' ||
        bgPassengerPendingRide.status === 'offered') &&
      hasTargetedDriver &&
      typeof bgPassengerPendingRide.offerExpiresAt === 'number' &&
      bgPassengerPendingRide.offerExpiresAt > 0
    ) {
      const remainingMs = bgPassengerPendingRide.offerExpiresAt - Date.now();
      if (remainingMs <= 0) {
        void reDispatchTimedOutOfferAtomically({
          rideId: bgPassengerPendingRide.id,
          customerId: user.uid,
          freeDrivers: availableDrivers,
        });
        return;
      }
      const timer = window.setTimeout(() => {
        void reDispatchTimedOutOfferAtomically({
          rideId: bgPassengerPendingRide.id,
          customerId: user.uid,
          freeDrivers: availableDrivers,
        });
      }, remainingMs + 150);
      return () => window.clearTimeout(timer);
    }
  }, [user?.uid, bgPassengerPendingRide, availableDrivers]);

  // Authoritative Reconnection Recovery:
  // On startup, network reconnect ('online'), or returning to foreground ('visibilitychange'),
  // immediately flush queued offline transitions, refresh live driver coordinates, and fetch
  // the authoritative active ride from Firestore so neither driver nor passenger ever drops to idle.
  const runAuthoritativeReconnectionRecovery = useCallback(async () => {
    void refreshLiveDriverCoordinates();
    if (!user?.uid) {
      await flushOfflineRideTransitions();
      return;
    }
    const [driverRes, passengerRes] = await Promise.all([
      fetchActiveRideForReconnection('driver', user.uid),
      fetchActiveRideForReconnection('customer', user.uid),
    ]);
    if (driverRes.ride && isActiveTrackingStatus(driverRes.ride.status)) {
      setBgDriverActiveRide(driverRes.ride);
    } else if (driverRes.authoritative) {
      setBgDriverActiveRide(null);
    }

    if (passengerRes.ride) {
      if (isActiveTrackingStatus(passengerRes.ride.status)) {
        setBgPassengerRide(passengerRes.ride);
        setBgPassengerPendingRide(null);
      } else if (isPreAcceptanceStatus(passengerRes.ride.status)) {
        setBgPassengerPendingRide(passengerRes.ride);
        setBgPassengerRide(null);
      }
    } else if (passengerRes.authoritative) {
      setBgPassengerRide(null);
      setBgPassengerPendingRide(null);
    }
  }, [user?.uid]);

  useEffect(() => {
    void runAuthoritativeReconnectionRecovery();
    const onOnline = () => {
      void runAuthoritativeReconnectionRecovery();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void runAuthoritativeReconnectionRecovery();
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [runAuthoritativeReconnectionRecovery]);

  // Hydrate recovered active rides immediately on startup/reconnect so passive views never flash
  useEffect(() => {
    if (!user?.uid) {
      setBgDriverActiveRide(null);
      setBgPassengerRide(null);
      return;
    }
    const driverRecovered = loadRideRecoverySnapshot('driver', user.uid);
    if (
      driverRecovered?.ride &&
      isActiveTrackingStatus(driverRecovered.ride.status) &&
      !isRidePermanentlyCancelled(driverRecovered.ride.id)
    ) {
      setBgDriverActiveRide((curr) => curr ?? driverRecovered.ride);
    }
    const passengerRecovered = loadRideRecoverySnapshot('customer', user.uid);
    if (
      passengerRecovered?.ride &&
      !isRidePermanentlyCancelled(passengerRecovered.ride.id)
    ) {
      if (isActiveTrackingStatus(passengerRecovered.ride.status)) {
        setBgPassengerRide((curr) => curr ?? passengerRecovered.ride);
      } else if (isPreAcceptanceStatus(passengerRecovered.ride.status)) {
        setBgPassengerPendingRide((curr) => curr ?? passengerRecovered.ride);
      }
    }
  }, [user?.uid]);

  // Global active driver ride monitor (enforces Non-Interference & never wipes active ride on offline cache miss)
  useEffect(() => {
    if (!user?.uid) {
      setBgDriverActiveRide(null);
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
        const activeList: RideRecord[] = [];
        snap.forEach((docSnap) => {
          const r = { id: docSnap.id, ...(docSnap.data() as Omit<RideRecord, 'id'>) };
          if (isActiveTrackingStatus(r.status) && !isRidePermanentlyCancelled(r.id)) {
            activeList.push(r);
          }
        });
        setBgDriverActiveRide(activeList[0] ?? null);
      },
      () => {}
    );
    return unsub;
  }, [user?.uid]);

  useEffect(() => {
    if (!user?.uid) {
      setBgPassengerRide(null);
      setPassengerTrackingActive(false);
      return;
    }
    const q = query(
      collection(db, 'rides'),
      where('customerId', '==', user.uid),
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
        const activeList: RideRecord[] = [];
        snap.forEach((docSnap) => {
          const r = { id: docSnap.id, ...(docSnap.data() as Omit<RideRecord, 'id'>) };
          if (isActiveTrackingStatus(r.status) && !isRidePermanentlyCancelled(r.id)) {
            activeList.push(r);
          }
        });
        const ride = activeList[0] ?? null;
        setBgPassengerRide(ride);

        const waitingForPickup = Boolean(ride && isPickupPhaseStatus(ride.status));
        setPassengerTrackingActive(waitingForPickup);
        if (!waitingForPickup && ride?.id) {
          closePassengerProximityNotification(ride.id);
        }
      },
      () => {}
    );
    return unsub;
  }, [user?.uid]);

  // Trigger once-per-ride passenger acceptance alert (voiceover + background OS notification)
  // stating the driver's name and exact remaining minutes to arrive and pick up the passenger.
  useEffect(() => {
    if (!bgPassengerRide || !bgPassengerRide.driverId || !isPickupPhaseStatus(bgPassengerRide.status)) {
      return;
    }
    const driverMatch = onlineDrivers.find((d) => d.uid === bgPassengerRide.driverId);
    const roadKm =
      driverMatch &&
      Number.isFinite(driverMatch.lat) &&
      Number.isFinite(driverMatch.lng) &&
      Number.isFinite(bgPassengerRide.pickupLat) &&
      Number.isFinite(bgPassengerRide.pickupLng)
        ? haversineKm(
            { lat: driverMatch.lat, lng: driverMatch.lng },
            { lat: bgPassengerRide.pickupLat, lng: bgPassengerRide.pickupLng }
          ) * 1.25
        : null;
    const rideVehicleType =
      bgPassengerRide.driverVehicleType || bgPassengerRide.requestedVehicleType || 'car';
    const speedKmh =
      rideVehicleType === 'motorcycle'
        ? 30
        : rideVehicleType === 'truck'
          ? 24
          : 28;
    const computedEtaMins =
      typeof bgPassengerRide.pickupEtaMins === 'number' &&
      Number.isFinite(bgPassengerRide.pickupEtaMins) &&
      bgPassengerRide.pickupEtaMins > 0
        ? Math.max(1, Math.round(bgPassengerRide.pickupEtaMins))
        : roadKm !== null
          ? Math.max(1, Math.round((roadKm / speedKmh) * 60))
          : 3;

    triggerPassengerRideAcceptedAlert({
      rideId: bgPassengerRide.id,
      driverName: bgPassengerRide.driverName || driverMatch?.displayName || 'your driver',
      driverCar: bgPassengerRide.driverCar || driverMatch?.carModel,
      driverPlate: bgPassengerRide.driverPlate || driverMatch?.carPlate,
      vehicleLabel:
        rideVehicleType === 'motorcycle'
          ? 'motorbike'
          : rideVehicleType === 'truck'
            ? 'ride truck'
            : 'taxi car',
      pickupName: bgPassengerRide.pickupName,
      etaMins: computedEtaMins,
      driverPhoto: bgPassengerRide.driverPhoto || driverMatch?.driverPhoto,
      onNotificationOpen: () => navigateToPage('customer'),
    });
  }, [bgPassengerRide, onlineDrivers, navigateToPage]);

  // Trigger local device ringtone + voiceover ("Your driver has arrived.") + background OS push
  // the exact moment the assigned driver's coordinates enter the passenger's pickup geofence.
  useEffect(() => {
    if (!bgPassengerRide || !bgPassengerRide.driverId || !isPickupPhaseStatus(bgPassengerRide.status)) {
      return;
    }
    const driverStream = liveDriverPool.liveBackendLocations[bgPassengerRide.driverId];
    const driverMatch = onlineDrivers.find((d) => d.uid === bgPassengerRide.driverId);
    const rideDocDriverCoord =
      typeof bgPassengerRide.driverLat === 'number' &&
      typeof bgPassengerRide.driverLng === 'number' &&
      Number.isFinite(bgPassengerRide.driverLat) &&
      Number.isFinite(bgPassengerRide.driverLng)
        ? { lat: bgPassengerRide.driverLat, lng: bgPassengerRide.driverLng }
        : null;
    const driverCoord =
      rideDocDriverCoord ??
      (driverStream &&
      driverStream.role === 'driver' &&
      Number.isFinite(driverStream.lat) &&
      Number.isFinite(driverStream.lng)
        ? { lat: driverStream.lat, lng: driverStream.lng }
        : driverMatch && Number.isFinite(driverMatch.lat) && Number.isFinite(driverMatch.lng)
          ? { lat: driverMatch.lat, lng: driverMatch.lng }
          : null);

    const customerStream = user?.uid ? liveDriverPool.liveBackendLocations[user.uid] : undefined;
    const customerLiveCoord =
      customerStream &&
      customerStream.role === 'customer' &&
      Number.isFinite(customerStream.lat) &&
      Number.isFinite(customerStream.lng)
        ? { lat: customerStream.lat, lng: customerStream.lng }
        : null;
    const ridePinCoord =
      Number.isFinite(bgPassengerRide.pickupLat) && Number.isFinite(bgPassengerRide.pickupLng)
        ? { lat: bgPassengerRide.pickupLat, lng: bgPassengerRide.pickupLng }
        : null;

    const distToPin =
      driverCoord && ridePinCoord
        ? Math.round(computeGeodeticDistanceMeters(driverCoord, ridePinCoord))
        : null;
    const distToLiveCustomer =
      driverCoord && customerLiveCoord
        ? Math.round(computeGeodeticDistanceMeters(driverCoord, customerLiveCoord))
        : null;
    const distMeters =
      distToPin !== null && distToLiveCustomer !== null
        ? Math.min(distToPin, distToLiveCustomer)
        : distToLiveCustomer ?? distToPin;

    const driverTriggeredAlert = Boolean(
      bgPassengerRide.passengerArrivalAlert ||
        (typeof bgPassengerRide.passengerArrivalAlertAt === 'number' &&
          bgPassengerRide.passengerArrivalAlertAt > 0)
    );
    const enteredPickupZone =
      driverTriggeredAlert ||
      bgPassengerRide.status === 'arriving' ||
      bgPassengerRide.pickupEtaMins === 0 ||
      (distMeters !== null && distMeters <= PICKUP_ZONE_RADIUS_METERS);

    if (enteredPickupZone) {
      triggerPassengerDriverNearbyAlert({
        rideId: bgPassengerRide.id,
        driverName: bgPassengerRide.driverName,
        driverCar: bgPassengerRide.driverCar,
        driverPlate: bgPassengerRide.driverPlate,
        pickupName: bgPassengerRide.pickupName,
        distanceMeters: distMeters,
        driverPhoto: bgPassengerRide.driverPhoto,
        alertKey:
          typeof bgPassengerRide.passengerArrivalAlertAt === 'number' &&
          bgPassengerRide.passengerArrivalAlertAt > 0
            ? bgPassengerRide.passengerArrivalAlertAt
            : undefined,
        onNotificationOpen: () => navigateToPage('customer'),
      });
    }
  }, [bgPassengerRide, onlineDrivers, liveDriverPool.liveBackendLocations, user?.uid, navigateToPage]);

  // Listen for Service Worker notification clicks to load the EXACT rideId straight into DriverView or CustomerView
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      if (event?.data?.type === 'OPEN_DRIVER_RIDE_OFFER') {
        const incomingRideId =
          typeof event?.data?.rideId === 'string' ? event.data.rideId.trim() : '';
        if (incomingRideId) {
          setFocusedDriverRideId(incomingRideId);
        }
        navigateToPage('driver');
      } else if (event?.data?.type === 'OPEN_CUSTOMER_ACTIVE_RIDE') {
        navigateToPage('customer');
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', onSwMessage);
    };
  }, [navigateToPage]);

  const handleFocusedDriverRideConsumed = useCallback(() => {
    setFocusedDriverRideId(null);
    if (typeof window !== 'undefined') {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has('rideId')) {
          url.searchParams.delete('rideId');
          window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash || '#driver'}`);
        }
      } catch {
        // Ignore history restrictions in embedded frames
      }
    }
  }, []);

  useEffect(() => {
    notifyParentWindow({ type: 'ready', page });
    const handleHashOrPop = () => {
      try {
        const hashRaw = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase() as AppPage;
        if (VALID_PAGES.has(hashRaw)) {
          setPage(hashRaw);
        }
      } catch {
        // Ignore
      }
    };
    window.addEventListener('hashchange', handleHashOrPop);
    window.addEventListener('popstate', handleHashOrPop);
    return () => {
      window.removeEventListener('hashchange', handleHashOrPop);
      window.removeEventListener('popstate', handleHashOrPop);
    };
  }, [page]);

  const isMainAdmin = Boolean(
    user?.email &&
      user.emailVerified &&
      user.email.trim().toLowerCase() === MAIN_ADMIN_EMAIL.toLowerCase()
  );

  // Live listener for signed-in Assistant Admin profile (status, role, position, congratsSeen, and 1-3 assignedTasks)
  useEffect(() => {
    if (!user?.email || !user.emailVerified || isMainAdmin) {
      setHelperAdminProfile(null);
      setCongratsDismissedLocal(false);
      return;
    }
    const emailLower = user.email.trim().toLowerCase();
    const unsub = onSnapshot(
      doc(db, 'admins', emailLower),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as AdminUser;
          if (data.role === 'admin' || data.role === 'super_admin') {
            setHelperAdminProfile(data);
            return;
          }
        }
        setHelperAdminProfile(null);
      },
      () => {
        setHelperAdminProfile(null);
      }
    );
    return unsub;
  }, [user, isMainAdmin]);

  // Only APPROVED Assistant Admins receive active Admin privileges & panel access
  const isHelperAdmin = Boolean(
    helperAdminProfile && helperAdminProfile.status !== 'pending'
  );
  const isAppAdmin = isMainAdmin || isHelperAdmin;

  const showAssistantCongratsModal = Boolean(
    !isMainAdmin &&
      user?.emailVerified &&
      helperAdminProfile &&
      helperAdminProfile.status === 'approved' &&
      helperAdminProfile.congratsSeen === false &&
      !congratsDismissedLocal
  );

  const handleAcknowledgeAssistantCongrats = useCallback(
    async (openPanel: boolean) => {
      setCongratsDismissedLocal(true);
      const emailLower = user?.email?.trim().toLowerCase();
      if (emailLower) {
        try {
          await updateDoc(doc(db, 'admins', emailLower), {
            congratsSeen: true,
          });
        } catch {
          // Local dismissal already applied
        }
      }
      if (openPanel) {
        if (helperAdminProfile?.assignedTasks?.length) {
          setAdminFocusSection(helperAdminProfile.assignedTasks[0]);
        }
        navigateToPage('admin');
      }
    },
    [user?.email, helperAdminProfile?.assignedTasks, navigateToPage]
  );

  const canAdminAccess = useCallback(
    (task: AdminTaskKey): boolean => {
      if (isMainAdmin) return true;
      if (!isHelperAdmin || !helperAdminProfile) return false;
      if (!Array.isArray(helperAdminProfile.assignedTasks) || helperAdminProfile.assignedTasks.length === 0) {
        return true;
      }
      return helperAdminProfile.assignedTasks.includes(task);
    },
    [isMainAdmin, isHelperAdmin, helperAdminProfile]
  );

  // Always-on real-time Notification Alarm listeners scoped to the Admin's allowed tasks.
  // Queries promo_codes WITHOUT orderBy or status filter so legacy/missing-timestamp/non-rejected
  // unapproved promo codes are NEVER silently dropped!
  useEffect(() => {
    if (!isAppAdmin) {
      setLivePendingPromos([]);
      setOptimisticPendingPromos([]);
      setLivePendingSubs([]);
      setOptimisticPendingSubs([]);
      setPendingDriversCount(0);
      setPendingAssistantsCount(0);
      setUnreadAlertsCount(0);
      return;
    }

    const canSeePromos = canAdminAccess('promos') || canAdminAccess('alerts');
    const canSeeSubs = canAdminAccess('subscriptions') || canAdminAccess('alerts');
    const canSeeDrivers = canAdminAccess('drivers') || canAdminAccess('alerts');
    const canSeeAlerts = canAdminAccess('alerts');

    const unsubPromos = canSeePromos
      ? onSnapshot(
          query(collection(db, 'promo_codes'), limit(pendingPromoLimit)),
          (snap) => {
            const list = snap.docs
              .map((d) => ({
                id: d.id,
                ...(d.data() as Omit<PromoCodeRecord, 'id'>),
              }))
              .filter((p) => shouldForwardPromoForApproval(p, true));
            setLivePendingPromos(list);
            const liveIds = new Set(list.map((p) => p.id));
            setOptimisticPendingPromos((prev) => prev.filter((p) => !liveIds.has(p.id)));
            if (snap.size >= pendingPromoLimit) {
              setPendingPromoLimit((prev) => prev + 500);
            }
          },
          () => {}
        )
      : (() => {
          setLivePendingPromos([]);
          setOptimisticPendingPromos([]);
          return () => {};
        })();

    const unsubSubs = canSeeSubs
      ? onSnapshot(
          query(
            collection(db, 'subscriptions'),
            where('status', 'in', ['pending', 'code_issued']),
            limit(200)
          ),
          (snap) => {
            const list = snap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<SubscriptionRecord, 'id'>),
            }));
            setLivePendingSubs(list);
            const liveIds = new Set(list.map((s) => s.id));
            setOptimisticPendingSubs((prev) => prev.filter((s) => !liveIds.has(s.id)));
          },
          () => {}
        )
      : (() => {
          setLivePendingSubs([]);
          setOptimisticPendingSubs([]);
          return () => {};
        })();

    const unsubDrivers = canSeeDrivers
      ? onSnapshot(
          query(collection(db, 'drivers'), where('status', '==', 'pending'), limit(100)),
          (snap) => setPendingDriversCount(snap.size),
          () => {}
        )
      : (() => {
          setPendingDriversCount(0);
          return () => {};
        })();

    const unsubPendingAssistants = isMainAdmin
      ? onSnapshot(
          query(collection(db, 'admins'), where('status', '==', 'pending'), limit(50)),
          (snap) => setPendingAssistantsCount(snap.size),
          () => {}
        )
      : (() => {
          setPendingAssistantsCount(0);
          return () => {};
        })();

    const unsubAlerts = canSeeAlerts
      ? onSnapshot(
          query(collection(db, 'admin_alerts'), where('read', '==', false), limit(100)),
          (snap) => setUnreadAlertsCount(snap.size),
          () => {}
        )
      : (() => {
          setUnreadAlertsCount(0);
          return () => {};
        })();

    return () => {
      unsubPromos();
      unsubSubs();
      unsubDrivers();
      unsubPendingAssistants();
      unsubAlerts();
    };
  }, [isAppAdmin, isMainAdmin, pendingPromoLimit, canAdminAccess]);

  const instantPendingPromos = (() => {
    const map = new Map<string, PromoCodeRecord>();
    for (const p of livePendingPromos) map.set(p.id, p);
    for (const p of optimisticPendingPromos) {
      if (!map.has(p.id) && shouldForwardPromoForApproval(p, true)) {
        map.set(p.id, p);
      }
    }
    return Array.from(map.values());
  })();

  const instantPendingSubs = (() => {
    const map = new Map<string, SubscriptionRecord>();
    for (const s of livePendingSubs) map.set(s.id, s);
    for (const s of optimisticPendingSubs) {
      if (!map.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values());
  })();

  const totalAdminAlarmCount =
    (canAdminAccess('promos') || canAdminAccess('alerts') ? instantPendingPromos.length : 0) +
    (canAdminAccess('subscriptions') || canAdminAccess('alerts') ? instantPendingSubs.length : 0) +
    (canAdminAccess('drivers') || canAdminAccess('alerts') ? pendingDriversCount : 0) +
    (isMainAdmin ? pendingAssistantsCount : 0) +
    (canAdminAccess('alerts') ? unreadAlertsCount : 0);

  const handleOptimisticPromoCreated = useCallback((promo: PromoCodeRecord) => {
    if (!shouldForwardPromoForApproval(promo, true)) return;
    setOptimisticPendingPromos((prev) => [promo, ...prev.filter((p) => p.id !== promo.id)]);
  }, []);

  const handlePromoStatusChanged = useCallback((promoId: string) => {
    setOptimisticPendingPromos((prev) => prev.filter((p) => p.id !== promoId));
    setLivePendingPromos((prev) => prev.filter((p) => p.id !== promoId));
  }, []);

  const handleOptimisticSubCreated = useCallback((sub: SubscriptionRecord) => {
    setOptimisticPendingSubs((prev) => [sub, ...prev.filter((s) => s.id !== sub.id)]);
  }, []);

  const handleSubResolved = useCallback((subId: string) => {
    setOptimisticPendingSubs((prev) => prev.filter((s) => s.id !== subId));
    setLivePendingSubs((prev) => prev.filter((s) => s.id !== subId));
    clearNotifiedSubscriptionKey(subId);
  }, []);

  // Immediate Admin Escalation Notification Channel:
  // Whenever a driver submits or updates a subscription renewal (especially after an expired/inactive period),
  // immediately play an alert chime, dispatch an OS push notification, and surface a 1-click Review & Approve banner.
  const canReviewSubscriptions = Boolean(
    isAppAdmin && (canAdminAccess('subscriptions') || canAdminAccess('alerts'))
  );

  useEffect(() => {
    if (!canReviewSubscriptions) return;
    requestAdminNotificationPermission();
  }, [canReviewSubscriptions]);

  useEffect(() => {
    if (!canReviewSubscriptions || instantPendingSubs.length === 0) return;
    for (const sub of instantPendingSubs) {
      const updatedTs =
        typeof (sub.updatedAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
          ? (sub.updatedAt as { toMillis: () => number }).toMillis()
          : typeof sub.updatedAt === 'number'
            ? sub.updatedAt
            : 0;
      const versionKey = `${sub.id}:${sub.planType || 'weekly'}:${updatedTs}`;
      const isExpiredRenewal = Boolean(
        sub.momoReference && sub.momoReference.toUpperCase().includes('EXPIRED')
      );
      notifyAdminSubscriptionEscalation(
        {
          subscriptionId: sub.id,
          driverName: sub.driverName || 'Driver',
          driverCar: sub.driverCar,
          planType: sub.planType,
          amountZmw: sub.amountZmw,
          isExpiredRenewal,
          onReviewClick: () => {
            setAdminFocusSection('subscriptions');
            navigateToPage('admin');
          },
        },
        versionKey
      );
    }
  }, [canReviewSubscriptions, instantPendingSubs, navigateToPage]);

  const urgentAdminRenewalBannerSub = useMemo<SubscriptionRecord | null>(() => {
    if (!canReviewSubscriptions || instantPendingSubs.length === 0) return null;
    const sorted = [...instantPendingSubs].sort((a, b) => {
      const aExp = a.momoReference?.toUpperCase().includes('EXPIRED') ? 1 : 0;
      const bExp = b.momoReference?.toUpperCase().includes('EXPIRED') ? 1 : 0;
      if (aExp !== bExp) return bExp - aExp;
      const aTs =
        typeof (a.updatedAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
          ? (a.updatedAt as { toMillis: () => number }).toMillis()
          : typeof a.updatedAt === 'number'
            ? a.updatedAt
            : 0;
      const bTs =
        typeof (b.updatedAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
          ? (b.updatedAt as { toMillis: () => number }).toMillis()
          : typeof b.updatedAt === 'number'
            ? b.updatedAt
            : 0;
      return bTs - aTs;
    });
    return (
      sorted.find((sub) => {
        const updatedTs =
          typeof (sub.updatedAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
            ? (sub.updatedAt as { toMillis: () => number }).toMillis()
            : typeof sub.updatedAt === 'number'
              ? sub.updatedAt
              : 0;
        return !dismissedSubBannerKeys.includes(`${sub.id}:${updatedTs}`);
      }) ?? null
    );
  }, [canReviewSubscriptions, instantPendingSubs, dismissedSubBannerKeys]);

  // Live active Homepage Adverts & Promotions (publicly readable on Home page only)
  useEffect(() => {
    const q = query(
      collection(db, 'homepage_adverts'),
      where('status', '==', 'active'),
      limit(30)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<HomepageAdvert, 'id'>),
          }))
          .sort((a, b) => (b.startDate || 0) - (a.startDate || 0));
        setHomepageAdverts(list);
      },
      () => {
        // Keep default fallback promos if collection not yet populated
      }
    );
    return unsub;
  }, []);

  // Auth readiness gate
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        setShowAuthModal(false);
        setAuthError(null);
      }
    });
    return unsub;
  }, []);

  // Live Nakonde pricing sync (public get allowed in rules)
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'settings', 'pricing'),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Partial<PricingSettings>;
          const normalizedAdminPhone =
            !data.adminMomoNumber || data.adminMomoNumber.trim() === '0977 450 210'
              ? DEFAULT_PRICING.adminMomoNumber
              : data.adminMomoNumber;
          setPricing({
            ...DEFAULT_PRICING,
            ...data,
            adminMomoNumber: normalizedAdminPhone,
          });
        }
      },
      () => {
        // Keep default Nakonde pricing if not yet initialized by Admin
      }
    );
    return unsub;
  }, []);

  // Live Admin App Config CMS sync (buttons, intro/home copy, promo banner, feature toggles)
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'settings', 'app_config'),
      (snap) => {
        if (snap.exists()) {
          const next = { ...DEFAULT_APP_CONFIG, ...(snap.data() as Partial<AppConfig>) };
          setAppConfig(next);
          if (!next.showIntroPage) {
            setPage((prev) => (prev === 'intro' ? 'home' : prev));
          }
        }
      },
      () => {
        // Keep default app config if not yet initialized
      }
    );
    return unsub;
  }, []);

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
      setShowAuthModal(false);
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        setAuthError(
          'Google sign-in popup was blocked by this browser or embedded window. Please allow popups or tap "Open in Full Browser to Sign In" below.'
        );
        return;
      }
      if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        setAuthError(
          `Sign-in is not yet authorized for "${host}". Add "${host}" under Firebase Console → Authentication → Settings → Authorized domains.`
        );
        return;
      }
      setAuthError(
        err instanceof Error ? err.message : 'Google sign-in was cancelled or blocked.'
      );
    }
  };

  const handleSignOut = async () => {
    await signOut(auth);
  };

  const navItems: Array<{ id: AppPage; label: string; icon: RealIconName }> = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'customer', label: 'Customer', icon: 'car' },
    { id: 'driver', label: 'Driver', icon: 'moto' },
    ...(appConfig.promoCodesEnabled
      ? [{ id: 'promos' as const, label: appConfig.promoButtonText || 'Promos', icon: 'promoGift' as const }]
      : []),
    { id: 'admin', label: 'Admin', icon: 'shield' },
  ];

  const currentExternalUrl =
    typeof window !== 'undefined' ? window.location.href : 'https://bexpressnakonde.com/';

  return (
    <div className="h-[100dvh] w-full flex flex-col overflow-hidden bg-white text-slate-900">
      {gmpQuotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm shrink-0">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      {/* Classic Blue & White 3-Zone Top Bar (hidden during full-screen Intro) */}
      {page !== 'intro' && (
        <header className="h-14 px-2.5 sm:px-6 border-b border-blue-100 bg-white flex items-center justify-between gap-2 sm:gap-4 shrink-0 z-30">
          {/* Zone 1: Brand Wordmark + Custom Shield Logo */}
          <button
            type="button"
            disabled={Boolean(activeNavLockPage)}
            onClick={() => {
              if (activeNavLockPage) {
                navigateToPage(activeNavLockPage);
                return;
              }
              if (appConfig.showIntroPage && !embedCtx.isEmbeddedApp) {
                setIntroAutoAdvance(false);
                setPage('intro');
              } else {
                navigateToPage('home');
              }
            }}
            className="flex items-center gap-2 whitespace-nowrap shrink-0 text-left disabled:opacity-75 disabled:cursor-not-allowed"
          >
            <img
              src={BRAND_MARK_IMAGE}
              alt="B-Express"
              referrerPolicy="no-referrer"
              className="w-8 h-8 sm:w-10 sm:h-10 object-contain shrink-0"
            />
            <span className="text-sm sm:text-lg font-extrabold tracking-tight text-blue-950 font-display hidden sm:inline">
              B-Express
            </span>
          </button>

          {/* Zone 2: Page & Role Navigation Links (Passive tabs locked while Active Navigation is live) */}
          <nav className="flex items-center gap-1 bg-blue-50 border border-blue-100 p-1 rounded-xl overflow-x-auto max-w-full">
            {navItems.map((tab) => {
              const active = page === tab.id;
              const isPassiveTab = tab.id === 'home' || tab.id === 'promos';
              const isLockedOut = Boolean(activeNavLockPage && isPassiveTab);
              const isLockedActiveNav = Boolean(activeNavLockPage && tab.id === activeNavLockPage);
              const pendingAdminBadge =
                tab.id === 'admin' && isAppAdmin ? totalAdminAlarmCount : 0;
              return (
                <button
                  key={tab.id}
                  type="button"
                  disabled={isLockedOut}
                  title={
                    isLockedOut
                      ? 'Active navigation is locked until the current ride completes or is cancelled'
                      : undefined
                  }
                  onClick={() => {
                    if (isLockedOut) return;
                    if (tab.id === 'admin') {
                      if (pendingAdminBadge > 0 && canAdminAccess('alerts')) {
                        setAdminFocusSection('alerts');
                      } else if (!isMainAdmin && helperAdminProfile?.assignedTasks?.length) {
                        setAdminFocusSection(helperAdminProfile.assignedTasks[0]);
                      } else {
                        setAdminFocusSection(undefined);
                      }
                    }
                    navigateToPage(tab.id);
                  }}
                  className={`px-2 sm:px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                    isLockedOut
                      ? 'text-slate-400 opacity-50 cursor-not-allowed'
                      : active
                        ? 'bg-blue-700 text-white shadow-sm'
                        : 'text-blue-900 hover:bg-blue-100/70'
                  }`}
                >
                  <RealIcon name={tab.icon} alt={tab.label} className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
                  <span>{tab.label}</span>
                  {isLockedActiveNav && (
                    <span className="px-1.5 py-0.5 rounded-md bg-emerald-500 text-slate-950 font-mono text-[9px] font-extrabold leading-none">
                      NAV
                    </span>
                  )}
                  {pendingAdminBadge > 0 && (
                    <span className="px-1.5 py-0.5 rounded-md bg-red-600 text-white font-mono text-[10px] font-extrabold leading-none inline-flex items-center gap-0.5">
                      <BellRing className="w-2.5 h-2.5" />
                      {pendingAdminBadge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Install App (PWA) + Account Action */}
          <div className="flex items-center gap-1.5 shrink-0">
            <PWAInstallButton />
            {user ? (
              <button
                type="button"
                onClick={handleSignOut}
                title={`Signed in as ${user.email}`}
                className="min-h-[38px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-950 text-xs font-bold flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
              >
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'User'}
                    referrerPolicy="no-referrer"
                    className="w-5 h-5 rounded-full object-cover border border-blue-300"
                  />
                ) : null}
                <span className="hidden md:inline max-w-[110px] truncate">
                  {user.displayName?.split(' ')[0] || 'Account'}
                </span>
                <LogOut className="w-3.5 h-3.5 text-rose-600" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setShowAuthModal(true)}
                className="min-h-[38px] px-3 sm:px-4 py-1.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-extrabold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 shadow-xs"
              >
                <LogIn className="w-3.5 h-3.5 text-emerald-300" />
                Sign In
              </button>
            )}
          </div>
        </header>
      )}

      {/* Immediate Urgent Admin Notification Banner for Driver Subscription Renewal Escalations */}
      {urgentAdminRenewalBannerSub && page !== 'admin' && !activeNavLockPage && (
        <div className="bg-red-700 text-white px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shrink-0 z-40 shadow-md border-b border-red-800">
          <div className="flex items-center gap-2 text-xs font-extrabold min-w-0">
            <BellRing className="w-4 h-4 shrink-0 text-amber-300" />
            <span className="truncate">
              {urgentAdminRenewalBannerSub.momoReference?.toUpperCase().includes('EXPIRED')
                ? 'URGENT Renewal Escalation: '
                : 'Subscription Approval Needed: '}
              {urgentAdminRenewalBannerSub.driverName} ·{' '}
              {urgentAdminRenewalBannerSub.planType === 'monthly' ? 'Monthly (30d)' : 'Weekly (7d)'} (K
              {Math.round(urgentAdminRenewalBannerSub.amountZmw ?? 0)}) — Driver Dispatch Locked
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setAdminFocusSection('subscriptions');
                navigateToPage('admin');
              }}
              className="px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold shrink-0"
            >
              Review &amp; Approve Now
            </button>
            <button
              type="button"
              onClick={() => {
                const updatedTs =
                  typeof (urgentAdminRenewalBannerSub.updatedAt as { toMillis?: () => number } | undefined)?.toMillis === 'function'
                    ? (urgentAdminRenewalBannerSub.updatedAt as { toMillis: () => number }).toMillis()
                    : typeof urgentAdminRenewalBannerSub.updatedAt === 'number'
                      ? urgentAdminRenewalBannerSub.updatedAt
                      : 0;
                setDismissedSubBannerKeys((prev) => [
                  ...prev,
                  `${urgentAdminRenewalBannerSub.id}:${updatedTs}`,
                ]);
              }}
              aria-label="Dismiss notification banner"
              className="p-1 rounded-lg bg-white/15 hover:bg-white/25 text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Background Driver Offer Banner when online driver is viewing another tab */}
      {bgDriverOffer && page !== 'driver' && (
        <div className="bg-amber-400 text-slate-950 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shrink-0 z-40 shadow-sm">
          <div className="flex items-center gap-2 text-xs font-extrabold min-w-0">
            <BellRing className="w-4 h-4 shrink-0" />
            <span className="truncate">
              New Ride Request: {bgDriverOffer.customerName || 'Passenger'} ·{' '}
              {bgDriverOffer.pickupName || 'Nakonde'} (K{Math.round(bgDriverOffer.priceZmw ?? 0)})
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setFocusedDriverRideId(bgDriverOffer.id);
              navigateToPage('driver');
            }}
            className="px-3 py-1 rounded-lg bg-blue-950 hover:bg-blue-900 text-white text-xs font-extrabold shrink-0"
          >
            Open Ride Offer
          </button>
        </div>
      )}

      {/* Persistent Active Passenger Ride Banner when passenger is viewing another tab */}
      {bgPassengerRide && page !== 'customer' && page !== 'driver' && (
        <div
          className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shrink-0 z-40 shadow-sm ${
            bgPassengerRide.status === 'arriving'
              ? 'bg-amber-400 text-slate-950'
              : bgPassengerRide.status === 'picked_up' || bgPassengerRide.status === 'in_progress'
                ? 'bg-emerald-700 text-white'
                : 'bg-blue-700 text-white'
          }`}
        >
          <div className="flex items-center gap-2 text-xs font-extrabold min-w-0">
            <BellRing className="w-4 h-4 shrink-0" />
            <span className="truncate">
              {bgPassengerRide.status === 'arriving'
                ? `Driver Nearby! ${bgPassengerRide.driverName || 'Your driver'} is in your pickup zone at ${bgPassengerRide.pickupName}`
                : bgPassengerRide.status === 'picked_up'
                  ? `Pickup Confirmed · Route Active → ${bgPassengerRide.dropoffName}`
                  : bgPassengerRide.status === 'in_progress'
                    ? `Active Trip Navigation → ${bgPassengerRide.dropoffName}`
                    : `Waiting for Arrival · ${bgPassengerRide.driverName || 'Your driver'} is on the way`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => navigateToPage('customer')}
            className="px-3 py-1 rounded-lg bg-blue-950 hover:bg-blue-900 text-white text-xs font-extrabold shrink-0"
          >
            Track Live Ride
          </button>
        </div>
      )}

      {/* Active Page Viewport */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {page === 'intro' ? (
          <IntroPage
            config={appConfig}
            autoAdvance={introAutoAdvance}
            onEnterApp={(targetPage, category) => {
              setIntroAutoAdvance(false);
              if (category) setPreferredCategory(category);
              navigateToPage(targetPage || 'home');
            }}
          />
        ) : !authReady ? (
          <div className="flex-1 flex items-center justify-center text-sm font-semibold text-blue-700">
            Initializing B-Express Nakonde...
          </div>
        ) : page === 'home' ? (
          <HomeView
            config={appConfig}
            pricing={pricing}
            onlineDrivers={onlineDrivers}
            homepageAdverts={homepageAdverts}
            onNavigate={(nextPage, category) => {
              if (category) setPreferredCategory(category);
              navigateToPage(nextPage);
            }}
          />
        ) : page === 'customer' ? (
          <CustomerView
            user={user}
            pricing={pricing}
            appConfig={appConfig}
            initialCategory={preferredCategory}
            onRequireAuth={() => setShowAuthModal(true)}
            onOpenPromos={() => navigateToPage('promos')}
            onReturnHome={() => handleImmediateReturnToScreen('customer', 'home')}
          />
        ) : page === 'driver' ? (
          <DriverView
            user={user}
            pricing={pricing}
            appConfig={appConfig}
            focusedRideId={focusedDriverRideId}
            onFocusedRideConsumed={handleFocusedDriverRideConsumed}
            onRequireAuth={() => setShowAuthModal(true)}
            onSubscriptionRequested={handleOptimisticSubCreated}
            onReturnHome={() => handleImmediateReturnToScreen('driver', 'driver')}
          />
        ) : page === 'promos' ? (
          <PromoCreatorsView
            user={user}
            config={appConfig}
            onRequireAuth={() => setShowAuthModal(true)}
            onPromoCreated={handleOptimisticPromoCreated}
          />
        ) : (
          <AdminView
            user={user}
            pricing={pricing}
            appConfig={appConfig}
            initialPendingPromos={instantPendingPromos}
            initialPendingSubs={instantPendingSubs}
            initialSection={adminFocusSection}
            onPromoResolved={handlePromoStatusChanged}
            onSubscriptionResolved={handleSubResolved}
            onRequireAuth={() => setShowAuthModal(true)}
            onSignOut={handleSignOut}
          />
        )}
      </div>

      <OfflineIndicator />
      {!activeNavLockPage && (page === 'home' || page === 'promos') && <AndroidInstallBanner />}

      {/* Congratulations Pop-up when an Assistant Admin is Approved by Main Admin (suppressed during Active Navigation) */}
      {!activeNavLockPage && showAssistantCongratsModal && helperAdminProfile && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => void handleAcknowledgeAssistantCongrats(false)}
        >
          <div
            className="bg-white border-2 border-amber-300 rounded-3xl max-w-md w-full overflow-hidden shadow-2xl intro-scale-in"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Celebratory Royal Blue & Gold Header */}
            <div className="bg-gradient-to-br from-blue-950 via-blue-800 to-blue-900 text-white px-6 py-6 text-center relative">
              <button
                type="button"
                onClick={() => void handleAcknowledgeAssistantCongrats(false)}
                aria-label="Close congratulations pop-up"
                className="absolute top-3.5 right-3.5 p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="relative w-20 h-20 mx-auto mb-3">
                <div className="w-20 h-20 rounded-full bg-white p-2.5 shadow-xl ring-4 ring-amber-300/80 flex items-center justify-center">
                  <img
                    src={BRAND_MARK_IMAGE}
                    alt="B-Express Logo"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-contain"
                  />
                </div>
                <div className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full bg-amber-400 text-slate-950 flex items-center justify-center shadow-md border-2 border-white">
                  <Award className="w-4 h-4" />
                </div>
              </div>

              <div className="text-[11px] font-extrabold uppercase tracking-[0.18em] text-amber-300">
                Official Appointment Approved
              </div>
              <h2 className="text-2xl font-extrabold font-display mt-1">
                Congratulations, {helperAdminProfile.name || user?.displayName || 'Assistant Admin'}!
              </h2>
              <p className="text-xs text-blue-100 mt-1.5">
                You have been officially approved as an Assistant Admin at B-Express Nakonde.
              </p>
            </div>

            {/* Role & Assigned Categories Summary */}
            <div className="p-6 space-y-4">
              {helperAdminProfile.position && (
                <div className="bg-blue-50 border border-blue-200 rounded-2xl px-4 py-3 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-blue-700 text-white flex items-center justify-center shrink-0">
                    <Briefcase className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10.5px] font-bold uppercase tracking-wider text-slate-500">
                      Company Position
                    </div>
                    <div className="text-sm font-extrabold text-blue-950 truncate">
                      {helperAdminProfile.position}
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <div className="text-xs font-extrabold text-blue-950 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Your Unlocked Admin Categories:</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(helperAdminProfile.assignedTasks && helperAdminProfile.assignedTasks.length > 0
                    ? helperAdminProfile.assignedTasks
                    : (['overview'] as AdminTaskKey[])
                  ).map((taskKey) => (
                    <span
                      key={taskKey}
                      className="px-3 py-1 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-extrabold"
                    >
                      {ADMIN_TASK_LABELS[taskKey] || taskKey}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => void handleAcknowledgeAssistantCongrats(true)}
                  className="w-full min-h-[46px] bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs sm:text-sm rounded-xl shadow-sm transition-colors"
                >
                  Open My Admin Panel
                </button>
                <button
                  type="button"
                  onClick={() => void handleAcknowledgeAssistantCongrats(false)}
                  className="w-full min-h-[46px] bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs sm:text-sm rounded-xl transition-colors"
                >
                  Continue Browsing
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Google Sign-In Modal */}
      {showAuthModal && (
        <div
          className="fixed inset-0 z-50 bg-blue-950/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setShowAuthModal(false)}
        >
          <div
            className="bg-white border border-blue-200 rounded-3xl p-6 max-w-sm w-full space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2.5">
                <img
                  src={BRAND_MARK_IMAGE}
                  alt="B-Express"
                  referrerPolicy="no-referrer"
                  className="w-11 h-11 object-contain shrink-0"
                />
                <div>
                  <h3 className="text-base font-extrabold text-blue-950">
                    Sign in to B-Express
                  </h3>
                  <p className="text-xs text-slate-500">Nakonde Town & Border</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAuthModal(false)}
                className="p-1 text-slate-400 hover:text-blue-900"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              Sign in with your Google account to request motorbikes, taxi cars, or cargo ride trucks, drive in Nakonde, apply for promo codes, or access Admin dispatch.
            </p>

            {authError && (
              <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-3 py-2 space-y-2">
                <div>{authError}</div>
                {(embedCtx.isInIframe || embedCtx.isWebView) && (
                  <a
                    href={currentExternalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-blue-700 hover:underline font-extrabold"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Open in Full Browser to Sign In
                  </a>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleGoogleSignIn}
              className="w-full min-h-[48px] bg-blue-700 hover:bg-blue-800 text-white font-bold text-sm rounded-xl transition-colors"
            >
              Continue with Google
            </button>

            {(embedCtx.isInIframe || embedCtx.isWebView) && (
              <div className="text-center">
                <a
                  href={currentExternalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-700 hover:underline"
                >
                  <ExternalLink className="w-3 h-3" />
                  Popups blocked inside this app? Open in Chrome / Safari
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}
