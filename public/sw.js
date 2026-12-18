// オフラインでも開けるようにするサービスワーカー。
// VERSION と PRECACHE はビルド時に vite.config.ts が書き込む（版ごとに全ファイルを前もって保存する）。
// 新しい版は、古い版のページがすべて閉じるか、ページから 'skip-waiting' を受け取るまで待つ（古いページの部品を消さない）。
// ページ本体はネット優先（更新をすぐ反映）、それ以外のファイルはキャッシュ優先（ファイル名に版の印が入っている）。
const VERSION = 'dev';
const PRECACHE = [];
const CACHE = 'score-editor-' + VERSION;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      // 1つ失敗しても残りは保存する（オフラインで使えない部品が出るだけ）
      Promise.all(PRECACHE.map((u) => c.add(u).catch(() => undefined))),
    ),
  );
  // 古い版のページが開いている間は待つ（ページの「開き直す」で切り替える）
});

self.addEventListener('message', (e) => {
  if (e.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('score-editor-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put('./', copy));
          }
          return res;
        })
        .catch(() => caches.match('./', { ignoreSearch: true })),
    );
    return;
  }
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
