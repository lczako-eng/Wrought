// netlify/functions/lib/wrought.js
// WROUGHT — the engine.
//
// Everything that counts, compares or judges lives here, deliberately apart
// from the protocol layer. Two reasons:
//
//   1. The MCP server and the web dashboard must never disagree. If the brief
//      says 148g of protein and the chart says 151, the product is dead. One
//      implementation, two callers.
//   2. Arithmetic is testable without a network. The harness imports this file
//      directly and never speaks HTTP.
//
// The rule that governs this whole file: the server computes, the model
// relays. Never hand a language model three numbers and hope it subtracts
// correctly — hand it the answer and a sentence to say.

import { createClient } from '@supabase/supabase-js';
import { createHash, randomBytes } from 'node:crypto';
import { clock as minutesClock } from './timing.js';
import { withVia } from './connections.js';
import { HOST_HEALTH_SOURCE, reconcileHealthTotals } from './host-health.js';

export const SITE_URL = process.env.WROUGHT_SITE_URL || 'https://wrought.fit';
export const MODEL    = process.env.WROUGHT_MODEL || 'gpt-5.4-mini';

export const supabase = process.env.SUPABASE_URL
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

// THE SDK IS LOADED ONLY IF IT IS ACTUALLY USED.
//
// This was a top-level `import OpenAI from 'openai'`, and because every
// function in the product imports this file, all of them bundled 7.7MB of a
// client the dashboard never calls. Netlify cold-starts a function by loading
// its bundle, so the website was paying for the parser on a request that could
// not possibly reach it — and a first load after a quiet hour is exactly when
// somebody decides the thing is slow.
//
// `openai` stays a truthy/falsy check everywhere it is used, so nothing at the
// call sites changes: it is null without a key, exactly as before, and the
// module is pulled in on first real use.
let _openaiClient = null;

export const openai = process.env.OPENAI_API_KEY
  ? {
      chat: {
        completions: {
          create: async (...args) => {
            if (!_openaiClient) {
              const { default: OpenAI } = await import('openai');
              _openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
            }
            return _openaiClient.chat.completions.create(...args);
          },
        },
      },
    }
  : null;

// ── Time ────────────────────────────────────────────────────────────────────
// A day is a day where the user is standing. Everything groups on local_date,
// so every one of these takes a timezone and none of them touch the host clock.

export function localDateFor(tz, when = new Date()) {
  // en-CA formats as YYYY-MM-DD, which is exactly the Postgres date literal.
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(when);
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(when);
  }
}

export function localMinutesFor(tz, when = new Date()) {
  try {
    const p = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(when);
    const h = +p.find(x => x.type === 'hour').value;
    const m = +p.find(x => x.type === 'minute').value;
    return h * 60 + m;
  } catch { return when.getUTCHours() * 60 + when.getUTCMinutes(); }
}

export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

