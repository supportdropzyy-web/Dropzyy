// Browser Web Push is turned OFF (Dropzyy uses Firebase FCM on Android & internal in-app alerts).
// This lightweight worker cleans up previously installed browser push workers without showing browser OS popups.
const CACHE_NAME = 'dropzyy-push-v5-off';

self.addEventListener('install', function() {
    self.skipWaiting();
});

self.addEventListener('activate', function(event) {
    event.waitUntil((async () => {
        try {
            if (self.registration && self.registration.pushManager) {
                const sub = await self.registration.pushManager.getSubscription();
                if (sub) await sub.unsubscribe();
            }
        } catch (_) {}
        try {
            await self.clients.claim();
        } catch (_) {}
        try {
            await self.registration.unregister();
        } catch (_) {}
    })());
});
