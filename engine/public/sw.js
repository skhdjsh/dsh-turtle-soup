const CACHE = 'turtle-soup-v1'
const STATIC = [
  '/',
  '/assets/avatar.png',
  '/assets/dafeiyu.png',
  '/assets/phoebe.png',
  '/assets/phoebe-avatar.png',
  '/assets/default.svg',
]

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET') return
  if (!(url.pathname === '/' || url.pathname.startsWith('/assets/'))) return
  event.respondWith(
    caches.match(event.request).then((hit) => hit || fetch(event.request).then((resp) => {
      const copy = resp.clone()
      caches.open(CACHE).then((c) => c.put(event.request, copy)).catch(() => {})
      return resp
    })),
  )
})