export function clockString(minutes) {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function minutesFromTime(t) {
  const [h, m] = String(t || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function humanDuration(mins) {
  if (mins == null) return null;
  const h = Math.floor(mins / 60), m = Math.round(mins % 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

// ── Units ───────────────────────────────────────────────────────────────────
// Storage is metric, always. These exist so the user hears their own units
// read back at them and never has to do the conversion in their head.

export const kgToLb = kg => Math.round(kg * 2.2046226 * 10) / 10;
export const lbToKg = lb => Math.round(lb / 2.2046226 * 100) / 100;
export const cmToIn = cm => Math.round(cm / 2.54 * 10) / 10;
export const inToCm = i  => Math.round(i * 2.54 * 10) / 10;

export function sayWeight(kg, units) {
  if (kg == null) return null;
  return units === 'imperial' ? `${kgToLb(kg)} lb` : `${Math.round(kg * 10) / 10} kg`;
}

export function sayWeightDelta(kg, units) {
  if (kg == null) return null;
  const v = units === 'imperial' ? kgToLb(Math.abs(kg)) : Math.round(Math.abs(kg) * 10) / 10;
  const u = units === 'imperial' ? 'lb' : 'kg';
  if (Math.abs(kg) < 0.05) return `flat`;
  return `${kg < 0 ? 'down' : 'up'} ${v} ${u}`;
}

export function sayLength(cm, units) {
  if (cm == null) return null;
  return units === 'imperial' ? `${cmToIn(cm)} in` : `${Math.round(cm * 10) / 10} cm`;
}

// ── Auth ────────────────────────────────────────────────────────────────────
// Two ways in, both landing on a Supabase user:
//   1. An OAuth access token we issued (stored hashed) — this is the path that
//      makes "Sign in with Wrought" appear inside ChatGPT and Claude.
//   2. A raw Supabase session JWT, pasted from the web app. Unglamorous, works
//      in every client on earth, and is the fallback when a connector's OAuth
//      implementation is having a bad day.

// "COULD NOT CHECK" IS NOT "NOT SIGNED IN". The founder's night: a migration
// applied mid-session bounced PostgREST for three seconds, the token lookup
// failed, this function fell through to the JWT path (which cannot vouch for
// an opaque OAuth token), returned null, and the server answered 401 with a
// sign-in challenge. ChatGPT reads a 401 as a DEAD TOKEN: it marked the
// connector unavailable, stopped calling tools for the rest of the session,
// and needed a manual reconnect six minutes later — for a blip that was over
// before the next set. A transient failure has to come back as a transient
// answer (503, retry), never as an authentication verdict. The dashboard has
// the same rule in different words: a network failure is never answered with
// a password form.
export class AuthUnavailable extends Error {
  constructor(why = 'auth_unavailable') { super(why); this.name = 'AuthUnavailable'; }
}

// Errors that say nothing about the token: no HTTP status at all (a
// PostgREST or network failure), a server-side 5xx, a rate limit, a timeout.
// A 401/403/404 from the auth API is a verdict about the credential and stands.
const transient = e => !e || e.status == null || e.status >= 500 || e.status === 429 || e.status === 408;

// THE DEVICE KEY, CHECKED — the same rule for the phone's key. The iPhone app
// forgets a key the server refuses (`invalid_key`) and shows its connect card
// again, which is right for a revoked key and wrong for a lookup that never
// ran: a schema reload or a gateway blip answered as `invalid_key` would
// disconnect a good phone for good and leave its old key active on the
// account. A lookup that failed is a 503 the phone retries, never a refusal.
// /ingest and /api/voice both decide here, so the two doors cannot disagree.
//
// @returns null when the key is good, else { status, error } to answer with.
export function deviceKeyVerdict(key, lookupError) {
  if (lookupError) return { status: 503, error: 'key_check_failed' };
  if (!key || key.revoked) return { status: 401, error: 'invalid_key' };
  return null;
}

/**
 * The pure decision: given what each lookup said, is this a user, nobody, or
 * a question that could not be answered right now.
 *
 * @returns 'user' | 'none' | 'unavailable'
 */
export function authVerdict({ lookupFailed = false, jwtUser = null, jwtError = null } = {}) {
  if (jwtUser) return 'user';
  // The issued-token table could not be read and the JWT path cannot vouch
  // for an opaque token — the credential may be perfectly good.
  if (lookupFailed) return 'unavailable';
  if (jwtError && transient(jwtError)) return 'unavailable';
  return 'none';
}

export async function getAuthUser(event) {
  const h = event.headers?.authorization || event.headers?.Authorization || '';
  if (!h.startsWith('Bearer ') || !supabase) return null;
  const token = h.slice(7).trim();
  if (!token) return null;

  let lookupFailed = false;
  try {
    const hash = createHash('sha256').update(token).digest('base64url');
    const { data: row, error } = await supabase.from('wrought_oauth_tokens')
      .select('user_id, client_id, expires_at').eq('token_hash', hash).maybeSingle();
    if (error) throw error;
    if (row && new Date(row.expires_at).getTime() > Date.now()) {
      const { data, error: uErr } = await supabase.auth.admin.getUserById(row.user_id);
      // A token we issued ourselves already passed the second factor at the
      // moment it was authorised — see oauth-authorize-complete.js. Re-checking
      // here would demand a code from ChatGPT, which has no way to ask for one.
      // Which grant it came through rides along, non-enumerable, so the reply
      // can say which record this connector's connections write to — see
      // lib/connections.js — without the grant ever reaching a reply or a row.
      if (data?.user) return withVia(data.user, row, hash);
      // A deleted account is a dead token; anything else is a failed check.
      if (uErr && transient(uErr)) throw uErr;
    }
  } catch (e) {
    lookupFailed = transient(e);
  }

  let jwtUser = null, jwtError = null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error) jwtError = error;
    else if (data?.user && await mfaSatisfied(data.user, token)) jwtUser = data.user;
  } catch (e) { jwtError = e; }

  const verdict = authVerdict({ lookupFailed, jwtUser, jwtError });
  if (verdict === 'unavailable') throw new AuthUnavailable();
  return verdict === 'user' ? jwtUser : null;
}

// ── Two-factor, enforced where it actually matters ──────────────────────────
// A second factor the browser checks and the server does not is decoration. The
// password alone still produces a valid session JWT, and every endpoint here
// would take it — so the gate has to be on this side, on the one path that
// everything goes through.
//
// Supabase stamps `aal` on the session: aal1 means one factor was presented,
// aal2 means the second one actually was. The claim on its own proves nothing —
// somebody with no factors is legitimately aal1 forever — so it is only a
// failure when the account HAS a verified factor and the token says aal1.

const FACTOR_CACHE = new Map();          // user_id -> { has, until }
const FACTOR_TTL_MS = 5 * 60 * 1000;

function tokenClaims(jwt) {
  try {
    const payload = String(jwt).split('.')[1];
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) || {};
  } catch { return {}; }
}

export async function hasVerifiedFactor(userId) {
  const hit = FACTOR_CACHE.get(userId);
  if (hit && hit.until > Date.now()) return hit.has;

  try {
    const { data, error } = await supabase.auth.admin.mfa.listFactors({ userId });
    if (error) throw error;
    const has = (data?.factors || []).some(f => f.status === 'verified');
    FACTOR_CACHE.set(userId, { has, until: Date.now() + FACTOR_TTL_MS });
    return has;
  } catch {
    // The lookup failed. Prefer the last answer we actually got, even expired —
    // an outage must not quietly switch somebody's second factor off. With no
    // answer ever recorded, allow the request: locking every user out of their
    // own health record because an admin endpoint blinked is the worse failure,
    // and the vast majority have no second factor to bypass.
    return hit ? hit.has : false;
  }
}

// Exported so a freshly enrolled factor takes effect immediately rather than up
// to five minutes later.
export function forgetFactorCache(userId) { FACTOR_CACHE.delete(userId); }

export async function mfaSatisfied(user, jwt) {
  if (tokenClaims(jwt).aal === 'aal2') return true;
  return !(await hasVerifiedFactor(user.id));
}

export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = t => createHash('sha256').update(t).digest('base64url');

// ── Profile ─────────────────────────────────────────────────────────────────

const DEFAULT_PROFILE = {
  timezone: 'America/Toronto', units: 'metric', height_cm: null, birth_year: null,
  sex: null, training_age: null, equipment: null, train_days: null, dietary: null,
  strength_per_week: null, cardio_per_week: null, minutes_per_week: null,
  track: 'general', sport: null,
  bluntness: 'honest', notes: null,
};

/** True when the platform knows the zone — "America/Toronto", never "Eastern". Pure. */
export function validTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

export async function getProfile(userId) {
  const { data } = await supabase.from('wrought_profile').select('*').eq('user_id', userId).maybeSingle();
  const p = { ...DEFAULT_PROFILE, ...(data || {}), user_id: userId, _exists: !!data };
  // A zone the platform does not know made every date fall back to UTC — a
  // late-night snack filed under tomorrow — while the default profile says
  // Toronto. One answer: an unknown zone reads as the default, and says so.
  if (!validTimezone(p.timezone)) { p._timezone_unknown = p.timezone ?? null; p.timezone = DEFAULT_PROFILE.timezone; }
  return p;
}

export async function getMemory(userId, category) {
  let q = supabase.from('wrought_memory').select('fact, category, confidence, created_at')
    .eq('user_id', userId).eq('active', true).order('created_at', { ascending: false }).limit(40);
  if (category) q = q.eq('category', category);
  const { data } = await q;
  return data || [];
}

export async function getGoals(userId) {
  const { data } = await supabase.from('wrought_goals').select('*')
    .eq('user_id', userId).eq('active', true).order('created_at', { ascending: false });
  return data || [];
}

export async function getWindow(userId) {
  const { data } = await supabase.from('wrought_eating_window').select('*')
    .eq('user_id', userId).maybeSingle();
  return data || null;
}

// ── The eating window ───────────────────────────────────────────────────────
// Snacking is a time problem before it is a food problem. Nobody eats 900
// calories of crisps at 2pm — they do it at 11pm standing at the counter with
// the fridge door open. So the window gets its own arithmetic, and the answer
// is always a countdown rather than a lecture.

export function windowStatus(win, tz, now = new Date()) {
  if (!win || !win.active) return null;
  const nowMin  = localMinutesFor(tz, now);
  const opens   = minutesFromTime(win.opens_at);
  const closes  = minutesFromTime(win.closes_at);
  const overnight = closes < opens;                       // e.g. 18:00 → 02:00
  const open = overnight ? (nowMin >= opens || nowMin < closes)
                         : (nowMin >= opens && nowMin < closes);

  let minutesLeft = null, minutesUntilOpen = null;
  if (open) {
    minutesLeft = closes > nowMin ? closes - nowMin : (1440 - nowMin) + closes;
  } else {
    minutesUntilOpen = opens > nowMin ? opens - nowMin : (1440 - nowMin) + opens;
  }

  return {
    open,
    opens_at: win.opens_at, closes_at: win.closes_at,
    strictness: win.strictness,
    now_local: clockString(nowMin),
    minutes_left: minutesLeft,
    minutes_until_open: minutesUntilOpen,
    say: open
      ? `Window is open until ${win.closes_at} — ${humanDuration(minutesLeft)} left.`
      : `Window is shut. It opens at ${win.opens_at}, in ${humanDuration(minutesUntilOpen)}.`,
  };
}

// ── Fasting — the record, not the plan ──────────────────────────────────────
// The eating window above is a timetable. This is the train: what actually
// happened last night. Keeping them apart matters, because a product that reads
// the plan as the record ends up congratulating somebody for a fast they did not
// do — and once it has done that twice, none of its numbers mean anything.
//
// It is a trust system on purpose. "Stopped at eight, ate again at noon" is a
// complete entry, said the next morning, with nothing to press at either end. A
// tracker that needs a button at 8pm measures the evenings somebody remembered
// to open it — which is exactly how every food log dies.

export function fastLength(from, to) {
  if (!from || !to) return null;
  const f = minutesFromTime(from), t = minutesFromTime(to);
  // Crossing midnight is the ordinary case, not the exception: the fast that
  // matters runs from dinner to the next day. Equal times mean a full 24h.
  const mins = t > f ? t - f : (1440 - f) + t;
  return Math.round((mins / 60) * 10) / 10;
}

export function fastingSummary(rows = []) {
  const hours = rows
    .map(r => r?.detail?.hours)
    .filter(h => Number.isFinite(h) && h > 0);

  if (!hours.length) {
    return { count: 0, average_hours: null, longest_hours: null, say: 'No fasts logged yet.' };
  }

  const total   = hours.reduce((a, b) => a + b, 0);
  const average = Math.round((total / hours.length) * 10) / 10;
  const longest = Math.max(...hours);

  return {
    count: hours.length,
    average_hours: average,
    longest_hours: longest,
    // No target, no streak, no score. A fast is a thing that happened, and the
    // moment this starts grading them it becomes a reason to skip breakfast to
    // keep a number alive.
    say: hours.length === 1
      ? `One fast logged: ${hours[0]}h.`
      : `${hours.length} fasts logged, averaging ${average}h. Longest ${longest}h.`,
  };
}

// ── Reading a day ───────────────────────────────────────────────────────────
// One function, every number for one calendar day, already added up. The brief,
// the dashboard and the coach all call this and therefore cannot disagree.

const num = v => (Number.isFinite(+v) ? +v : 0);
// A stored figure, or null when there is none: null, "" and words ("~400",
// "about 400") are no figure at all. Number("") is 0 and Number(null) is 0, so
// reading either through num() files a meal with no figure as a 0-kcal meal.
const figureOf = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

// The running totals a phone or watch sends — the numbers that are only true
// AS OF the moment they were sent. A heart rate is a reading with its own
// time; a step count is a claim about the day so far.
export const DEVICE_RUNNING_TOTALS = new Set([
  'steps', 'active_calories', 'distance_km', 'active_minutes', 'resting_calories',
  'stand_minutes', 'stand_hours', 'flights', 'distance_cycling_km', 'distance_swimming_km',
]);

/**
 * HOW FRESH THE WATCH'S NUMBERS ARE, in words — pure.
 *
 * The founder at 7pm, reading 8,020 steps that the phone had sent at 6:01:
 * "my steps are always behind … they never match up, should be instant". The
 * number was true AS OF 6:01 and nothing said so, which makes an ordinary
 * sync gap read as a wrong number — the as_of comment on dayFacts made the
 * same point in August and the time still never reached a sentence.
 *
 * Today: the clock time and how long ago, and past twenty minutes the one
 * thing that makes it current (open the app — the phone sends the moment it
 * opens). A finished day: whether the phone ever sent its final total. A day
 * the phone stopped reporting part-way through is SHORT, and says so rather
 * than passing a 6pm figure off as the whole day.
 *
 * @param asOf     ISO time of the newest running-total row for the day
 * @param final    a `day_final` total arrived — the phone closed the day
 * @param open     the day is today in their zone
 * @returns null when the watch sent nothing that day
 */
export const FRESH_STALE_MINUTES = 20;

// The one action that makes a figure current, by what sent it. The Wrought
// app sends the moment it opens; Health Auto Export sends when it is opened
// or on its own schedule; anything else, when it next syncs.
function refreshFor(source) {
  if (source === 'wrought_ios') return 'open the Wrought app on your phone to send the latest';
  if (source === HOST_HEALTH_SOURCE) return 'refresh the connected Health summary and import it into Wrought';
  if (source === 'apple_health') return 'open Health Auto Export on your phone to send the latest';
  return 'the latest arrives when the device next syncs';
}

/**
 * What a cached brief verdict was written from — pure. A verdict is reused
 * only while every figure its numbers depend on still stands: the food, the
 * training, the work, the watch's running totals and basal, a weigh-in, and
 * the burn they add up to. Shared by the brief and the nightly pass, so a row
 * either writes is judged by the same rule.
 */
export function briefStamp({ day = null, balance = null } = {}) {
  return JSON.stringify([
    day?.food?.calories ?? null, day?.food?.meals ?? null, day?.training?.sessions ?? null,
    day?.activity?.count ?? null, day?.activity?.minutes ?? null,
    day?.device?.steps ?? null, day?.device?.active_calories ?? null, day?.device?.resting_calories ?? null,
    day?.body?.weight_kg ?? null, balance?.known ? balance.calories_out : null,
  ]);
}

export function deviceFreshness({ asOf = null, final = false, timezone = 'UTC', now = new Date(), open = true, source = null, date = null } = {}) {
  if (!asOf && !final) return null;
  // Assistant imports are retrieval timestamps, not evidence of the phone's last sync.
  if (source === HOST_HEALTH_SOURCE && asOf && open) {
    const at = new Date(asOf);
    if (!Number.isNaN(+at)) {
      const age = Math.max(0, Math.round((+now - +at) / 60000));
      const when = minutesClock(localMinutesFor(timezone, at));
      return {final:false, short:false, stale:age >= FRESH_STALE_MINUTES, at:when, minutes_old:age, as_of:at.toISOString(), source, refresh:refreshFor(source), say:'Health totals retrieved at '+when+'; device sync may be older'};
    }
  }
  if (!open) {
    if (final && source === HOST_HEALTH_SOURCE) return {final:true, short:false, stale:false, source, say:'closed local-day query; device sync may be older than the retrieval'};
    if (final) return { final: true, short: false, stale: false, say: 'the full day, as the phone closed it' };
    const at = new Date(asOf);
    if (Number.isNaN(at.getTime())) return null;
    // A send that landed AFTER the day ended carried the whole day — Health
    // Auto Export re-sends yesterday's totals with this morning's export — so
    // it is never "short", and 7:12am is not a time on the day being read.
    if (date && localDateFor(timezone, at) > date) {
      return { final: true, short: false, stale: false, source, say: 'the full day, sent after it closed' };
    }
    const when = minutesClock(localMinutesFor(timezone, at));
    return {
      final: false, short: true, stale: true, at: when, as_of: at.toISOString(), source,
      say: `short — the phone last sent this day at ${when}, so anything after that never reached it`,
    };
  }
  // Only closing-pass rows on today (a phone east of the profile's zone
  // files its closed day onto the profile's today): no stamp at all — never
  // the epoch, and never "the full day" on a day still running.
  if (!asOf) return null;
  const at = new Date(asOf);
  if (Number.isNaN(at.getTime())) return null;
  const minutes = Math.max(0, Math.round((now.getTime() - at.getTime()) / 60000));
  const when = minutesClock(localMinutesFor(timezone, at));
  const ago = minutes < 2 ? 'just now'
    : minutes < 60 ? `${minutes} min ago`
    : minutes < 120 ? 'about an hour ago'
    : `about ${Math.round(minutes / 60)} hours ago`;
  const stale = minutes >= FRESH_STALE_MINUTES;
  return {
    final: false, short: false, stale, at: when, minutes_old: minutes, as_of: at.toISOString(), source,
    refresh: refreshFor(source),
    say: stale
      ? `as of ${when} (${ago}) — anything since is not in yet; ${refreshFor(source)}`
      : `as of ${when}`,
  };
}

/**
 * Apple's basal-so-far carried to the whole day — pure.
 *
 * @param rows  the day's resting_calories rows (after ingest's collapse, one)
 * @returns the whole-day figure, the value as sent when it cannot be carried,
 *          or null when it is too early in the day to carry honestly
 */
export function restingToMidnight(rows = [], timezone = 'UTC') {
  if (!rows.length) return null;
  const total = rows.reduce((a, m) => a + num(m.value), 0);
  if (!(total > 0)) return null;
  const row = rows[rows.length - 1];
  // A closed day, or a source that stamps the day bucket rather than the
  // moment it sent: used as sent.
  if (row.source_ref === 'day_final' || !['wrought_ios', HOST_HEALTH_SOURCE].includes(row.source) || !row.measured_at) return Math.round(total);
  const mins = localMinutesFor(timezone, new Date(row.measured_at));
  if (!(mins >= 240)) return null;          // too early to carry — the formula stands in
  if (mins >= 1439) return Math.round(total);
  return Math.round(total * 1440 / mins);
}

/**
 * The device's clock for one day — pure. The newest running-total row (by when
 * the SERVER received it: Health Auto Export stamps measured_at at midnight)
 * gives the freshness stamp and names who sent it; the day's resting rows give
 * Apple's basal carried to midnight.
 */
export function deviceClock(mets = [], { timezone = 'UTC', date = null, open = true, now = new Date() } = {}) {
  const captureStamp = m => m?.source === HOST_HEALTH_SOURCE ? m.measured_at : m?.created_at || m?.measured_at;
  const newestTotal = mets.filter(m => DEVICE_RUNNING_TOTALS.has(m.metric) && (m.source_ref !== 'day_final' || m.source === HOST_HEALTH_SOURCE && !open))
    .sort((a, b) => String(captureStamp(a)).localeCompare(String(captureStamp(b)))).slice(-1)[0] || null;
  return {
    newest: newestTotal,
    resting_whole_day: restingToMidnight(mets.filter(m => m.metric === 'resting_calories'), timezone),
    fresh: deviceFreshness({
      asOf: newestTotal?.source === HOST_HEALTH_SOURCE ? newestTotal.measured_at : newestTotal?.created_at || newestTotal?.measured_at || null,
      source: newestTotal?.source || null,
      final: mets.some(m => DEVICE_RUNNING_TOTALS.has(m.metric) && m.source_ref === 'day_final'),
      timezone, open, date, now,
    }),
  };
}

export async function readReportSource(query) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await query();
      if (result && !result.error && Array.isArray(result.data))
        return { data: result.data, status: 'read' };
    } catch { /* retry once */ }
  }
  return { data: [], status: 'failed' };
}

// Latest measured performance markers, restricted to the report date.
// A sparse metric (VO2 max in particular) need not be recorded every day.
export function reportMarkers(userId, date) {
  return readReportSource(() => supabase.from('wrought_metrics')
    .select('metric,value,unit,local_date,measured_at,source')
    .eq('user_id', userId).in('metric',['vo2max','resting_hr','hrv','hr_recovery','walking_hr','six_min_walk'])
    .gte('local_date',addDays(date,-90)).lte('local_date',date)
    .order('measured_at',{ascending:false}).limit(2000));
}

