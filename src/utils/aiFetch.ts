// fetch() for the AI routes (/api/analyse-bloodtest, parse-bloodtest, ocr,
// explain-marker, med-lookup, food-lookup). Adds the app key; if the server
// rejects it (a session from before the key existed, or a changed password),
// drops the session so the login screen asks for the password again.
export async function aiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let key = '';
  try { key = localStorage.getItem('bb_key') || ''; } catch {}
  const headers = new Headers(init.headers);
  headers.set('x-app-key', key);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    try { localStorage.removeItem('bb_key'); localStorage.removeItem('bb_session'); } catch {}
    if (typeof window !== 'undefined') window.location.href = '/login';
  }
  return res;
}
