import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase';
import { doc, getDoc, setDoc, deleteField } from 'firebase/firestore';
import { createSign } from 'crypto';
import http2 from 'http2';
import { checkWidgetKey } from '@/lib/widgetAuth';

// APNs push sender for the glucose Live Activity. Called every minute by the
// Netlify scheduled function (netlify/functions/live-push.mjs). It reads the
// latest glucose + insulin summary and pushes an update to the running Live
// Activity — or starts/rolls one over via push-to-start when none is alive.
//
// Required env (set in Netlify):
//   APNS_KEY_ID    – the 10-char Key ID of your APNs Auth Key (.p8)
//   APNS_TEAM_ID   – your 10-char Apple Team ID
//   APNS_P8        – the FULL contents of the .p8 file (newlines as real \n)
//   APP_BUNDLE_ID  – e.g. com.markberger.markactive
//   APNS_ENV       – 'production' or 'sandbox' (Xcode debug builds = sandbox)
//   WIDGET_KEY     – (optional) shared secret; then call with ?key=...
export const dynamic = 'force-dynamic';

function base64url(b: Buffer | string): string {
  return Buffer.from(b).toString('base64url');
}

// Reconstruct a clean PKCS#8 PEM from however the .p8 got pasted into the env
// (single line, literal \n, spaces instead of newlines, \r\n, …). We strip to
// the base64 body and re-chunk to 64-char lines — robust against UI mangling.
function normalizePem(raw: string): string {
  let k = (raw || '').trim().replace(/\\n/g, '\n');
  const m = k.match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
  const body = (m ? m[1] : k).replace(/[^A-Za-z0-9+/=]/g, '');
  const lines = body.match(/.{1,64}/g) || [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

// ES256 JWT for APNs provider auth (valid ~1h; we mint per-call).
function apnsJwt(): string {
  const kid = process.env.APNS_KEY_ID!;
  const iss = process.env.APNS_TEAM_ID!;
  const key = normalizePem(process.env.APNS_P8 || '');
  const header = base64url(JSON.stringify({ alg: 'ES256', kid }));
  const payload = base64url(JSON.stringify({ iss, iat: Math.floor(Date.now() / 1000) }));
  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  // ieee-p1363 = raw r||s (JOSE) signature, which APNs/JWT expects.
  const sig = base64url(signer.sign({ key, dsaEncoding: 'ieee-p1363' }));
  return `${header}.${payload}.${sig}`;
}

interface HistPoint { value: number; timestamp?: string; epoch?: number }
// Downsample to `target` points, ALWAYS keeping the newest one. (The old
// floor(i*step) sampling never picked the last index, so the graph's right edge
// trailed the real latest point by up to 2 steps — ~10 min on a 6h window.)
function downsample(history: HistPoint[], target: number): { v: number; t: number }[] {
  const map = (h: HistPoint) => ({ v: h.value, t: (h.epoch ?? Date.parse(h.timestamp || '')) || 0 });
  if (history.length <= target) return history.map(map);
  const last = history.length - 1;
  const out: { v: number; t: number }[] = [];
  for (let i = 0; i < target; i++) out.push(map(history[Math.round((i * last) / (target - 1))]));
  return out;
}

// iOS ends a Live Activity 8h after it started. We roll it over a little before
// that (end the old one, push-to-start a fresh one) so the lock screen never
// sits on a dead, frozen activity.
const ROLL_AFTER_MS = 7.75 * 3600 * 1000;
// Don't re-send a push-to-start more often than this while waiting for the new
// activity's update token (each start creates a new activity on the device).
const START_COOLDOWN_MS = 60 * 60 * 1000;
// A reading older than this is shown as stale on the lock screen.
const STALE_AFTER_SEC = 7 * 60;

// Last reading pushed per update token (best-effort, per warm instance). Lets the
// every-minute cron skip pushes when LibreLinkUp has nothing new, so we don't
// spend iOS's high-priority Live Activity budget on identical content.
let lastPushed: { token: string; epoch: number } | null = null;

// WidgetKit pushes (home/lock widgets) are budgeted by iOS like timeline reloads
// (~40-70/day), so one per reading would burn the day's allowance in an hour.
// Send one every WIDGET_PUSH_EVERY_MS, and sooner (but never closer together
// than WIDGET_PUSH_MIN_GAP_MS) when it matters: the value moved a lot or crossed
// into/out of low (<80) or high (>160).
const WIDGET_PUSH_EVERY_MS = 15 * 60 * 1000;
const WIDGET_PUSH_MIN_GAP_MS = 3 * 60 * 1000;
const WIDGET_PUSH_DELTA = 15;
let lastWidgetPush: { at: number; value: number; topic?: string } | null = null;
const zoneOf = (v: number) => (v < 80 ? 'low' : v > 160 ? 'high' : 'ok');

async function pushWidgets(widgetToken: string, value: number, force: boolean): Promise<string> {
  const now = Date.now();
  if (!force && lastWidgetPush) {
    const gap = now - lastWidgetPush.at;
    const urgent = Math.abs(value - lastWidgetPush.value) >= WIDGET_PUSH_DELTA || zoneOf(value) !== zoneOf(lastWidgetPush.value);
    if (gap < WIDGET_PUSH_MIN_GAP_MS || (gap < WIDGET_PUSH_EVERY_MS && !urgent)) return 'skipped';
  }
  const bundle = process.env.APP_BUNDLE_ID!;
  const body = { aps: { 'content-changed': true } };
  // Apple's docs say "<bundle ID>.push-type.widgets" without saying whether that
  // is the app's or the widget extension's ID. Try the app's; if APNs rejects
  // it, try the extension's, and remember whichever works.
  const topics = lastWidgetPush?.topic
    ? [lastWidgetPush.topic]
    : [`${bundle}.push-type.widgets`, `${bundle}.GlucoseWidget.push-type.widgets`];
  let last = '';
  for (const topic of topics) {
    const res = await sendApns(widgetToken, body, 'widgets', Math.floor(now / 1000) + 300, topic);
    if (res.status === 200) {
      lastWidgetPush = { at: now, value, topic };
      return `sent (${topic})`;
    }
    last = `${res.status} ${res.body}`;
  }
  lastWidgetPush = null;
  return `failed: ${last}`;
}

// kind 'liveactivity' → updates the Live Activity; 'background' → silent push
// that wakes the app to refresh the shared cache + reload widgets (Phase 2).
function sendApns(token: string, body: object, kind: 'liveactivity' | 'background' | 'widgets' = 'liveactivity', expirationSec?: number, topicOverride?: string): Promise<{ status: number; body: string }> {
  const host = process.env.APNS_ENV === 'production'
    ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
  const bundle = process.env.APP_BUNDLE_ID!;
  const jwt = apnsJwt();
  const isLA = kind === 'liveactivity';
  return new Promise((resolve, reject) => {
    const client = http2.connect(host);
    client.on('error', reject);
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': topicOverride ?? (isLA ? `${bundle}.push-type.liveactivity` : kind === 'widgets' ? `${bundle}.push-type.widgets` : bundle),
      'apns-push-type': kind,
      'apns-priority': kind === 'background' ? '5' : '10',
      // Don't let APNs queue a glucose value and deliver it late: if the phone
      // is unreachable past this time, drop it (a newer push will follow).
      ...(expirationSec ? { 'apns-expiration': String(expirationSec) } : {}),
      'content-type': 'application/json',
    });
    let status = 0;
    let data = '';
    req.on('response', h => { status = Number(h[':status']); });
    req.setEncoding('utf8');
    req.on('data', c => { data += c; });
    req.on('end', () => { client.close(); resolve({ status, body: data }); });
    req.on('error', e => { client.close(); reject(e); });
    req.end(JSON.stringify(body));
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let lastInsulin: { at: number; data: any } | null = null;

export async function GET(req: Request) {
  if (!checkWidgetKey(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!process.env.APNS_P8 || !process.env.APNS_KEY_ID || !process.env.APNS_TEAM_ID || !process.env.APP_BUNDLE_ID) {
    return NextResponse.json({ error: 'APNs not configured' }, { status: 501 });
  }
  const origin = new URL(req.url).origin;
  const keyQ = process.env.WIDGET_KEY ? `?key=${process.env.WIDGET_KEY}` : '';

  const [g, ins, tokSnap, devSnap] = await Promise.all([
    // no-store: this runs once a minute from cron, so it should read the origin
    // rather than inherit up to 30s of edge-cache age on top of the push delay.
    fetch(`${origin}/api/glucose`, { cache: 'no-store' }).then(r => r.json()).catch(() => null),
    fetch(`${origin}/api/insulin-summary${keyQ}`).then(r => (r.ok ? r.json() : null)).catch(() => null),
    getDoc(doc(db, 'settings', 'live_activity_tokens')),
    getDoc(doc(db, 'settings', 'device_token')),
  ]);

  // Phase 2: silent background push to wake the app → refresh shared cache +
  // reload widgets. Fire-and-forget; iOS throttles these, so best-effort.
  const deviceToken = devSnap.exists() ? (devSnap.data().token as string | undefined) : undefined;
  if (deviceToken) {
    sendApns(deviceToken, { aps: { 'content-available': 1 } }, 'background').catch(() => {});
  }

  const tok = tokSnap.exists() ? tokSnap.data() : {};
  const force = new URL(req.url).searchParams.get('force') === '1';
  const widgetToken = tok.widgetToken as string | undefined;
  // Home/lock widgets: independent of whether a Live Activity is running.
  const widgets = widgetToken && g?.current?.value
    ? await pushWidgets(widgetToken, g.current.value, force).catch(e => `error: ${e}`)
    : 'no widget token';
  const token = tok.updateToken as string | undefined;
  const startToken = tok.startToken as string | undefined;
  const activityStartedAt = (tok.activityStartedAt as number | undefined) ?? 0;
  const lastStartPushAt = (tok.lastStartPushAt as number | undefined) ?? 0;
  if (!token && !startToken) return NextResponse.json({ error: 'no live-activity token registered' }, { status: 404 });
  const cur = g?.current;
  if (!cur?.value) return NextResponse.json({ error: 'no glucose' }, { status: 502 });

  // Insulin summary unavailable: never push "IOB 0" for it. Reuse the last
  // known summary for up to 15 min (slightly overstates IOB, the safe side);
  // with nothing to reuse, skip this push and let the next run try again.
  let insulin = ins && typeof ins.iob === 'number' ? ins : null;
  if (insulin) lastInsulin = { at: Date.now(), data: insulin };
  else if (lastInsulin && Date.now() - lastInsulin.at < 15 * 60 * 1000) insulin = lastInsulin.data;
  if (!insulin) return NextResponse.json({ error: 'insulin summary unavailable', widgets }, { status: 502 });

  // Last 6h for the mini graph. LibreLinkUp's graph series is 5-min points that
  // trail real time by 15-20 min, so append the live reading — otherwise the
  // graph ends well before the number shown next to it.
  const sixHoursAgo = Date.now() - 6 * 3600 * 1000;
  const recent: HistPoint[] = (g.history || []).filter((h: { epoch?: number }) => (h.epoch ?? 0) >= sixHoursAgo);
  const lastEpoch = recent.length ? (recent[recent.length - 1].epoch ?? 0) : 0;
  if (cur.epoch > lastEpoch) recent.push({ value: cur.value, epoch: cur.epoch });

  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const contentState = {
    value: cur.value,
    mmol: cur.valueMmol,
    trend: cur.trend,
    epoch: cur.epoch,              // reading time (ms) → the widget shows its age
    iob: insulin.iob,
    diaHours: insulin.diaHours ?? 4,  // for IOB time-left
    lastDose: insulin.lastDose ?? null, // {units, meal, carbs, glucoseBefore, timestamp}
    history: downsample(recent, 24), // compact 6h graph, ~24 pts
  };
  // Stale is tied to the READING's age, not to when we pushed: if the sensor or
  // the feed stalls, the lock screen flags it instead of showing an old number
  // as if it were current.
  const staleDate = Math.floor(cur.epoch / 1000) + STALE_AFTER_SEC;
  const tokensRef = doc(db, 'settings', 'live_activity_tokens');

  // Push-to-start (iOS 17.2+): start a fresh activity remotely. The app is woken
  // to hand us the new activity's update token (via /register).
  const startFresh = async (reason: string) => {
    if (!startToken) return NextResponse.json({ sent: false, reason: `${reason}; no push-to-start token (open the app)` });
    if (now - lastStartPushAt < START_COOLDOWN_MS && lastStartPushAt > activityStartedAt) {
      return NextResponse.json({ sent: false, reason: `${reason}; start already sent, waiting for update token` });
    }
    const res = await sendApns(startToken, {
      aps: {
        timestamp: nowSec,
        event: 'start',
        'content-state': contentState,
        'attributes-type': 'GlucoseActivityAttributes',
        attributes: { name: 'glucose' },
        'input-push-token': 1,
        'stale-date': staleDate,
        // Required for push-to-start. No sound → it appears quietly.
        alert: { title: 'Glucose', body: `${cur.value} ${cur.trend}` },
      },
    });
    // Only start the cooldown when APNs accepted the start; a rejected one is retried next tick.
    await setDoc(tokensRef, { updateToken: deleteField(), ...(res.status === 200 ? { lastStartPushAt: now } : {}) }, { merge: true });
    lastPushed = null;
    return NextResponse.json({ started: res.status === 200, reason, apnsStatus: res.status, apnsBody: res.body });
  };

  try {
    if (!token) return await startFresh('no running activity');

    // Nearing iOS's 8h limit → end the old activity (removing it from the lock
    // screen right away) and start a new one.
    if (startToken && activityStartedAt && now - activityStartedAt > ROLL_AFTER_MS) {
      await sendApns(token, {
        aps: { timestamp: nowSec, event: 'end', 'content-state': contentState, 'dismissal-date': nowSec },
      }).catch(() => {});
      return await startFresh('rolled over before 8h limit');
    }

    // Nothing new from the sensor since the last push → skip (saves budget).
    // `?force=1` (refresh button / app foreground) always pushes.
    if (!force && lastPushed && lastPushed.token === token && lastPushed.epoch === cur.epoch) {
      return NextResponse.json({ sent: false, reason: 'no new reading', epoch: cur.epoch, widgets });
    }

    const aps = { timestamp: nowSec, event: 'update', 'content-state': contentState, 'stale-date': staleDate };
    const res = await sendApns(token, { aps }, 'liveactivity', nowSec + 120);
    if (res.status === 200) {
      lastPushed = { token, epoch: cur.epoch };
    } else if (res.status === 410 || /BadDeviceToken|Unregistered|ExpiredToken/.test(res.body)) {
      // The activity this token addressed is gone → start a new one.
      return await startFresh(`update token dead (${res.status})`);
    }
    return NextResponse.json({ sent: res.status === 200, apnsStatus: res.status, apnsBody: res.body, readingAgeSec: Math.round((now - cur.epoch) / 1000), widgets });
  } catch (e) {
    return NextResponse.json({ error: 'apns send failed', detail: String(e) }, { status: 502 });
  }
}