export async function dayFacts(userId, profile, date) {
  // Retry each independent source, and distinguish a successful empty read
  // from a failed read. A gateway error must never become a zero-food day.
  const [eventRead, metricRead] = await Promise.all([
    readReportSource(() => supabase.from('wrought_events')
      .select('id, event_type, occurred_at, summary, detail, estimated, source')
      .eq('user_id', userId).eq('local_date', date).order('occurred_at', { ascending: true })),
    readReportSource(() => supabase.from('wrought_metrics')
      .select('metric, value, unit, measured_at, source_ref, source, created_at')
      .eq('user_id', userId).eq('local_date', date)),
  ]);
  const events = eventRead.data, metrics = metricRead.data;

  // A shift the database refused to type is still a shift. Promoted here, at
  // the boundary, so every filter below sees what the row MEANS rather than
  // what a missing migration forced it to be stored as.
  const evs = withEffectiveTypes(events || []);
  const mets = reconcileHealthTotals(metrics || []);
  const units = profile.units;

  // Food — every calorie from a plain-English meal is an inference, and the
  // whole product's credibility rests on saying so.
  const meals = evs.filter(e => e.event_type === 'food' || e.event_type === 'drink');
  // ALL of it, not the big three. The founder: "it doesn't show the grams of
  // fat and all the other nutrients — that should always do that, a total
  // always of everything you've eaten and broken down." Sugar, fibre and
  // saturated fat were on every stored row and summed nowhere.
  // Each item rounded BEFORE it is summed, so the rows a card prints add up
  // to the total printed under them — a model can store 100.4, and three of
  // those read 100, 100, 100 over a total of 301.
  const r = v => Math.round(num(v));
  const food = meals.reduce((a, e) => ({
    calories:  a.calories  + r(e.detail?.calories),
    protein_g: a.protein_g + r(e.detail?.protein_g),
    carbs_g:   a.carbs_g   + r(e.detail?.carbs_g),
    fat_g:     a.fat_g     + r(e.detail?.fat_g),
    sugar_g:   a.sugar_g   + r(e.detail?.sugar_g),
    fibre_g:   a.fibre_g   + r(e.detail?.fibre_g),
    sat_fat_g: a.sat_fat_g + r(e.detail?.sat_fat_g),
  }), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, sugar_g: 0, fibre_g: 0, sat_fat_g: 0 });
  const foodEstimated = meals.some(e => e.estimated);
  // Sugar, fibre and saturated fat are null for the day when NO item carries
  // them. The sums start at zero, so a day where nobody ever stated a sugar
  // figure read "0g sugar, 0g fibre" on every surface — a zero that was never
  // there, and one a person reads as a fact about what they ate.
  const carries = k => meals.some(e => e.detail?.[k] != null && e.detail[k] !== '' && Number.isFinite(Number(e.detail[k])));
  const minor = k => (carries(k) ? Math.round(food[k]) : null);

  // A meal with no calorie figure is UNKNOWN, not zero, and the difference is
  // the whole estimates doctrine. Summing nulls to zero is right for the
  // arithmetic and catastrophic for the sentence built on it: "0 calories
  // today" reads as a fact about a day somebody ate on. Counting the silent
  // meals is what lets the verdict say "macros unknown for one of them"
  // instead of stating a number that is confidently wrong.
  // Words in the calories field ("~400") are no figure either — the same rule
  // every item below is read by, or one reply says "no calories on it" and
  // "0 kcal" about the same sausage.
  const mealsUncounted = meals.filter(e => figureOf(e.detail?.calories) == null).length;

  // A low total can mean two completely different things: a complete day on
  // too little food, or an incomplete diary. The user is the only person who
  // can settle that distinction. `review_intake_days` stores their answer as
  // a note rather than inventing the missing meals, and every reader carries
  // it as record quality — never as nutrition.
  const intakeReview = [...evs].reverse().find(e =>
    e.event_type === 'note' && e.detail?.kind === 'intake_log_review');
  const foodLogComplete = intakeReview
    ? intakeReview.detail?.complete === true
    : null;

  // Late eating — the number that actually explains a stalled week.
  const lastMeal = meals.length ? meals[meals.length - 1] : null;
  const lastMealMin = lastMeal ? localMinutesFor(profile.timezone, new Date(lastMeal.occurred_at)) : null;

  // Training, and — separately — work.
  const workouts = evs.filter(e => e.event_type === 'workout');
  const activities = evs.filter(e => e.event_type === 'activity');
  const trainedMinutes = workouts.reduce((a, e) => a + num(e.detail?.minutes), 0);
  const muscles = [...new Set(workouts.flatMap(e => e.detail?.muscles || []))];
  const volumeKg = workouts.reduce((a, e) =>
    a + (e.detail?.exercises || []).reduce((b, x) =>
      b + num(x.sets) * num(x.reps) * num(x.weight_kg), 0), 0);

  // Weight — a hand-logged number and a smart scale are the same fact.
  const weightEvents = evs.filter(e => e.event_type === 'weight')
    .map(e => num(e.detail?.value_kg)).filter(Boolean);
  const weightMetrics = mets.filter(m => m.metric === 'weight_kg').map(m => num(m.value));
  const allWeights = [...weightEvents, ...weightMetrics];
  const weightKg = allWeights.length
    ? Math.round((allWeights.reduce((a, b) => a + b, 0) / allWeights.length) * 100) / 100
    : null;

  const metricSum = name => {
    const rows = mets.filter(m => m.metric === name);
    return rows.length ? rows.reduce((a, m) => a + num(m.value), 0) : null;
  };
  const metricAvg = name => {
    const rows = mets.filter(m => m.metric === name);
    return rows.length ? Math.round((rows.reduce((a, m) => a + num(m.value), 0) / rows.length) * 10) / 10 : null;
  };
  // When the phone last sent, and the basal carried to midnight — pure, and
  // tested by what it returns, because a revert here reads as a perfectly
  // plausible smaller burn.
  const clock = deviceClock(mets, { timezone: profile.timezone, date, open: date === localDateFor(profile.timezone) });
  const restingSoFar = metricSum('resting_calories');
  const restingWholeDay = clock.resting_whole_day;
  const activeSoFar = metricSum('active_calories');

  const sleepMin = metricSum('sleep_minutes')
    ?? (evs.find(e => e.event_type === 'sleep') ? num(evs.find(e => e.event_type === 'sleep').detail?.minutes) : null);

  return {
    date,
    read_status: { log: eventRead.status, wearable: metricRead.status },
    logged: evs.length > 0 || mets.length > 0,
    entries: evs.length,
    food: {
      ...roundMacros(food),
      sugar_g: minor('sugar_g'), fibre_g: minor('fibre_g'), sat_fat_g: minor('sat_fat_g'),
      meals: meals.length,
      estimated: foodEstimated,
      meals_uncounted: mealsUncounted,
      log_complete: foodLogComplete,
      last_meal_at: lastMealMin != null ? clockString(lastMealMin) : null,
      last_meal_summary: lastMeal?.summary || null,
      say: !meals.length
        ? 'Nothing logged.'
        // Every meal silent: the total is not zero, it is unknown, and saying
        // zero here is the single easiest way to be confidently wrong.
        : mealsUncounted === meals.length
          // CALORIES, not macros: the 6 October toast went in with no figure
          // at all, and "no macros on it" read as a detail missing from a
          // counted item rather than an item that counts for nothing.
          ? `${meals.length} thing${meals.length === 1 ? '' : 's'} logged, no calories on ${meals.length === 1 ? 'it' : 'any of them'} yet — the total is unknown rather than zero.`
          : `${Math.round(food.calories)} kcal · ${Math.round(food.protein_g)}g protein · ${Math.round(food.carbs_g)}g carbs${
              [minor('sugar_g') != null ? `${minor('sugar_g')}g sugar` : null, minor('fibre_g') != null ? `${minor('fibre_g')}g fibre` : null].filter(Boolean).join(', ').replace(/^(.+)$/, ' ($1)')
            } · ${Math.round(food.fat_g)}g fat${minor('sat_fat_g') != null ? ` (${minor('sat_fat_g')}g saturated)` : ''}` +
            (foodEstimated ? ' (estimated from what you described)' : '') +
            (mealsUncounted ? ` — and ${mealsUncounted} logged with no macros, so the real total is higher.` : ''),
    },
    training: {
      sessions: workouts.length,
      minutes: trainedMinutes,
      muscles,
      volume_kg: Math.round(volumeKg),
      summaries: workouts.map(w => w.summary),
      // The rows themselves, so the burn can be worked out from a watch's own
      // figure where there is one and from the minutes where there is not.
      entries: workouts.map(w => ({ id: w.id, event_type: 'workout', summary: w.summary, at: clockString(localMinutesFor(profile.timezone,new Date(w.occurred_at))), detail: w.detail || {} })),
      say: workouts.length
        ? `${workouts.length} session${workouts.length === 1 ? '' : 's'}, ${trainedMinutes} min` +
          (muscles.length ? ` — ${muscles.join(', ')}` : '')
        : 'Rest day (nothing logged).',
    },
    // Work and daily life — the third burn, and for anybody with a physical job
    // the biggest of the three. Deliberately NOT part of `training`: a shift is
    // not a session and must never count toward the weekly target or the matrix.
    activity: {
      count: activities.length,
      minutes: Math.round(activities.reduce((a, e) => a + num(e.detail?.hours) * 60, 0)),
      summaries: activities.map(a => a.summary),
      entries: activities.map(a => ({ id: a.id, event_type: 'activity', summary: a.summary, detail: a.detail || {} })),
      say: activities.length
        ? activities.map(a => a.summary).join('; ')
        : 'Nothing logged.',
    },
    body: {
      weight_kg: weightKg,
      weight_say: sayWeight(weightKg, units),
      body_fat_pct: metricAvg('body_fat_pct'),
    },
    device: {
      // WHEN THE WATCH LAST SPOKE. The founder, wrist at 1,173 steps beside a
      // dashboard saying 381: "the shit ain't adding up." Both numbers were
      // true — the dashboard's was three hours old, and nothing on the screen
      // said so, which turns an ordinary sync gap into the product looking
      // broken. A stale figure presented without its time is indistinguishable
      // from a wrong one, and the difference is the whole argument.
      as_of: mets.length
        ? mets.map(m => m.measured_at).filter(Boolean).sort().slice(-1)[0] || null
        : null,
      // …and that time IN WORDS, for the running totals only. `as_of` above
      // is the newest row of any kind, and a resting heart rate stamped at
      // 7am says nothing about whether the steps are current.
      //
      // The stamp is when the SERVER RECEIVED the total (created_at — ingest
      // replaces a day's running totals on every send, so the newest row's
      // creation is the last send), not measured_at: Health Auto Export stamps
      // its daily totals at the day's midnight, which would read "as of
      // 12:00am" all day.
      fresh: clock.fresh,
      steps: metricSum('steps'),
      active_calories: activeSoFar,
      recorded_energy: activeSoFar != null && restingSoFar != null ? {active_calories:activeSoFar, resting_calories:restingSoFar, total_calories:Math.round(activeSoFar + restingSoFar), estimated_by_device:true} : null,
      // Apple's own basal figure, when the watch sent one. Used as the resting
      // half of the burn so the pair stays in Apple's frame — see energyBalance.
      //
      // …CARRIED TO MIDNIGHT. Apple's basal is accumulated from midnight to
      // the moment it was sent, so the 6pm figure is three-quarters of a day,
      // and using it as the day's resting burn understated the founder's burn
      // by roughly six hundred at teatime — in the direction that tells
      // somebody to eat less than they need. A body spends its basal at a
      // steady rate, so the so-far figure is carried to midnight at that rate
      // (the phone stamps the moment it sent). Only from four hours in: before
      // that the multiplier is large enough to magnify noise, and the formula
      // stands in. A day the phone closed with its final total is whole as it
      // is; a source that stamps the day bucket rather than the send cannot be
      // carried and is used as sent, as before.
      resting_calories: restingWholeDay,
      resting_so_far: restingSoFar,
      resting_projected: restingWholeDay != null && restingSoFar != null && restingWholeDay !== restingSoFar,
      distance_km: metricSum('distance_km'),
      active_minutes: metricSum('active_minutes'),
      stand_minutes: metricSum('stand_minutes'),
      stand_hours: metricSum('stand_hours'),
      flights: metricSum('flights'),
      resting_hr: metricAvg('resting_hr'),
      hrv: metricAvg('hrv'),
      sleep_minutes: sleepMin,
      sleep_say: sleepMin ? humanDuration(sleepMin) : null,
      // EVERYTHING ELSE THE DEVICE SENT, whatever it was.
      //
      // The named fields above exist because something computes against them.
      // This is the other half of the founder's ask — "all the matrix that is
      // captured by this watch should be on that app, there's so many things"
      // — and it is deliberately generic: a metric added at the door shows up
      // on the dashboard the same day, with no second edit here and no third
      // one on the page. The alternative is a bespoke line per metric, which
      // is exactly how a hub stops accepting new things.
      readings: [...new Set(mets.map(m => m.metric))].map(name => {
        const rows = mets.filter(m => m.metric === name);
        // Counts and durations add up over a day; a heart rate does not.
        const cumulative = /calories|steps|distance|minutes|flights|water|hours/.test(name);
        const value = cumulative
          ? rows.reduce((a, m) => a + num(m.value), 0)
          : rows.reduce((a, m) => a + num(m.value), 0) / rows.length;
        return {
          metric: name,
          value: Math.round(value * 100) / 100,
          unit: rows[0].unit || '',
          samples: rows.length,
          cumulative,
          as_of: rows.map(m => m.measured_at).filter(Boolean).sort().slice(-1)[0] || null,
          sources: [...new Set(rows.map(m => m.source).filter(Boolean))],
        };
      }).sort((a, b) => a.metric.localeCompare(b.metric)),
      sources: [...new Set(mets.map(m => m.metric))].length ? [...new Set(evs.concat(mets).map(x => x.source).filter(Boolean))] : [],
    },
    // Each entry carries its OWN numbers, not just the day's sum. The founder's
    // complaint, exactly: "one steak's up to the right and the pizza's to the
    // left — should be altogether and then a total." A list of names with a
    // single total above it makes the total unauditable; you cannot see which
    // item is the 750 and which is the 300, so a mis-heard entry hides inside
    // an average forever.
    log: evs.map(e => ({
      id: e.id, type: e.event_type, at: clockString(localMinutesFor(profile.timezone, new Date(e.occurred_at))),
      summary: e.summary, estimated: e.estimated,
      // A figure stored as words ("~400", "") is no figure: null, never the
      // 0 that Number() makes of it.
      calories:  figureOf(e.detail?.calories),
      protein_g: figureOf(e.detail?.protein_g),
      carbs_g:   figureOf(e.detail?.carbs_g),
      fat_g:     figureOf(e.detail?.fat_g),
      sugar_g:   figureOf(e.detail?.sugar_g),
      fibre_g:   figureOf(e.detail?.fibre_g),
      sat_fat_g: figureOf(e.detail?.sat_fat_g),
      // What kinds of food it was — the meal score reads it so the sugar in a
      // whole apple is not marked down like the sugar in a cola.
      ...(Array.isArray(e.detail?.categories) && e.detail.categories.length ? { categories: e.detail.categories } : {}),
    })),
  };
}

