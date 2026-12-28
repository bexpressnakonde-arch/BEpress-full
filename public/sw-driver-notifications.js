/* eslint-disable no-restricted-globals */
/**
 * B-Express Driver Background Ride Alert Service Worker Extension
 *
 * Handles:
 * 1. High-priority Android/Desktop OS ride notifications with phone vibration & tap-to-open
 * 2. Clicking a background ride notification focuses the existing B-Express window and loads
 *    the exact ride document directly in DriverView (or opens `/?rideId=<id>#driver`)
 * 3. Instant dismissal of notifications once accepted, denied, or cancelled
 */

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SHOW_DRIVER_RIDE_ALERT') {
    const rideId = String(data.rideId || '').trim();
    const title = String(data.title || 'New Ride Request · B-Express');
    const body = String(data.body || 'Tap to open and accept or deny now.');
    const icon = String(data.icon || './pwa-192x192.png');
    const tag = String(data.tag || (rideId ? `bexpress-ride-${rideId}` : 'bexpress-ride-offer'));
    const targetUrl = rideId
      ? `./?rideId=${encodeURIComponent(rideId)}#driver`
      : './#driver';

    const options = {
      body,
      icon,
      badge: './pwa-192x192.png',
      tag,
      renotify: Boolean(data.renotify ?? true),
      requireInteraction: Boolean(data.requireInteraction ?? true),
      vibrate: Array.isArray(data.vibrate)
        ? data.vibrate
        : [500, 150, 500, 150, 700, 200, 500],
      silent: false,
      data: {
        rideId,
        url: targetUrl,
      },
      actions: rideId
        ? [
            {
              action: 'open_ride',
              title: 'Open & Accept Ride',
            },
          ]
        : [],
    };

    event.waitUntil(self.registration.showNotification(title, options));
    return;
  }

  if (data.type === 'CLOSE_DRIVER_RIDE_ALERT') {
    const targetTag = typeof data.tag === 'string' && data.tag ? data.tag : null;
    event.waitUntil(
      self.registration.getNotifications(targetTag ? { tag: targetTag } : undefined).then((list) => {
        for (const notif of list) {
          if (!targetTag && notif.tag && !notif.tag.startsWith('bexpress-ride-')) continue;
          try {
            notif.close();
          } catch {
            // Non-fatal
          }
        }
      })
    );
  }
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : '' };
    } catch {
      payload = {};
    }
  }
  const rideId = String(payload.rideId || '').trim();
  const title = String(payload.title || 'Incoming Ride Request · B-Express');
  const body = String(payload.body || 'A passenger near you requested a ride. Tap to open now.');
  const targetUrl = rideId
    ? `./?rideId=${encodeURIComponent(rideId)}#driver`
    : './#driver';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: payload.icon || './pwa-192x192.png',
      badge: './pwa-192x192.png',
      tag: rideId ? `bexpress-ride-${rideId}` : 'bexpress-ride-push',
      renotify: true,
      requireInteraction: true,
      vibrate: [500, 150, 500, 150, 700, 200, 500],
      silent: false,
      data: { rideId, url: targetUrl },
      actions: [{ action: 'open_ride', title: 'Open & Accept Ride' }],
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const rideId = typeof notifData.rideId === 'string' ? notifData.rideId : '';
  const targetUrl =
    typeof notifData.url === 'string' && notifData.url
      ? notifData.url
      : rideId
        ? `./?rideId=${encodeURIComponent(rideId)}#driver`
        : './#driver';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          try {
            client.postMessage({
              type: 'OPEN_DRIVER_RIDE_OFFER',
              rideId,
            });
          } catch {
            // Non-fatal
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
