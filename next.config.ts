import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // Every page is a static shell (all data loads client-side), so a
    // prefetched page never goes out of date within a session. With the 5-min
    // default, tapping a nav tab after the app had been open/idle for a while
    // had to re-fetch the page from the network before anything changed on
    // screen. Keep prefetched pages for a day instead.
    staleTimes: { static: 86400, dynamic: 86400 },
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