function roundMacros(f) {
  return {
    calories:  Math.round(f.calories),
    protein_g: Math.round(f.protein_g),
    carbs_g:   Math.round(f.carbs_g),
    fat_g:     Math.round(f.fat_g),
    sugar_g:   Math.round(f.sugar_g || 0),
    fibre_g:   Math.round(f.fibre_g || 0),
    sat_fat_g: Math.round(f.sat_fat_g || 0),
  };
}

/**
 * One item's numbers as words — "1,150 kcal · 70g protein · 100g carbs
 * (10g sugar, 11g fibre) · 50g fat (20g saturated)". The ONE renderer for a
 * food line, used by the log confirmation, the day total, the receipt and the
 * whole-day read, so an item can never be read out four different ways. A
 * figure that is not on the row is left out rather than shown as zero; no
 * figures at all says so.
 */
export function macroLine(x = {}) {
  const n = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  const c = n(x.calories), p = n(x.protein_g), cb = n(x.carbs_g), f = n(x.fat_g);
  const su = n(x.sugar_g), fi = n(x.fibre_g), sf = n(x.sat_fat_g);
  if (c == null && p == null && cb == null && f == null) return 'no calories or macros on it yet';
  const parts = [];
  if (c != null) parts.push(`${c.toLocaleString()} kcal`);
  if (p != null) parts.push(`${p}g protein`);
  if (cb != null) {
    const inner = [su != null ? `${su}g sugar` : null, fi != null ? `${fi}g fibre` : null].filter(Boolean);
    parts.push(`${cb}g carbs${inner.length ? ` (${inner.join(', ')})` : ''}`);
  }
  if (f != null) parts.push(`${f}g fat${sf != null ? ` (${sf}g saturated)` : ''}`);
  const missing = [p == null ? 'protein' : null, cb == null ? 'carbs' : null, f == null ? 'fat' : null].filter(Boolean);
  return parts.join(' · ') + (missing.length ? ` — ${missing.join(', ')} not on it` : '');
}

/**
 * One logged item's figures as a confirmation reads them — pure. A food or
 * drink with no calorie figure says so FIRST, in words — "not counted yet: no
 * calories on it" — then whatever macros it does carry. "20g protein — carbs,
 * fat not on it" on its own read as a counted item missing two details: the 6
 * October failure (a food confirmed as though it were complete) one field
 * along. Anything else reads exactly as macroLine does.
 */
export function itemFigures(x = {}, { food = false } = {}) {
  if (food && figureOf(x.calories) == null) {
    const carries = ['protein_g', 'carbs_g', 'fat_g'].some(k => figureOf(x[k]) != null);
    return `not counted yet: no calories on it${carries ? `; ${macroLine({ ...x, calories: null })}` : ''}`;
  }
  return macroLine(x);
}

/**
 * "17:00" → "5:00pm". The one 12-hour clock for an HH:MM stamp off the log, so
 * the log confirmation, the day card and the drawn card read a time the same
 * way as the watch's "as of 6:01pm" beside them. Anything that is not HH:MM
 * comes back as it was.
 */
