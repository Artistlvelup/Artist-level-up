'use strict';
// V101 push service worker — served from the Cloudflare Pages dist root.
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch (_) { data = { title: 'Artist Level Up', body: event.data ? event.data.text() : 'You have a new update.' }; }
  const title = String(data.title || 'Artist Level Up');
  const options = {
    body: String(data.body || 'You have a new update.'),
    icon: '/icons/artist-level-up.svg',
    badge: '/icons/artist-level-up.svg',
    tag: String(data.tag || 'artist-level-up'),
    data: { url: String(data.url || '/#notifications') },
    renotify: false
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data && event.notification.data.url || '/#notifications', self.location.origin).href;
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const client of list) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        client.navigate(target);
        return client.focus();
      }
    }
    return clients.openWindow(target);
  }));
});
