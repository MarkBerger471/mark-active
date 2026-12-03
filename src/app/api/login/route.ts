import { appPassword } from '@/lib/appAuth';

export const dynamic = 'force-dynamic';

// Password check for the login screen. The password is no longer in the client
// bundle; the client keeps what was typed and sends it as `x-app-key` to the
// AI routes.
export async function POST(request: Request) {
  let password: unknown;
  try { password = (await request.json()).password; } catch { password = undefined; }
  const ok = typeof password === 'string' && password === appPassword();
  return new Response(JSON.stringify({ ok }), {
    status: ok ? 200 : 401,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