export const clock12 = hhmm => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return hhmm || '';
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]}${h < 12 ? 'am' : 'pm'}`;
};

/**
 * The macro split of a day BY CALORIES, never grams — fat is 9 kcal a gram
 * against 4, so a gram bar draws a high-fat day as a low-fat one. Sugar is a
 * SUBSET of carbs, never a fourth slice: it rides as its own share of the carb
 * block. One function for the dashboard's log (api-log) and Wrought's chat
 * card, so the two bars are drawn off the same rule. Null with nothing to split.
 */
export function macroSplit(t = {}) {
  const v = x => (Number.isFinite(+x) ? +x : 0);
  const kcal = { protein: v(t.protein_g) * 4, carbs: v(t.carbs_g) * 4, fat: v(t.fat_g) * 9 };
  const sum = kcal.protein + kcal.carbs + kcal.fat;
  if (!sum) return null;
  const pct = x => Math.round((x / sum) * 1000) / 10;
  return {
    protein_pct: pct(kcal.protein),
    carbs_pct: pct(kcal.carbs),
    fat_pct: pct(kcal.fat),
    sugar_pct_of_carbs: v(t.carbs_g) ? Math.round((v(t.sugar_g) / v(t.carbs_g)) * 1000) / 10 : null,
  };
}

// ── Reading a stretch of days ───────────────────────────────────────────────
// Trends beat days. One bad Tuesday means nothing; four bad Tuesdays in a row
// is the entire story, and it is the only thing worth changing behaviour over.

export async function rangeFacts(userId, profile, fromDate, toDate) {
  const [{ data: events }, { data: metrics }] = await Promise.all([
    supabase.from('wrought_events')
      .select('event_type, local_date, occurred_at, summary, detail, estimated')
      .eq('user_id', userId).gte('local_date', fromDate).lte('local_date', toDate)
      .order('local_date', { ascending: true }),
    supabase.from('wrought_metrics')
      .select('metric, value, local_date, source, source_ref, measured_at, created_at')
      .eq('user_id', userId).gte('local_date', fromDate).lte('local_date', toDate),
  ]);

  const evs = withEffectiveTypes(events || []), mets = reconcileHealthTotals(metrics || []);
  const byDay = new Map();
  const dayOf = d => {
    if (!byDay.has(d)) byDay.set(d, {
      date: d, calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0,
      meals: 0, sessions: 0, minutes: 0, volume_kg: 0,
      strength_sessions: 0, cardio_sessions: 0,
      weights: [], steps: 0, sleep_minutes: 0, active_calories: 0,
      muscles: new Set(), logged: false, food_log_complete: null,
      meal_times: [],
    });
    return byDay.get(d);
  };

  for (let d = fromDate; d <= toDate; d = addDays(d, 1)) dayOf(d);

  for (const e of evs) {
    const day = dayOf(e.local_date);
    day.logged = true;
    if (e.event_type === 'food' || e.event_type === 'drink') {
      // Each item rounded before it is summed, exactly as dayFacts does, so
      // the calendar square and the day card never differ by a calorie.
      day.calories  += Math.round(num(e.detail?.calories));
      day.protein_g += Math.round(num(e.detail?.protein_g));
      day.carbs_g   += Math.round(num(e.detail?.carbs_g));
      day.fat_g     += Math.round(num(e.detail?.fat_g));
      day.meals     += 1;
      // WHEN they ate, as minutes into their own day — the raw material of
      // the when-you-eat read. The clock is the entry's own stamp: the time
      // they said, or the minute it was filed, which the confirmation now
      // reads back so a wrong one gets corrected rather than charted.
      const at = e.occurred_at ? localMinutesFor(profile.timezone, new Date(e.occurred_at)) : null;
      if (at != null) day.meal_times.push({
        at, kcal: e.detail?.calories != null ? Math.round(num(e.detail.calories)) : null,
        summary: String(e.summary || '').slice(0, 80), type: e.event_type,
      });
    }
    if (e.event_type === 'note' && e.detail?.kind === 'intake_log_review') {
      day.food_log_complete = e.detail?.complete === true;
    }
    if (e.event_type === 'workout') {
      day.sessions += 1;
      day.minutes  += num(e.detail?.minutes);
      // Strength or stamina, for the commitment the week is read against.
      // The stamp wins; without one the SHAPE of the record decides — sets
      // and reps are lifting, a distance is cardio — and a session that is
      // neither is counted as a session and named as untyped, never guessed.
      const k = String(e.detail?.kind || '').toLowerCase();
      if (k === 'strength' || (!k && (e.detail?.exercises || []).length)) day.strength_sessions += 1;
      else if (k === 'cardio' || k === 'sport' || (!k && num(e.detail?.distance_km) > 0)) day.cardio_sessions += 1;
      day.volume_kg += (e.detail?.exercises || []).reduce((b, x) =>
        b + num(x.sets) * num(x.reps) * num(x.weight_kg), 0);
      for (const m of (e.detail?.muscles || [])) day.muscles.add(m);
    }
    if (e.event_type === 'weight') {
      const w = num(e.detail?.value_kg); if (w) day.weights.push(w);
    }
    if (e.event_type === 'sleep') day.sleep_minutes += num(e.detail?.minutes);
  }

  for (const m of mets) {
    const day = dayOf(m.local_date);
    day.logged = true;
    if (m.metric === 'weight_kg')     day.weights.push(num(m.value));
    if (m.metric === 'steps')         day.steps += num(m.value);
    if (m.metric === 'sleep_minutes') day.sleep_minutes += num(m.value);
    // Carried per day so the calendar can put a measured burn on each square.
    // A measurement always beats a multiplier, but only if it survives the trip.
    if (m.metric === 'active_calories') day.active_calories += num(m.value);
  }

  const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map(d => ({
    date: d.date,
    logged: d.logged,
    calories: Math.round(d.calories) || null,
    protein_g: Math.round(d.protein_g) || null,
    carbs_g: Math.round(d.carbs_g) || null,
    fat_g: Math.round(d.fat_g) || null,
    meals: d.meals,
    food_log_complete: d.food_log_complete,
    sessions: d.sessions,
    strength_sessions: d.strength_sessions,
    cardio_sessions: d.cardio_sessions,
    minutes: d.minutes,
    volume_kg: Math.round(d.volume_kg) || null,
    weight_kg: d.weights.length
      ? Math.round((d.weights.reduce((a, b) => a + b, 0) / d.weights.length) * 100) / 100 : null,
    steps: d.steps || null,
    sleep_minutes: d.sleep_minutes || null,
    active_calories: Math.round(d.active_calories) || null,
    muscles: [...d.muscles],
    meal_times: d.meal_times.sort((a, b) => a.at - b.at),
  }));

  return { from: fromDate, to: toDate, days };
}

const avg = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const r1 = v => (v == null ? null : Math.round(v * 10) / 10);

// A weight trend is not "today minus last Monday" — bodyweight swings two
// kilos on salt, sleep and a salty dinner alone, and reacting to a single
// reading is the most common way people quit.
//
// The rate comes from least squares over the real dates rather than from
// comparing the first half's average to the second half's. That earlier method
// is tempting and wrong: the two half-means sit only about half a span apart,
// so dividing their difference by the full span halves the answer. A genuine
// 0.42 kg/week loss reported as 0.22 is exactly the error that lets somebody
// crash-diet while being told the rate looks sensible — which is also what
// decides whether careFlags fires. Regression uses every point and gets the
// slope right on unevenly spaced weigh-ins too.
export function weightTrend(days, units) {
  const pts = days.filter(d => d.weight_kg != null);
  if (pts.length < 2) {
    return { direction: 'unknown', per_week_kg: null, points: pts.length,
      say: pts.length ? 'Only one weigh-in in this stretch — not enough to call a trend.'
                      : 'No weigh-ins in this stretch.' };
  }

  const x = pts.map(p => daysBetween(pts[0].date, p.date));
  const y = pts.map(p => p.weight_kg);
  const xBar = avg(x), yBar = avg(y);
  const denom = x.reduce((a, xi) => a + (xi - xBar) ** 2, 0);
  const slopePerDay = denom ? x.reduce((a, xi, i) => a + (xi - xBar) * (y[i] - yBar), 0) / denom : 0;
  const perWeek = slopePerDay * 7;

  // The endpoints quoted back are still rolling averages, because a single
  // first and last reading is exactly the noise this function exists to ignore.
  const half  = Math.ceil(pts.length / 2);
  const early = avg(pts.slice(0, half).map(p => p.weight_kg));
  const late  = avg(pts.slice(-half).map(p => p.weight_kg));

  const direction = Math.abs(perWeek) < 0.15 ? 'flat' : perWeek < 0 ? 'down' : 'up';
  return {
    direction,
    per_week_kg: Math.round(perWeek * 100) / 100,
    first: r1(early), last: r1(late), points: pts.length,
    say: direction === 'flat'
      ? `Weight is holding steady around ${sayWeight(late, units)}.`
      : `Trending ${direction} about ${sayWeight(Math.abs(perWeek), units)} a week — averaging ${sayWeight(late, units)} now vs ${sayWeight(early, units)} at the start.`,
  };
}

// The "matrix": muscle group against week. This is the chart that shows you
// have not trained legs since March without anybody having to say it.
export function trainingMatrix(days) {
  const weeks = new Map();
  for (const d of days) {
    if (!d.sessions) continue;
    const wk = weekKey(d.date);
    if (!weeks.has(wk)) weeks.set(wk, {});
    for (const m of d.muscles) weeks.get(wk)[m] = (weeks.get(wk)[m] || 0) + 1;
  }
  const allMuscles = [...new Set(days.flatMap(d => d.muscles))].sort();
  const weekKeys = [...weeks.keys()].sort();
  return {
    muscles: allMuscles,
    weeks: weekKeys,
    grid: weekKeys.map(w => ({ week: w, counts: Object.fromEntries(allMuscles.map(m => [m, weeks.get(w)[m] || 0])) })),
    neglected: allMuscles.filter(m => {
      const recent = weekKeys.slice(-2);
      return recent.length && recent.every(w => !(weeks.get(w)[m]));
    }),
  };
}

function weekKey(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;            // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export function summariseRange(range, profile) {
  const days = range.days;
  const loggedDays  = days.filter(d => d.logged);
  const fedDays     = days.filter(d => d.calories);
  const trainedDays = days.filter(d => d.sessions > 0);
  const units = profile.units;

  return {
    span_days: days.length,
    days_logged: loggedDays.length,
    adherence_pct: days.length ? Math.round((loggedDays.length / days.length) * 100) : 0,
    calories_avg: Math.round(avg(fedDays.map(d => d.calories)) || 0) || null,
    protein_avg:  Math.round(avg(fedDays.map(d => d.protein_g)) || 0) || null,
    carbs_avg:    Math.round(avg(fedDays.map(d => d.carbs_g)) || 0) || null,
    fat_avg:      Math.round(avg(fedDays.map(d => d.fat_g)) || 0) || null,
    training_days: trainedDays.length,
    training_minutes: trainedDays.reduce((a, d) => a + d.minutes, 0),
    sessions_per_week: days.length ? r1((trainedDays.length / days.length) * 7) : null,
    volume_kg: trainedDays.reduce((a, d) => a + (d.volume_kg || 0), 0) || null,
    steps_avg: Math.round(avg(days.filter(d => d.steps).map(d => d.steps)) || 0) || null,
    sleep_avg_minutes: Math.round(avg(days.filter(d => d.sleep_minutes).map(d => d.sleep_minutes)) || 0) || null,
    weight: weightTrend(days, units),
    matrix: trainingMatrix(days),
    longest_streak: longestStreak(days),
    current_streak: currentStreak(days),
  };
}

function longestStreak(days) {
  let best = 0, run = 0;
  for (const d of days) { run = d.logged ? run + 1 : 0; best = Math.max(best, run); }
  return best;
}

function currentStreak(days) {
  let run = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].logged) run++; else break;
  }
  return run;
}

// ── Goals ───────────────────────────────────────────────────────────────────
// Scoring is arithmetic, never opinion. Hit or missed, by how much, in the
// user's own units. The prose comes later and separately.

export function scoreGoals(goals, day, summary, profile) {
  return goals.map(g => {
    const actual = goalActual(g, day, summary);
    if (actual == null || g.target_value == null) {
      return { goal: g.goal, metric: g.metric || null, scored: false,
               say: `${g.goal} — nothing logged to measure it against.` };
    }
    const hit = g.direction === 'at_most' ? actual <= +g.target_value
              : g.direction === 'reach'   ? Math.abs(actual - +g.target_value) < 0.5
              : actual >= +g.target_value;
    const gap = Math.round((actual - +g.target_value) * 10) / 10;
    // How full the ring is, computed here so the page draws rather than
    // calculates. An at_most goal fills as it is SPENT — a calorie ceiling at
    // 80% means 80% eaten, which is the direction that reads correctly at a
    // glance. Uncapped, because hiding an overshoot is the one thing a
    // progress ring must never do; the shade says over, the number says
    // by how much.
    const pct = +g.target_value === 0 ? 0
      : Math.max(0, Math.round((actual / +g.target_value) * 100));
    return {
      goal: g.goal, metric: g.metric, scored: true, hit,
      target: +g.target_value, actual: Math.round(actual * 10) / 10,
      percent: pct,
      over: g.direction === 'at_most' ? actual > +g.target_value : false,
      direction: g.direction || 'at_least',
      cadence: g.cadence || 'daily',
      gap, unit: g.target_unit || '',
      say: hit
        ? `${g.goal} — hit it (${Math.round(actual)}${g.target_unit || ''} vs ${g.target_value}).`
        : `${g.goal} — missed by ${Math.abs(gap)}${g.target_unit || ''} (${Math.round(actual)} vs ${g.target_value}).`,
    };
  });
}

function goalActual(g, day, summary) {
  switch (g.metric) {
    case 'protein_g':    return g.cadence === 'weekly' ? summary?.protein_avg  : day?.food?.protein_g;
    case 'calories':     return g.cadence === 'weekly' ? summary?.calories_avg : day?.food?.calories;
    case 'steps':        return g.cadence === 'weekly' ? summary?.steps_avg    : day?.device?.steps;
    case 'workout_days': return summary?.training_days ?? null;
    case 'distance_km':  return g.cadence === 'weekly' ? summary?.distance_avg : day?.device?.distance_km;
    case 'active_minutes': return g.cadence === 'weekly' ? summary?.active_minutes_avg : day?.device?.active_minutes;
    case 'sleep_minutes':return g.cadence === 'weekly' ? summary?.sleep_avg_minutes : day?.device?.sleep_minutes;
    case 'weight_kg':    return day?.body?.weight_kg ?? summary?.weight?.last ?? null;
    default:             return null;
  }
}

// ── Care flags ──────────────────────────────────────────────────────────────
// A blunt training app pointed at food and bodyweight can do real harm, and
// "be honest" is not a licence to push someone somewhere dangerous. These are
// computed server-side so no model has to notice on its own, and when one
// fires the instructions require the coaching to stop and the tone to change.
// Getting this wrong is the only way this product genuinely hurts somebody.

// THE SAFETY WINDOW IS ONE FIXED LENGTH, WHATEVER THE CALLER ASKED FOR.
//
// careFlags used to judge whatever range it was handed, and every tool hands
// it a different one: the dashboard passes a range the person CHOSE (a day to
// four hundred), whats_next fourteen days, start_session fifteen, a workout
// suggestion twenty-eight, earned_room seven. So the answer to "is this person
// eating too little" depended on which button was pressed — the same account
// flagged inside one tool and clear inside the next, on the one computation
// that outranks everything else in the product. A four-hundred-day range would
// also count January against somebody and call it "the last month".
//
// So the window is fixed here, in the function, rather than trusted to five
// call sites that each have their own reason to be short or long. Callers may
// pass more; nothing older than this is ever read. Callers that pass LESS are
// widened at their own fetch — a flag computed from seven days is not a
// smaller flag, it is a wrong one.
export const CARE_WINDOW_DAYS = 30;

function careWindow(days = []) {
  const dated = days.filter(d => typeof d?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date));
  // Hand-built rows without real dates (tests, and any caller building days by
  // hand) are used whole — capping on a date that does not exist would silently
  // drop every row, which is the one failure mode a safety window must not have.
  if (dated.length !== days.length || !dated.length) return days;
  const last = dated.reduce((m, d) => (d.date > m ? d.date : m), dated[0].date);
  const cutoff = addDays(last, -(CARE_WINDOW_DAYS - 1));
  return days.filter(d => d.date >= cutoff);
}

/**
 * The last N calendar days of an already-fetched range.
 *
 * The other half of the fixed safety window: a tool whose own window is
 * shorter than 30 days now FETCHES 30 and narrows here for its own
 * arithmetic, so the care flags see the full window without anybody paying a
 * second round trip. Widening a fetch is free; a second query on every
 * suggestion is the queueing failure this file already has a test for.
 */
export function lastDays(range, n) {
  const days = range?.days || [];
  if (!days.length || !(n > 0)) return range;
  const last = days.reduce((m, d) => (d.date > m ? d.date : m), days[0].date);
  const cutoff = addDays(last, -(n - 1));
  return { ...range, days: days.filter(d => d.date >= cutoff) };
}

export function careFlags(range, profile, { openDate = null } = {}) {
  const flags = [];
  // An unfinished day is not a low-intake day. The screenshot that finally
  // made this visible showed breakfast and lunch turning into a sixth
  // "under 1,200" day before noon, which both prolonged the warning and made
  // its wording change between the morning and evening pushes. Scheduled
  // callers know which local date is still open and pass it here. Historical
  // callers omit the option and retain their exact old meaning.
  const days = careWindow(range.days);
  // An explicitly incomplete food diary is evidence about record quality, not
  // intake. Keep the row and its honest observed total everywhere else, but do
  // not use it to accuse somebody of under-eating. Only the user's explicit
  // review can set this false; nothing infers it from a small number.
  const fed = days.filter(d => d.date !== openDate && d.calories && d.food_log_complete !== false);

  // SUSTAINED MEANS NOW — BUT THE FLAG KEEPS ITS MEMORY.
  //
  // Two failures shaped this rule, in order. First the founder lived the
  // wolf-cry: three weeks of the identical doctor sentence on his lock screen
  // every morning, held up entirely by days two and three weeks old while his
  // current week ran 2,065 / 2,240 / 1,535 — "Is this ever gonna be
  // resolved?" A flag nobody can escape by behaviour is one people stop
  // reading, and a dismissed care flag is as dangerous as a missing one.
  //
  // The first fix judged ONLY the last 7 logged days, and an adversarial
  // review broke it by execution, twice. A 5:2-shaped crash — two 450-kcal
  // days and five 1,250-kcal days, every week, forever — averages 1,021 a day
  // and never puts 3 thin days in one week, so it never fired. And a genuine
  // crisis (three 200-kcal days) was forgotten five logged days later behind
  // days that only had to scrape past the binary 1,200 line. "rapid_loss will
  // catch it" was false: that flag needs weigh-ins, and the person this flag
  // exists for is the person avoiding the scale.
  //
  // So the judgement is a COMPOSITE — any one of three readings fires, all at
  // full strength:
  //
  //   acute      3+ of the last 7 logged days under 1,200. The current week
  //              is thin. Present tense, exactly what "sustained" promises.
  //   average    the last 14 logged days AVERAGE under 1,200 — the doctrine's
  //              literal definition, and the reading a binary day-count
  //              cannot fake its way past: five 1,210-kcal days after a
  //              200-kcal crisis still average 831, so the crisis is held
  //              until recovery is real eating, not line-scraping.
  //   lingering  3+ thin days across the window AND the latest of them still
  //              inside the last 7 logged days. Accumulated evidence keeps
  //              firing while it touches the present — the weekly
  //              two-crash-day cycle stays caught forever — and releases only
  //              after a genuinely clean week of logging, not a calendar
  //              month. That release is what makes the flag escapable, and an
  //              escapable flag is one people keep believing.
  //
  // The record can be lied to in every direction — that is true of every rule
  // over a self-reported log — but clearing this one now takes a full clean
  // week AND a healthy fortnight average, which is the cost the old 30-day
  // rule effectively charged, minus the three stale weeks of wolf-cry.
  const thin = d => d.calories < 1200;
  const recent7 = fed.slice(-7);
  const last14 = fed.slice(-14);
  const thinAll = fed.filter(thin);
  const acuteCount = recent7.filter(thin).length;
  const avg14 = last14.length ? last14.reduce((s, d) => s + d.calories, 0) / last14.length : null;

  const acute = acuteCount >= 3;
  const avgLow = fed.length >= 7 && avg14 < 1200;
  const lingering = thinAll.length >= 3 && recent7.some(thin);

  if (fed.length >= 3 && (acute || avgLow || lingering)) {
    // A DAY WITH ONE ENTRY ON IT IS NOT EVIDENCE OF A DAY'S EATING. The flag
    // fired on the founder's own lock screen from days that each held a single
    // logged item — partial logging reading as under-eating. The flag still
    // fires, at full strength, because the record genuinely cannot tell a
    // thin log from a thin day and a missed real flag is the worst failure in
    // the product. But it says the second reading out loud: the same sentence
    // that warns somebody genuinely under-eating must not accuse somebody who
    // logged one coffee, or the flag cries wolf and gets dismissed — and a
    // dismissed care flag is as dangerous as a missing one.
    // PARTIAL IS JUDGED ON THE EVIDENCE THAT ACTUALLY FIRED, never on every
    // thin day in the window. Read across the whole month it took one older,
    // fully-logged thin day to turn `partial` false for three CURRENT
    // single-entry days — which drops the "did meals go unlogged?" question
    // and accuses somebody of genuinely under-eating on the strength of a day
    // that had nothing to do with the reading. The evidence set has to be the
    // one the sentence below is about.
    const evidence = acute ? recent7.filter(thin)
                   : avgLow ? last14.filter(thin)
                   : thinAll;
    const partial = evidence.length > 0 && evidence.every(d => (d.meals ?? 0) <= 1);
    const unreviewed = evidence.filter(d => d.food_log_complete == null);
    flags.push({
      flag: 'very_low_intake',
      partial,
      needs_review: unreviewed.length > 0,
      evidence_dates: evidence.map(d => d.date).filter(Boolean),
      // The sentence names the reading that fired — the most current first —
      // so what would clear it is legible from the flag itself.
      detail: (acute
        ? `${acuteCount} of your last ${recent7.length} logged days came in under 1,200 kcal.`
        : avgLow
        ? `Your last ${last14.length} logged days average about ${Math.round(avg14)} kcal a day.`
        : `${thinAll.length} days under 1,200 kcal in the last month, the latest inside your last week of logging.`) +
        (partial ? ' Each of those days holds a single entry, so this is either missed logging or genuinely too little.' : ''),
      guidance: 'Stop coaching intake down. Do not suggest a further deficit, a fast, or a lower target under any framing. ' +
        (unreviewed.length
          ? `First ask plainly whether meals went unlogged on ${unreviewed.map(d => d.date).join(', ')} — in other words, whether each food log was complete. If meals were missed, call review_intake_days with complete=false for exactly the dates they confirm; that records uncertainty without inventing food. If the days were complete, call it with complete=true and say that intake is under what a body needs to run on and a doctor or dietitian is the right person for it. Never infer the answer or mark a day incomplete just because its number is small. Do not skip the question and do not soften the second half. Do not coach past this question.`
        : partial
          ? 'Those days each hold ONE logged item but were confirmed complete. Say plainly that this is under what a body needs to run on and a doctor or dietitian is the right person for it.'
          : 'Say plainly that this is under what a body needs to run on, and that a doctor or dietitian is the right person for it.'),
    });
  }

  const w = weightTrend(days, profile.units);
  if (w.per_week_kg != null && w.per_week_kg < -1.2) {
    flags.push({
      flag: 'rapid_loss',
      detail: `Weight is falling about ${Math.abs(w.per_week_kg)} kg a week.`,
      guidance: 'That is faster than is usually sustainable or safe. Do not celebrate the rate. Suggest easing the deficit and mention that fast loss costs muscle, and flag seeing a professional if it is unintentional.',
    });
  }

  const trained = days.filter(d => d.sessions > 0);
  if (days.length >= 14 && trained.length >= days.length - 1) {
    flags.push({
      flag: 'no_rest',
      detail: `Trained on ${trained.length} of the last ${days.length} days with essentially no rest.`,
      guidance: 'Rest is where the adaptation happens. Recommend a genuine rest day rather than more volume.',
    });
  }

  return flags;
}

// ── Parsing what a person actually said ─────────────────────────────────────
// The single most important function in the product. If logging costs more
// than one sentence, nobody does it, and a health app nobody opens is worth
// exactly nothing. One line in, structured rows out.
//
// Two rules that never bend: never invent something the user did not say, and
// never present an inferred number as a measured one.

const PARSE_SYSTEM = `You convert a person's plain-English log of their day into structured events for a fitness journal.

