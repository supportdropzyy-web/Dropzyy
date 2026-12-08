// Dropzyy Service Worker for Background Web Push Notifications (Screen-Off Wakeup)
const CACHE_NAME = 'dropzyy-push-v4';

self.addEventListener('install', function(event) {
    self.skipWaiting();
});

self.addEventListener('activate', function(event) {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('push', function(event) {
    let payload = {};
    if (event.data) {
        try {
            payload = event.data.json();
        } catch (e) {
            payload = {
                title: '🚨 New Dropzyy Alert!',
                body: event.data.text() || 'A new alert has been received. Tap to view.'
            };
        }
    }

    const title = payload.title || '🚨 NEW ORDER RECEIVED!';
    const rawUrl = payload.url || '/';
    const orderId = payload.orderId || null;

    const options = {
        body: payload.body || 'Tap to open Dropzyy and view details.',
        icon: payload.icon || '/dropzyy-logo.png',
        badge: payload.badge || '/dropzyy-logo.png',
        image: payload.image || undefined,
        tag: 'dropzyy-push-' + (orderId || Date.now()),
        silent: false,
        renotify: true,
        requireInteraction: true,
        vibrate: [700, 200, 700, 200, 1000, 200, 1200],
        data: {
            url: rawUrl,
            orderId: orderId,
            timestamp: Date.now()
        },
        actions: [
            { action: 'open_order', title: '🟢 View in App' },
            { action: 'dismiss', title: 'Dismiss' }
        ]
    };

    const isCancelOrder = Boolean(payload && payload.type === 'order_cancelled');
    const isUrgentOrderEvent = Boolean(payload && (payload.type === 'new_order' || isCancelOrder));
    if (isUrgentOrderEvent && typeof options === 'object' && options) {
        options.silent = false;
        options.vibrate = [450, 150, 450, 150, 450];
        options.requireInteraction = true;
        options.renotify = true;
        if (orderId) options.tag = (isCancelOrder ? 'dropzyy-cancel-' : 'dropzyy-order-') + orderId;
    }

    const notifyPromise = self.registration.showNotification(title, options);
    const wakeClientsPromise = isUrgentOrderEvent
        ? clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
            windowClients.forEach((client) => {
                try {
                    client.postMessage({
                        type: isCancelOrder ? 'DROPZYY_PUSH_CANCEL_ORDER' : 'DROPZYY_PUSH_NEW_ORDER',
                        orderId: orderId,
                        total: payload.total ?? null,
                        storeName: payload.storeName || '',
                        cancelledBy: payload.cancelledBy || '',
                        url: rawUrl,
                        title: title,
                        body: payload.body || ''
                    });
                } catch (_) {}
            });
        }).catch(() => {})
        : Promise.resolve();

    event.waitUntil(
        Promise.all([notifyPromise, wakeClientsPromise])
    );
});

self.addEventListener('notificationclick', function(event) {
    event.notification.close();

    if (event.action === 'dismiss') {
        return;
    }

    const notifData = event.notification.data || {};
    let rawUrl = notifData.url || '/';
    const orderId = notifData.orderId || null;

    // Build absolute URL (clients.openWindow strictly requires absolute URL)
    const isOrderAlert = orderId && !String(orderId).startsWith('ADMIN-ALERT') && !String(orderId).startsWith('TEST-');
    let fullUrl;
    try {
        const u = new URL(rawUrl, self.location.origin);
        if (isOrderAlert && !u.searchParams.has('open_live_order')) {
            u.searchParams.set('open_live_order', String(orderId));
        }
        u.searchParams.set('notification_click', '1');
        fullUrl = u.href;
    } catch (e) {
        fullUrl = self.location.origin + '/?notification_click=1' + (isOrderAlert ? '&open_live_order=' + encodeURIComponent(orderId) : '');
    }

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
            // If a Dropzyy window is already open, focus it and post message
            for (let i = 0; i < clientList.length; i++) {
                const client = clientList[i];
                if ('focus' in client) {
                    client.postMessage({
                        type: 'DROPZYY_PUSH_OPEN_ORDER',
                        orderId: orderId,
                        url: fullUrl
                    });
                    // If client supports navigate, navigate to fullUrl if it has params
                    if ('navigate' in client && (orderId || (rawUrl && rawUrl !== '/'))) {
                        try {
                            client.navigate(fullUrl);
                        } catch (navErr) {
                            console.warn('[SW] Client navigate notice:', navErr);
                        }
                    }
                    return client.focus();
                }
            }
            // If no window is currently open, open a new window with fullUrl
            if (clients.openWindow) {
                return clients.openWindow(fullUrl);
            }
        })
    );
});
