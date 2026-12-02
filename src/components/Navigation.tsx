'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { useState, useEffect, useRef } from 'react';

const navItems = [
  { href: '/', label: 'Dashboard', icon: '◉' },
  { href: '/training-plan', label: 'Training', icon: '◆' },
  { href: '/body-metrix', label: 'Body Metrix', icon: '◎' },
  { href: '/nutrition-plan', label: 'Nutrition', icon: '◇' },
  { href: '/vitals', label: 'Vitals', icon: '♡' },
];

export default function Navigation() {
  const pathname = usePathname();
  const { logout } = useAuth();
  const [online, setOnline] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  // The tab the finger just went down on. It is highlighted immediately, before
  // the new page has rendered, so a tap always gets instant visual feedback.
  // It only counts while we are still on the page it was pressed from, so it
  // clears itself once the route changes; a press that never becomes a
  // navigation (finger slid off) is dropped after 1.5s.
  const [pressed, setPressed] = useState<{ href: string; from: string } | null>(null);
  const pending = pressed && pressed.from === pathname ? pressed.href : null;
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const press = (href: string) => {
    if (href === pathname) return;
    setPressed({ href, from: pathname });
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = setTimeout(() => setPressed(null), 1500);
  };
  useEffect(() => {
    setOnline(navigator.onLine);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  return (
    <>
      {/* Desktop sidebar */}
      <nav
        className={`hidden md:flex fixed left-0 top-0 h-full flex-col p-6 z-50 glass-strong rounded-none rounded-r-2xl transition-all duration-300 ${collapsed ? 'w-20' : 'w-64'}`}
        onMouseEnter={() => setCollapsed(false)}
        onMouseLeave={() => setCollapsed(true)}
      >
        <div className={`mb-10 overflow-hidden transition-all duration-300 ${collapsed ? 'opacity-0 h-0 mb-4' : 'opacity-100'}`}>
          <h1 className="text-2xl font-bold text-white tracking-tight whitespace-nowrap">
            <span className="text-va-red">MARK</span> ACTIVE
          </h1>
          <div className="h-0.5 w-12 bg-gradient-to-r from-va-red to-transparent mt-2 rounded-full" />
          <p className="text-xs text-va-gray-dark mt-2 tracking-widest uppercase flex items-center gap-2 whitespace-nowrap">
            Body Tracker
            <span className={`inline-block w-2 h-2 rounded-full ${online ? 'bg-green-400' : 'bg-red-400 animate-pulse'}`} title={online ? 'Online' : 'Offline'} />
          </p>
        </div>

        {collapsed && (
          <div className="flex items-center justify-center mb-6 mt-2">
            <span className="text-va-red text-xl font-bold">M</span>
          </div>
        )}

        <div className="flex-1 space-y-2">
          {navItems.map((item) => {
            const isActive = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all duration-200 ${
                  isActive
                    ? 'bg-va-red/20 text-white border border-va-red/30 shadow-[0_0_15px_rgba(185,10,10,0.25)]'
                    : 'text-white/60 hover:text-white hover:bg-white/5'
                } ${collapsed ? 'justify-center px-2' : ''}`}
                title={collapsed ? item.label : undefined}
              >
                <span className="text-lg">{item.icon}</span>
                <span className={`font-medium transition-all duration-300 ${collapsed ? 'w-0 opacity-0 overflow-hidden' : 'w-auto opacity-100'}`}>{item.label}</span>
              </Link>
            );
          })}
        </div>

      </nav>

      {/* Mobile top bar — translateZ(0) puts it on its own compositing layer so
          the iOS WKWebView keeps it pinned during momentum scroll (otherwise a
          fixed element can drift while scrolling in the native app). */}
      <nav className="md:hidden fixed top-0 left-0 right-0 z-50 flex justify-center px-4 pt-[env(safe-area-inset-top,8px)] [transform:translateZ(0)] [will-change:transform]">
        <div className="glass-strong rounded-2xl max-w-5xl w-full">
          <div className="flex justify-around items-center py-1.5 px-2">
            {navItems.map((item) => {
              const isActive = pending ? pending === item.href : pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  prefetch
                  onPointerDown={() => press(item.href)}
                  onPointerCancel={() => setPressed(null)}
                  // Instant tap feel: no 300ms delay, no grey flash, no text
                  // selection, and an immediate press animation. Bigger hit
                  // target (py-2, min-w-[54px]) so taps rarely miss.
                  className={`flex flex-col items-center gap-1 px-3 py-2 rounded-xl min-w-[54px] select-none touch-manipulation transition-transform duration-75 active:scale-90 active:opacity-70 [-webkit-tap-highlight-color:transparent] ${
                    isActive ? 'text-va-red drop-shadow-[0_0_6px_rgba(185,10,10,0.5)]' : 'text-white/45 active:text-white/80'
                  }`}
                >
                  <span className="text-xl leading-none">{item.icon}</span>
                  <span className="text-[10px] font-medium leading-none">{item.label}</span>
                </Link>
              );
            })}
          </div>
        </div>
      </nav>
    </>
  );
}