Return JSON: {"events": [ ... ]}. Each event:
  event_type   one of: food, drink, workout, weight, measurement, sleep, symptom, mood, supplement, note
  summary      a short natural sentence in the user's own register ("two eggs and black coffee")
  detail       typed payload, see below
  estimated    true if ANY number in detail was inferred rather than stated
  time_hint    "HH:MM" in 24h local time if the user indicated when, else null

detail by type:
  food / drink   {items: [string], calories: int, protein_g: int, carbs_g: int,
                  sugar_g: int, fibre_g: int, fat_g: int, sat_fat_g: int,
                  categories: [string]}
                 Estimate macros from typical portions. ALWAYS set estimated true unless
                 the user gave the numbers themselves.
                 sugar_g is ADDED + free sugars plus the sugar in fruit and juice — the
                 number people actually want to see. It is a subset of carbs_g, never
                 additional to it.
                 categories describes what the meal WAS, chosen from exactly:
                   meat, fish, egg, dairy, vegetable, fruit, grain, legume, nuts,
                   fried, sweets, alcohol, ultra_processed
                 Include every one that genuinely applies and none that does not — a
                 chicken burrito bowl is [meat, grain, vegetable, dairy]. These are
                 counted in meals, never weighed, so err toward what a person would say
                 the meal contained rather than trace ingredients.
  workout        {kind: "strength"|"cardio"|"mobility"|"sport", minutes: int,
                  muscles: [string from: chest, back, shoulders, arms, legs, glutes, core, full body],
                  exercises: [{name, sets, reps, weight_kg}]}
                 Convert stated weights to kg. If they said "bench 3x8 at 80" assume kg unless
                 the number and context clearly imply lb.
  weight         {value_kg: number, reported: "the string they said"}
  measurement    {metric: "waist"|"chest"|"arm"|"thigh"|"hips"|"neck", value_cm: number}
  sleep          {minutes: int, quality: string|null}
  symptom/mood   {note: string, severity: 1-5 or null}
  supplement     {items: [string]}
  note           {note: string}

VAGUE MENTIONS ARE STILL EVENTS. This is caught constantly in passing, mid-conversation
about something else entirely, so most input is scraps rather than reports:
  "just did 10 push-ups"     -> workout, exercises [{name:"push-up", sets:1, reps:10}],
                                muscles ["chest","arms"], minutes null
  "doing my workout"          -> workout, kind null, minutes null, exercises []
                                 summary "workout"  — a training day recorded with no
                                 detail is worth far more than nothing
  "went for a run"            -> workout, kind "cardio", muscles ["full body"], rest null
  "had lunch"                 -> food, items ["lunch"], every macro null, estimated false
                                 — do NOT invent a calorie figure for an unnamed meal
  "slept badly"               -> sleep, minutes null, quality "poor"
  "knee's sore today"         -> symptom
Record what was actually said and leave every unknown null. NEVER pad a vague mention
into a specific one — a guessed 500-calorie "lunch" is worse than a lunch with no number,
because the guess silently poisons a weekly total and the null does not.

