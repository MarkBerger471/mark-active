// Server-only. Shared secret for the routes that spend money (Claude / Vision).
// The app sends the login password as `x-app-key`; nothing here is shipped to
// the browser. Set APP_PASSWORD in the Netlify environment to change it.
const FALLBACK = 'MBBB';

export function appPassword(): string {
  return process.env.APP_PASSWORD || FALLBACK;
}

export function appKeyOk(req: Request): boolean {
  const key = req.headers.get('x-app-key');
  return !!key && key === appPassword();
}

export function unauthorized(): Response {
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
