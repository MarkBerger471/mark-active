'use client';

import { useEffect } from 'react';
import { flushSyncQueue } from '@/utils/storage';

export default function PWAProvider() {
  useEffect(() => {
    if ('serviceWorker' in navigator) {
      if (process.env.NODE_ENV === 'development') {
        navigator.serviceWorker.getRegistrations().then(regs =>
          regs.forEach(r => r.unregister())
        );
      } else {
        // No mid-session reload on controllerchange — the new SW takes over
        // on the next cold launch. Forcing a reload while the cache is mid-
        // rotation has caused iOS PWA "This page couldn't load" failures.
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(reg => {
          // Check for updates on every mount + on focus (PWA resume)
          reg.update().catch(() => {});
          const checkOnFocus = () => { reg.update().catch(() => {}); };
          window.addEventListener('focus', checkOnFocus);
          return () => window.removeEventListener('focus', checkOnFocus);
        }).catch((e) => {
          console.warn('SW registration failed:', e);
        });
      }
    }

    // A new build finished downloading in the background. Switch to it right
    // away ONLY if this launch is still young and the user hasn't touched
    // anything — otherwise leave the session alone (it picks up the new build
    // at the next launch). Unlike the old controllerchange reload, this fires
    // after the new files are fully cached, so the reload cannot land on a
    // half-filled cache.
    const startedAt = Date.now();
    let interacted = false;
    const markInteracted = () => { interacted = true; };
    const interactionEvents = ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const;
    interactionEvents.forEach(e => window.addEventListener(e, markInteracted, { passive: true, capture: true }));
    const onSwMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'bb-new-build') return;
      if (!interacted && Date.now() - startedAt < 20_000) window.location.reload();
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    flushSyncQueue();
    window.addEventListener('online', flushSyncQueue);
    return () => {
      window.removeEventListener('online', flushSyncQueue);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
      interactionEvents.forEach(e => window.removeEventListener(e, markInteracted, { capture: true }));
    };
  }, []);

  return null;
}