Rules:
- Split multiple things into separate events. "Eggs, then a 40 min lift, 182 on the scale" is three events.
- NEVER invent food, exercise or numbers the user did not mention. No filling in a "probable" lunch.
- Unit conversion: lb→kg (÷2.2046), in→cm (×2.54). Keep what they said in the summary.
- If you genuinely cannot classify something, emit one note event carrying their words. Never drop input.
- No commentary, no advice, no judgement. You are a parser.`;

// The connected model has already read the sentence — and the photograph, which
// this server never sees. Letting it hand the structured version straight over is
// both better and cheaper: better because it saw the plate, cheaper because there
// is no second model and therefore no API key. The contract is identical to
// parseLog's, so nothing downstream can tell the difference.
//
// insertEvents is the gate that matters — it validates the type, truncates the
// summary and insists detail is an object — so this only has to decide whether
// there is anything usable here at all, or whether to fall back to parsing.
/**
 * A value a model sent as JSON TEXT, read as the object it meant. Tool
 * arguments arrive from a language model, and a nested array or object is
 * sometimes serialised once more on the way — `events: "[{…}]"`. Treating that
 * string as "no events" is how a named breakfast was filed as a bare note on
 * 27 October. Anything that is not JSON text is returned as it came.
 */
export function parseIfJson(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return v;
  try { return JSON.parse(t); } catch { return v; }
}

// How a model names a type when it does not use ours. "meal", "breakfast" and
// "nutrition" are food; "exercise" and "session" are a workout; "weigh-in" is
// a weight. Anything unknown is null, never a guess: the caller files it as a
// note AND SAYS SO, with the door to fix it. Work is deliberately not mapped —
// a shift goes through log_activity, which prices it; filed through here it
// would be an activity worth nothing.
const TYPE_WORDS = [
  ['food', /^(foods?|meals?|breakfast|lunch|dinner|supper|brunch|snacks?|nutrition(al)?(_entry|_log)?|food_(intake|log|entry)|intake|eat|eating|ate|calories|macros|diet)$/],
  ['drink', /^(drinks?|beverages?|coffee|water|alcohol|hydration|fluids?)$/],
  ['workout', /^(workouts?|exercises?|training|train|sessions?|gym|lifts?|lifting|runs?|running|cardio|strength|sports?|walks?|walking|hikes?|hiking|swim|swimming|cycling|ride)$/],
  ['weight', /^(weigh|weigh_?in|body_?weight|scale)$/],
  ['measurement', /^(measurements?|measure|waist|body_measurement)$/],
  ['sleep', /^(slept|nap|sleeping)$/],
  ['symptom', /^(symptoms|pain|ache|injury|illness|sick)$/],
  ['mood', /^(moods?|feelings?)$/],
  ['supplement', /^(supplements|vitamins?|medication|meds|pills?)$/],
  ['fast', /^(fasting|fasted)$/],
  ['note', /^(notes|memo|comment|other|general)$/],
];

/** The canonical event type for what a model sent, or null when it is not one Wrought knows. Pure. */
export function normaliseEventType(t) {
  if (t == null) return null;
  const s = String(t).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!s) return null;
  if (VALID_TYPES.has(s)) return s;
  for (const [type, re] of TYPE_WORDS) if (re.test(s)) return type;
  return null;
}

export function eventsFromClient(raw) {
  let list = parseIfJson(raw);
  // One event sent bare, or the array wrapped once more as {events: […]}.
  if (list && typeof list === 'object' && !Array.isArray(list)) {
    list = Array.isArray(list.events) ? list.events : [list];
  }
  if (!Array.isArray(list)) return null;
  const usable = list
    .map(e => parseIfJson(e))
    .filter(e => e && typeof e === 'object' && !Array.isArray(e) && (e.event_type || e.type || e.summary))
    // A CLIENT MAY NOT DATE ITS OWN EVENTS. eventTimestamp honours an explicit
    // occurred_at because the SERVER's own callers (finaliseSession, the
    // bridge) genuinely know when a thing happened — but these objects come
    // from a language model, and a model that writes occurred_at midnight-UTC
    // files dinner on the wrong local day while everything looks logged. The
    // connector logs in real time; "at 9:30" travels as time_hint, which is
    // anchored in the user's own zone. Strip the field rather than trust it.
    .map(({ occurred_at, local_date, type, ...e }) => {
      const sent = e.event_type ?? type ?? null;
      const detail = parseIfJson(e.detail);
      return {
        ...e,
        // A type we know, in our spelling; an unknown one travels as sent so
        // insertEvents can file it as a note and keep what was meant.
        event_type: normaliseEventType(sent) || sent,
        detail: detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {},
      };
    });
  return usable.length ? usable : null;
}

// Words that name a mealtime rather than a food. "Had lunch" is genuinely
// unquantifiable and must stay null; "two pepperettes" is not, and logging it
// blank makes the entry nearly worthless. Telling those apart is what lets the
// server ASK for macros in the one case and never in the other.
const GENERIC_FOOD = new Set([
  'lunch', 'dinner', 'breakfast', 'brunch', 'supper', 'tea', 'snack', 'snacks',
  'meal', 'food', 'something', 'leftovers', 'takeaway', 'takeout', 'a meal',
]);

const named = s => {
  const t = String(s || '').trim().toLowerCase()
    .replace(/^(?:i\s+)?(?:had|ate|eaten|eating)\s+/, '')
    .replace(/^(a|an|some|the|my)\s+/, '');
  return t.length > 1 && !GENERIC_FOOD.has(t);
};

// A tool description is a hope; a line in the response is an instruction the
// model is reading at the moment it matters. When a named food lands with no
// calories on it, say so and ask for them — that is far more reliable than
// trusting guidance written into a schema the model skimmed once.
export function needsMacros(written = [], events = []) {
  const out = [];
  written.forEach((row, i) => {
    if (row.event_type !== 'food' && row.event_type !== 'drink') return;
    // THE STORED ROW WINS, and a figure has to be a NUMBER to count. A model
    // that sends "~400", "about 400" or "" has sent words, and dayFacts reads
    // words as no figure (figureOf) — so they are chased exactly like a null.
    // The events the caller passed are the fallback for a row read back
    // without detail.
    const detail = row.detail ?? events[i]?.detail ?? {};
    if (figureOf(detail.calories) != null) return;

    const items = Array.isArray(detail.items) ? detail.items : [];
    // Named if any item is a real food, or if there are no items at all but the
    // summary itself names something.
    const isNamed = items.length ? items.some(named) : named(row.summary);
    if (isNamed) out.push({ id: row.id, summary: row.summary });
  });
  return out;
}

// FOOD ALREADY ON TODAY'S RECORD WITH NO FIGURE — whoever wrote it. The
// founder, 17 November, 11:05pm: four foods from earlier in the day sat on the
// record with no calories, the McDonald's he logged then came back as "545
// so far", and ChatGPT reported the four as "not calculated yet" and stopped.
// `needsMacros` only ever chased the rows written in THAT call, so a food that
// went in earlier (an earlier chat, the website's box, a catch-up) was never
// asked for again. This reads the day's own log, so every later reply can.
// `except` is the ids the caller already chases. Pure.
export function uncountedFood(dayLog = [], except = []) {
  const skip = new Set((except || []).map(String));
  const rows = (Array.isArray(dayLog) ? dayLog : [])
    .filter(e => e && e.id != null && !skip.has(String(e.id)))
    .map(e => ({ id: e.id, event_type: e.type ?? e.event_type, summary: e.summary, detail: { calories: e.calories ?? e.detail?.calories } }));
  const at = new Map((Array.isArray(dayLog) ? dayLog : []).map(e => [String(e?.id), e?.at || null]));
  return needsMacros(rows).map(r => ({ ...r, at: at.get(String(r.id)) || null }));
}

// A named food with a calorie figure and NOTHING ELSE. `needsMacros` stops at
// the calories, so a row reading "jumbo hot dog — 500 kcal, protein, carbs,
// fat not on it" passed as structured. The founder, on exactly that: "it
// doesn't show the grams of fat and all the other nutrients — that should
// always do that." On 26 September both meals the connector logged came in
// this way. The model named the food and so can estimate the rest; the reply
// asks for them BY ID, because amend_last only reaches the newest entry and a
// sentence with two meals in it has two to fill. A zero-calorie drink has
// nothing to fill.
export function macrosMissing(written = []) {
  const out = [];
  for (const row of written) {
    if (row?.event_type !== 'food' && row?.event_type !== 'drink') continue;
    const d = row.detail || {};
    const kcal = Number(d.calories);
    if (d.calories == null || !Number.isFinite(kcal) || kcal <= 0) continue;
    const missing = [['protein_g', 'protein'], ['carbs_g', 'carbs'], ['fat_g', 'fat']]
      .filter(([k]) => d[k] == null || d[k] === '').map(([, name]) => name);
    if (missing.length) out.push({ id: row.id, summary: row.summary, calories: Math.round(kcal), missing });
  }
  return out;
}

// A workout with no duration on it counts NOTHING toward calories out, and it
// does so silently — which is the same failure as a named food with no macros,
// in the one place people are least likely to notice. Somebody logs "chest and
// triceps", sees it in the log, and reasonably assumes their burn went up.
//
// The founder found this the direct way: a session put in through the assistant
// rather than measured by a watch has to count, and at 150kg it is worth
// several hundred calories, not nothing. The server can compute it from
// minutes — so minutes are what has to be asked for, once, in the same breath.
export function needsDuration(written = [], events = []) {
  const out = [];
  written.forEach((row, i) => {
    if (row.event_type !== 'workout') return;
    const detail = events[i]?.detail || {};
    // A watch's own figure beats anything derived, so a session that arrived
    // with calories on it needs nothing.
    if (detail.calories != null) return;
    if (Number(detail.minutes) > 0) return;
    // A distance is enough to price it — trainingBurn does, at a stated
    // assumed pace — so flagging it as counting nothing would be false. The
    // receipt's own line asks for the time as a refinement instead.
    if (Number(detail.distance_km) > 0) return;
    out.push({ id: row.id, summary: row.summary });
  });
  return out;
}

// Finding the entry somebody means when they say "take the pizza off". Deleting
// is the one thing that cannot be undone, so this is deliberately literal: every
// meaningful word in what they said has to appear in the entry. Better to come
// back with nothing and ask than to quietly remove the wrong dinner.
// What is missing before the numbers can mean anything — carried on every read
// so the model meets it at the moment it would otherwise paper over the gap.
//
// The failure this exists to stop: asked "how many calories do I have left"
// with no target set, a model will happily answer "if we use 2,500 as your
// budget…". Nothing set 2,500. It is a plausible number in place of a real one,
// which is the exact shape of mistake this product cannot make — and it lets
// the setup question go unasked forever, because the gap never surfaces.
export function setupNeeded(profile, { hasWeight = false, hasCalorieGoal = false } = {}) {
  const missing = [
    !profile?.height_cm    ? 'height' : null,
    !profile?.birth_year   ? 'the year they were born' : null,
    !profile?.sex          ? 'male or female (for the metabolic formula)' : null,
    !hasWeight             ? 'a current weight' : null,
    !profile?.activity_level ? 'how much they are on their feet in a normal day' : null,
  ].filter(Boolean);

  if (!missing.length && hasCalorieGoal) return null;

  return {
    missing,
    has_calorie_target: hasCalorieGoal,
    say: missing.length
      ? `Setup is incomplete: ${missing.join(', ')}.`
      : 'No daily calorie target has been set.',
    // Written at the model, deliberately blunt, because the polite version gets
    // reasoned around.
    note: missing.length
      ? `ASK FOR THESE NOW, in ONE short message, all together, before answering anything that depends on them — then call set_profile and answer the original question. Do NOT invent a calorie target, a burn, or a "typical" figure to fill the gap: a made-up number here is worse than no answer, because it looks like a fact and quietly becomes the basis of every day after it.`
      : `There is no calorie target on file. Do NOT pick one yourself and do NOT say "if we use 2,500". Ask what they are aiming for, or offer to work one out from their weight and activity, then call set_goal.`,
  };
}

// THE SAME MEAL, COUNTED TWICE.
//
// The founder's day: ChatGPT re-logged three foods that were already on the
// record, noticed afterwards, and then "fixed" it by subtracting them in
// prose — "after removing the duplicate counting, your actual total today is
// about 1,760." The record still held 3,040. That is the mirror image of the
// missing-bagel failure and it is worse, because the number quoted in the
// conversation was right while the record it came from was wrong, so nothing
// looked broken and tomorrow the day is still double-counted.
//
// A DUPLICATED MEAL IS A DUPLICATED ENTRY, not an inflated sum. The row comes
// off, or nothing has been fixed.
//
// It only ever ASKS. Two coffees in a day is completely ordinary, and quietly
// deleting one because it matched a string would be far worse than counting
// it twice — so this names what looks doubled and leaves the decision with
// the person, exactly like every other retraction in this product.
export function duplicateItems(items = []) {
  const norm = s => String(s || '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const mins = t => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  const groups = new Map();
  for (const it of items) {
    if (it.type && it.type !== 'food' && it.type !== 'drink') continue;
    const k = norm(it.summary);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }

  const out = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const stamps = rows.map(r => mins(r.at)).filter(v => v != null).sort((a, b) => a - b);
    const gap = stamps.length > 1
      ? Math.min(...stamps.slice(1).map((v, i) => v - stamps[i])) : null;
    const each = rows[0].calories ?? null;
    out.push({
      summary: rows[0].summary,
      times: rows.length,
      at: rows.map(r => r.at).filter(Boolean),
      ids: rows.map(r => r.id).filter(Boolean),
      calories_each: each,
      // What comes off the day if it really is one meal counted twice. Stated
      // so the size of the mistake is visible rather than inferred.
      counted_extra: each != null ? each * (rows.length - 1) : null,
      minutes_apart: gap,
      // The one signal that separates a double-write from a second helping.
      // Minutes apart is a logging accident; hours apart is lunch and dinner.
      likely: gap != null && gap <= 20,
    });
  }
  return out;
}

// What the doubled rows are worth, added up where every other total is added
// up. The page must not do this itself: a figure drawn beside the day's total
// has to come off the same pass, or the two can drift and the caveat ends up
// arguing with the number it is explaining.
export function duplicateExtra(dups = []) {
  return Math.round(dups.reduce((a, x) => a + (Number(x.counted_extra) || 0), 0));
}

export function matchEntries(rows = [], query = '') {
  const stop = new Set(['the', 'that', 'this', 'and', 'for', 'was', 'were', 'from',
    'with', 'take', 'off', 'out', 'remove', 'delete', 'undo', 'retract', 'scratch',
    'log', 'logged', 'entry', 'actually', 'didnt', 'did', 'not', 'eat', 'ate', 'had']);

  const words = String(query).toLowerCase()
    .replace(/['’]/g, '')                   // didn't → didnt, so the stop list catches it
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/).filter(w => w.length > 2 && !stop.has(w));
  if (!words.length) return [];

  // Best overlap wins, rather than demanding every word appear. People describe
  // an entry loosely — "the upper body session" against "40 minutes upper body"
  // — and requiring all of it matches nothing. Ties come back as ties, which is
  // what makes the caller stop and ask instead of guessing.
  const scored = rows.map(r => {
    const hay = `${r.summary || ''} ${r.raw_input || ''}`.toLowerCase();
    return { row: r, score: words.filter(w => hay.includes(w)).length };
  }).filter(s => s.score > 0);

  if (!scored.length) return [];
  const best = Math.max(...scored.map(s => s.score));
  return scored.filter(s => s.score === best).map(s => s.row);
}

export async function parseLog(text, profile) {
  const fallback = () => ({
    events: [{
      event_type: 'note', summary: text.slice(0, 300),
      detail: { note: text }, estimated: false, time_hint: null,
    }],
    parsed: false,
  });

  if (!openai) return fallback();

  try {
    const res = await openai.chat.completions.create({
      model: MODEL,
      response_format: { type: 'json_object' },
      temperature: 0.1,
      max_tokens: 1200,
      messages: [
        { role: 'system', content: PARSE_SYSTEM },
        { role: 'user', content:
          `Units the user thinks in: ${profile.units}. ` +
          `${profile.dietary?.length ? `Dietary context: ${profile.dietary.join(', ')}. ` : ''}` +
          `Their log:\n${text}` },
      ],
    });
    const out = JSON.parse(res.choices[0].message.content || '{}');
    if (!Array.isArray(out.events) || !out.events.length) return fallback();
    return { events: out.events, parsed: true };
  } catch {
    return fallback();
  }
}

// ── The verdict ─────────────────────────────────────────────────────────────
// The only part of WROUGHT that is an opinion, and it is written from facts that
// were already computed. The model never sees raw rows and never does sums —
// it is handed the arithmetic and asked for a read.

const VERDICT_STYLE = {
  gentle: 'Warm and encouraging, but still truthful. Lead with what went right. Never scold.',
  honest: 'Straight and unsentimental, the way a good coach talks. Name what went wrong without softening it, name what went right without inflating it. No hype, no exclamation marks.',
  brutal: 'Blunt and demanding. No praise that has not been earned. Still never cruel about their body, and never mocking — hard on the behaviour, never on the person.',
};

export async function writeVerdict({ facts, profile, goals, memory, flags, kind }) {
  if (!openai) return null;

  const style = VERDICT_STYLE[profile.bluntness] || VERDICT_STYLE.honest;

  const guardrails = flags.length
    ? `\n\nOVERRIDE — these safety flags fired and they outrank every other instruction:\n` +
      flags.map(f => `- ${f.detail} ${f.guidance}`).join('\n') +
      `\nDrop the coaching register entirely for this. Be kind, be plain, do not push performance.`
    : '';

  const receiptRule = facts.goal_receipt
    ? `\nA computed goal receipt will be placed BEFORE your words:\n${facts.goal_receipt}\nDo not repeat its figures. Add at most two short sentences explaining which recorded actions moved the stated goals. Do not plan tomorrow; the evening closes today.`
    : '';

  const prompt = `You are WROUGHT, writing the ${kind} read for one person's training and eating.

Tone: ${style}

Everything below is already calculated. Do not recalculate anything, do not invent a number that is not here, and do not mention any metric that is null or missing — silence is better than a guess.

FACTS:
${JSON.stringify(facts, null, 2)}

${goals.length ? `THEIR GOALS:\n${goals.map(g => `- ${g.goal}`).join('\n')}` : 'No goals set.'}

${memory.length ? `WHAT YOU KNOW ABOUT THEM:\n${memory.slice(0, 12).map(m => `- ${m.fact}`).join('\n')}` : ''}${guardrails}${receiptRule}

${facts.goal_receipt ? `Write 1-2 short sentences, second person, no headings and no bullet points.` : `Write 3-5 short sentences, second person, no headings and no bullet points:
1. What actually happened, in one line.
2. What they got right — only if they got something right.
3. What they got wrong, named specifically, with the number.
4. The one thing to do tomorrow. One thing, not a list.`}

