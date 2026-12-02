import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { checkWidgetKey } from '@/lib/widgetAuth';

// The app posts its Live Activity push token here when it starts an activity, so
// the push sender (../push) can address it. Single user → one active activity;
// we keep the latest tokens. `updateToken` addresses a running activity;
// `startToken` is the (iOS 17.2+) push-to-start channel token.
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!checkWidgetKey(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  let body: { updateToken?: string; startToken?: string; widgetToken?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'bad json' }, { status: 400 });
  }
  const patch: Record<string, unknown> = { updatedAt: Date.now() };
  const ref = doc(db, 'settings', 'live_activity_tokens');
  if (body.updateToken) {
    patch.updateToken = body.updateToken;
    // A different update token means a new activity → restart the 8h clock the
    // push sender uses to roll the activity over before iOS ends it. The app
    // re-posts the same token on every foreground; that must NOT reset it.
    const prev = await getDoc(ref);
    if (!prev.exists() || prev.data().updateToken !== body.updateToken) patch.activityStartedAt = Date.now();
  }
  if (body.startToken) patch.startToken = body.startToken;
  // WidgetKit push token (iOS 26+) — lets the push sender reload the home/lock widgets.
  if (body.widgetToken) patch.widgetToken = body.widgetToken;
  if (!body.updateToken && !body.startToken && !body.widgetToken) {
    return NextResponse.json({ error: 'no token' }, { status: 400 });
  }
  await setDoc(ref, patch, { merge: true });
  return NextResponse.json({ ok: true });
}