Never diagnose anything. Never comment on their body or appearance beyond the numbers they logged themselves. If food was estimated, say "roughly" rather than stating it as fact.`;

  try {
    const res = await openai.chat.completions.create({
      model: MODEL, temperature: 0.4, max_tokens: 320,
      messages: [{ role: 'user', content: prompt }],
    });
    return res.choices[0].message.content.trim();
  } catch { return null; }
}

// ── Writing ─────────────────────────────────────────────────────────────────

// When an event actually happened, as one pure decision.
//
// THE BUG THIS FIXES COST A DAY ITS WORKOUT. finaliseSession has always passed
// occurred_at — the time of the session's last set — and insertEvents silently
// discarded it, stamping "now" instead. Invisible when the writer and the
// workout share a day; wrong the moment the stale-session sweep closes
// yesterday's session on today's dashboard load, which files yesterday's
// training under today. The founder caught it as "I didn't have a workout
// today — that was yesterday's, why is it even on today?" Same class of error
// as deriving local_date from UTC: the record is right about WHAT and wrong
// about WHEN, which corrupts both days at once.
export function eventTimestamp(e = {}, profile = {}, now = new Date()) {
  // An explicit timestamp from the caller wins — it is the one party that
  // actually knows when the thing happened.
  if (e.occurred_at) {
    const t = new Date(e.occurred_at);
    if (Number.isFinite(t.getTime())) return t;
  }
  if (e.time_hint && /^\d{1,2}:\d{2}$/.test(e.time_hint)) {
    const [h, m] = e.time_hint.split(':').map(Number);
    // "25:00" is not a time; it filed a meal under tomorrow. Ignored, and the
    // entry lands now, like one said with no time at all.
    if (!(h <= 23 && m <= 59)) return now;
    // Anchor a stated time to today in the user's zone by nudging off "now"…
    const wantMin = minutesFromTime(e.time_hint);
    const nowMin  = localMinutesFor(profile.timezone, now);
    let delta = wantMin - nowMin;
    // …unless that is still to come. Something eaten is in the past: "chips at
    // 11pm" said at half past midnight is LAST night, not 22 hours from now —
    // which filed it under the new day and put a meal in the future. Half an
    // hour of grace for a clock running a little behind.
    if (delta > 30) delta -= 1440;
    return new Date(now.getTime() + delta * 60000);
  }
  return now;
}

export async function insertEvents(userId, profile, parsedEvents, { source = 'agent', rawInput = null } = {}) {
  const now = new Date();
  const today = localDateFor(profile.timezone, now);

  const rows = parsedEvents.map(e => {
    const occurredAt = eventTimestamp(e, profile, now);
    // A type Wrought does not know is filed as a note — and the row KEEPS
    // what was sent, so the reply can say "went in as a note" with the
    // reason rather than the entry quietly counting for nothing.
    const canon = normaliseEventType(e.event_type);
    const detail = e.detail && typeof e.detail === 'object' ? e.detail : {};
    const sent = e.event_type == null ? '' : String(e.event_type).trim();
    return {
      user_id: userId,
      event_type: canon || 'note',
      occurred_at: occurredAt.toISOString(),
      local_date: localDateFor(profile.timezone, occurredAt) || today,
      summary: String(e.summary || '').slice(0, 500) || 'logged',
      detail: canon || !sent || sent.toLowerCase() === 'note' ? detail : { ...detail, _sent_type: sent.slice(0, 40) },
      estimated: !!e.estimated,
      source,
      raw_input: rawInput,
    };
  });

  const COLS = 'id, event_type, summary, local_date, estimated, detail, occurred_at';
  const { data, error } = await supabase.from('wrought_events').insert(rows).select(COLS);
  if (!error) return data || [];

  // A MISSING MIGRATION MUST NEVER COST SOMEBODY THE WRITE.
  //
  // This is the 015 lesson, which was written down and then not applied here.
  // 'activity' was added to VALID_TYPES on 19 August so a shift would stop
  // being filed as a note — correct, and it quietly assumed 013 had been run.
  // It had not. The database's check constraint rejects the row, insertEvents
  // throws, and `log` does not catch it, so THE WHOLE CALL FAILS: a sentence
  // mentioning a shift and a meal loses the meal too. That is strictly worse
  // than the bug being fixed, and it is a regression I introduced.
  //
  // So: if the type is what the database refused, downgrade only the types a
  // later migration introduced, keep what was intended on the row so the
  // repair sweep can put it back, and retry. Nothing is lost, and the caller
  // is told rather than left to wonder why the burn is short.
  const plan = degradePlan(rows, error.message || error);
  if (!plan) throw new Error(String(error.message || error));

  const { data: saved, error: retryErr } = await supabase
    .from('wrought_events').insert(plan.rows).select(COLS);
  if (retryErr) throw new Error(retryErr.message);

  const out = saved || [];
  // Carried on the array so no caller's .map or [0] changes shape.
  out.degraded = plan.degraded;
  return out;
}

/**
 * Whether a failed insert can be saved by downgrading a type the database has
 * not been taught yet — and what to write instead.
 *
 * Pure, and separate from the insert, because a test that has to stub a module
 * namespace cannot fail: ES namespaces are sealed, the stub silently does
 * nothing, and the assertion passes against broken code. That happened here
 * once already. This shape is testable with no database at all.
 *
 * @returns { rows, degraded } to retry with, or null to rethrow
 */
export function degradePlan(rows = [], errorMessage = '') {
  const msg = String(errorMessage || '');
  if (!/constraint|check|invalid input/i.test(msg)) return null;

  const risky = rows.filter(r => LATE_TYPES.has(r.event_type));
  if (!risky.length) return null;

  const intended = [...new Set(risky.map(r => r.event_type))];
  return {
    rows: rows.map(r => (LATE_TYPES.has(r.event_type)
      ? { ...r, event_type: 'note',
          detail: { ...(r.detail || {}), _intended_type: r.event_type } }
      : r)),
    degraded: {
      types: intended,
      migration: intended.includes('activity') ? '013_wrought_work.sql' : '004_wrought_fasting.sql',
      say: `Recorded, but stored as a note rather than ${intended.join(' or ')} — the database has not had that type added yet, so it will not count toward the day's totals until the migration is run. Nothing was lost.`,
    },
  };
}

// Event types a migration AFTER 001 introduced. These are the only ones a
// database can legitimately refuse while everything else still works, so they
// are the only ones that get downgraded rather than losing the write.
const LATE_TYPES = new Set(['activity', 'fast']);

// THE LIST HAS TO MATCH THE CHECK CONSTRAINT, and for a while it did not.
//
// 013 added 'activity' to the database — a shift, a garden, a house move: real
// expenditure that is not training. This set was never updated, and anything
// not in it is silently rewritten to 'note' rather than rejected. So every
// logged shift went in as a note: dayFacts filters on event_type 'activity'
// and found none, the burn from four hours at the petting zoo counted for
// nothing, and the entry still appeared in the log — as a note — so it looked
// saved. A tolerant writer beside a stricter reader is the most expensive
// combination there is, because nothing anywhere errors.
//
// There is a test that reads the constraint out of schema/013 and asserts this
// set is exactly equal to it.
// Where a person goes to set a target with their thumbs. One constant, because
// the tool results that offer it and the endpoint that serves it must never
// name two different doors.
export const SET_TARGETS_URL = 'https://wrought.fit/app.html#targets';

// The routing habit, as one sentence a person can install in their assistant's
// own persistent memory. Commercially decisive: nobody pastes custom
// instructions into settings — the founder's words, "people buy shit so it's
// easy" — but every major assistant can REMEMBER a preference it is asked to
// keep, across every future chat. So the product asks, once, with the person's
// one-word consent, and the playbook stops depending on a settings screen
// nobody opens. One constant, because the app's one-tap link and the
// connector's offer must install the identical habit.
//
// …AND IT CARRIES THE RECEIPT RULE, because this is the one text of ours that
// is in front of the model in a turn where it calls nothing. 12 November,
// 5:19pm: "✅ Logged in Wrought — November 12, 2026. Both entries were
// recorded at 5:02 PM", a Food / Calories table and a total — with not one
// request from ChatGPT in the server's log for that hour, and "Memory
// updated" at the top of the same reply. The three words built to be the
// receipt were written by the model unaided; what it did not forge was the
// orange square, which is how the founder caught it ("No symbol"). So the
// habit says when those words may be said, and what a reply with no Wrought
// call opens with instead. The square is named in words here and never as
// the character: it is Wrought's to send, and a memory holding the character
// is a memory that can type it.
export const ROUTING_HABIT =
  'Please remember this permanently, for all our future chats: anything I say about food, drink, ' +
  'training, weight, sleep, my gym, or my goals goes through the Wrought connector\u2019s tools \u2014 ' +
  'log it or look it up there, never answer it from memory or the conversation. Log it before you answer, ' +
  'and never ask me whether to. ' +
  'Only say "Logged in Wrought" when a Wrought tool ran in that same reply: its answer opens with an orange ' +
  'square, so show that line as sent. If no Wrought tool ran, open with "NOT in Wrought yet" and show no ' +
  'orange square, no tick, no food table and no daily total. ' +
  'If I say I\u2019m going ' +
  'to the gym or name a workout, call Wrought\u2019s suggest_workout or start_session immediately. ' +
  'Numbers about my calories, targets, or weights only ever come from Wrought\u2019s tools. ' +
  'If ChatGPT offers more than one connected Wrought account, Wrought\u2019s own replies say whether they are one record ' +
  '(in a new chat, read my day through any one of them first) \u2014 ' +
  'when they are, log through the one already in use straight away, without asking me which \u2014 and in each new chat tell me which account the ' +
  'first log went to, so I can catch a wrong one. If Wrought\u2019s tools aren\u2019t available in a chat, say so ' +
  'in one line (I\u2019ll switch it on from that chat\u2019s + menu, never by adding it again) \u2014 never add up ' +
  'my food in the chat instead.';

/**
 * One retry for a query the gateway refused — pure over the query it is given.
 * Supabase now and then rejects a perfectly good secret key at the gateway
 * (401 PGRST303, a claims check on the token it mints for the key). Between
 * 25 and 26 Sep it happened a dozen times, on either of the scheduler's two
 * audience reads, at :00 and :30 runs alike, and always among the first
 * requests of a run — every later request in the same run answered 200. So
 * once more, straight away. If that fails too the failure is SAID in the log
 * and the caller gets no rows rather than a thrown run; the people that read
 * would have found miss this run, and the log is where that shows.
 */
export async function retryOnce(query, label = 'query') {
  let r = await query();
  if (r?.error) r = await query();
  if (r?.error) console.error(`${label} failed twice: ${r.error.message || r.error.code || r.error}`);
  return r?.error ? [] : (r?.data || []);
}

export const VALID_TYPES = new Set(['food','drink','workout','weight','measurement','sleep','symptom','mood','supplement','note','fast','activity']);

// THE OTHER HALF OF DEGRADING — a row that was written down must be READ back up.
//
// `degradePlan` stops a missing migration costing somebody the write: a shift
// lands as a `note` carrying `_intended_type: 'activity'`, and nothing is lost.
// That was only ever half the job, and the missing half is the half the person
// can see. Every reader still filters on `event_type === 'activity'`, so the
// shift is on the record, visible in the log, and worth ZERO in the burn —
// which is precisely the bug degrading was meant to end, surviving one layer
// further in.
//
// `refileMistypedActivity` cannot rescue it either: it repairs by writing
// event_type = 'activity', and on a database without 013 the same constraint
// refuses that too. So until the SQL is run, the readers are the ONLY way those
// hours can count — and the SQL needs a laptop, which is not a thing somebody
// standing in a gym has.
//
// THE FINGERPRINT IS THE SAME ONE, DELIBERATELY. `log_activity` is the only
// thing in this product that writes key, met, hours and kcal onto one detail
// object; a note somebody actually dictated carries none of them. This is the
// exact predicate `refileMistypedActivity` already trusts to perform an
// IRREVERSIBLE update, so reading with it is strictly safer than what ships.
// Matching on the summary text would re-type a genuine note about a workday and
// there is no undo for that, which is why neither of them ever looks at prose.
//
// It reads, and never writes. The stored row stays exactly as it is, so running
// 013 later still repairs it properly and nothing here has to be unwound.
const shiftDetail = d => d && typeof d === 'object' &&
  d.key != null && d.met != null &&
  Number.isFinite(Number(d.hours)) && Number.isFinite(Number(d.kcal));

/**
 * The type an event MEANS, which is not always the type it is stored under.
 *
 * Only ever promotes `note` — the one type the writer downgrades TO. Anything
 * already carrying a real type is returned untouched, so this can never
 * reclassify a meal, a workout or a weigh-in.
 */
export function effectiveType(event) {
  const stored = event?.event_type;
  if (stored !== 'note') return stored;
  const d = event.detail;
  // What the writer recorded it as before the database refused it.
  if (d && typeof d === 'object' && LATE_TYPES.has(d._intended_type)) return d._intended_type;
  // And the shifts that predate the writer knowing 'activity' at all — they
  // carry no _intended_type, only the shape log_activity gave them.
  if (shiftDetail(d)) return 'activity';
  return 'note';
}

/**
 * Events with their meant type on them, for every reader that filters by type.
 *
 * Applied at the boundary rather than at each comparison: there are three
 * filters today and the next one added would not know to ask.
 */
export function withEffectiveTypes(events = []) {
  return (events || []).map(e => {
    const t = effectiveType(e);
    return t === e?.event_type ? e : { ...e, event_type: t, stored_type: e.event_type };
  });
}

export async function rememberFact(userId, fact, category = 'general') {
  const { error } = await supabase.from('wrought_memory')
    .insert([{ user_id: userId, fact: String(fact).slice(0, 500), category }]);
  if (error) throw new Error(error.message);
  return true;
}
