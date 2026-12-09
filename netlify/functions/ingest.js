// netlify/functions/ingest.js
// The device door.
//
// Everything a watch, ring or scale knows arrives here. It is a plain POST with
// a bearer key rather than anything OAuth-shaped, because the thing calling it
// is usually an iOS Shortcut, and a Shortcut cannot run a PKCE dance.
//
// Why push at all, for Apple: HealthKit has NO cloud API. There is no
// entitlement, no partner programme and no price at which a server can read an
// Apple Watch. The data lives on the phone and leaves only if the phone sends
// it. Every "Apple Health integration" you have ever seen is this, underneath.
//
// Accepts two body shapes, because the two realistic senders disagree:
//   1. WROUGHT native  — {source, metrics: [{metric, value, unit, measured_at}], events: [...]}
//   2. Health Auto Export — {data: {metrics: [{name, units, data: [{date, qty}]}]}}
//
// Writes are idempotent. A watch WILL re-send the same night's sleep four
// times; the unique index plus ignoreDuplicates is what stops that becoming
// four nights of sleep.

import { supabase, hashToken, localDateFor, getProfile, deviceKeyVerdict } from './lib/wrought.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

// Apple, Health Connect, Samsung, Strava, Health Auto Export and every wearable
// vendor name the same quantity differently — and each of them is certain their
// name is the obvious one. One vocabulary, translated at the door, so nothing
// downstream ever has to know that "HKQuantityTypeIdentifierStepCount",
// "StepsRecord" and "step_count" are all just steps.
//
// This map is the actual integration work. Adding a new device is usually a few
// lines here, not a new service — because whatever the device is, it is already
// writing into Apple Health or Health Connect, and this is where those land.
const METRIC_ALIASES = {
  // steps
  steps: 'steps',
  step_count: 'steps',
  stepsrecord: 'steps',                                   // Health Connect
  hkquantitytypeidentifierstepcount: 'steps',             // Apple
  com_samsung_health_step_count: 'steps',                 // Samsung Health
  total_steps: 'steps',

  // heart
  heart_rate: 'heart_rate',
  heartraterecord: 'heart_rate',
  hkquantitytypeidentifierheartrate: 'heart_rate',

  resting_heart_rate: 'resting_hr',
  resting_hr: 'resting_hr',
  restingheartraterecord: 'resting_hr',
  hkquantitytypeidentifierrestingheartrate: 'resting_hr',

  heart_rate_variability: 'hrv',
  heart_rate_variability_sdnn: 'hrv',
  heartratevariabilityrmssdrecord: 'hrv',
  hrv: 'hrv',
  hrv_sdnn: 'hrv',
  hkquantitytypeidentifierheartratevariabilitysdnn: 'hrv',

  // sleep
  sleep_analysis: 'sleep_minutes',
  sleep_minutes: 'sleep_minutes',
  sleepsessionrecord: 'sleep_minutes',
  sleep_session: 'sleep_minutes',
  asleep: 'sleep_minutes',
  time_asleep: 'sleep_minutes',
  total_sleep: 'sleep_minutes',

  // body
  weight_body_mass: 'weight_kg',
  body_mass: 'weight_kg',
  weight: 'weight_kg',
  weight_kg: 'weight_kg',
  weightrecord: 'weight_kg',
  hkquantitytypeidentifierbodymass: 'weight_kg',

  body_fat_percentage: 'body_fat_pct',
  body_fat_pct: 'body_fat_pct',
  bodyfatrecord: 'body_fat_pct',
  hkquantitytypeidentifierbodyfatpercentage: 'body_fat_pct',

  // energy
  active_energy: 'active_calories',
  active_energy_burned: 'active_calories',
  active_calories: 'active_calories',
  activecaloriesburnedrecord: 'active_calories',
  hkquantitytypeidentifieractiveenergyburned: 'active_calories',

  total_calories: 'total_calories',
  totalcaloriesburnedrecord: 'total_calories',

  // Apple's own resting figure. NOT the same thing as a total, and mapping it
  // there was quietly wrong — a basal number filed as "everything burned"
  // reads as a day of doing nothing. Kept apart so it can be compared with
  // restingBurn() rather than replacing it: Apple derives this from height,
  // weight and age exactly as we do, so it is a second estimate, not a
  // measurement, and letting it silently override ours would swap one guess
  // for another while looking like an upgrade.
  basal_energy_burned: 'resting_calories',
  basal_calories: 'resting_calories',
  resting_calories: 'resting_calories',
  basalmetabolicraterecord: 'resting_calories',
  hkquantitytypeidentifierbasalenergyburned: 'resting_calories',

  // movement — the metrics that matter for runners, which is most people who
  // wear a watch at all
  distance: 'distance_km',
  distance_km: 'distance_km',
  distance_walking_running: 'distance_km',
  distancerecord: 'distance_km',
  hkquantitytypeidentifierdistancewalkingrunning: 'distance_km',
  hkquantitytypeidentifierdistancecycling: 'distance_km',

  active_minutes: 'active_minutes',
  exercise_time: 'active_minutes',
  apple_exercise_time: 'active_minutes',
  hkquantitytypeidentifierappleexercisetime: 'active_minutes',
  exercisesessionrecord: 'active_minutes',
  moving_time: 'active_minutes',                          // Strava

  // ── The rest of the rings, and the things only a watch knows ─────────────
  // The founder: "all the matrix that is captured by this watch should be on
  // that app — like times standing on your feet, blah blah. There's so many
  // things that could be on there."
  //
  // He is right, and the reason is the moat rather than the feature list: a
  // metric nothing is storing is a metric nobody can ever ask a question about
  // in two years. Catching them costs almost nothing today and cannot be done
  // retroactively — Apple keeps the samples on the phone, but nobody goes back
  // and backfills a year of stand hours they never thought to collect.

  // Hours with at least a minute of standing in them — the blue ring.
  stand_hours: 'stand_hours',
  apple_stand_hours: 'stand_hours',
  apple_stand_hour: 'stand_hours',
  hkcategorytypeidentifierapplestandhour: 'stand_hours',
  standing_hours: 'stand_hours',

  // Actual minutes upright, which is a different question from the ring.
  stand_minutes: 'stand_minutes',
  apple_stand_time: 'stand_minutes',
  hkquantitytypeidentifierapplestandtime: 'stand_minutes',
  standing_time: 'stand_minutes',

  flights_climbed: 'flights',
  flights: 'flights',
  floors_climbed: 'flights',
  elevationgainedrecord: 'flights',
  hkquantitytypeidentifierflightsclimbed: 'flights',

  // Kept apart from walking distance rather than summed into it: a cyclist
  // whose "distance" silently includes 40km of riding has a step-equivalent
  // figure that means nothing.
  distance_cycling: 'distance_cycling_km',
  distance_cycling_km: 'distance_cycling_km',
  cycling_distance: 'distance_cycling_km',
  distance_swimming: 'distance_swimming_km',
  swimming_distance: 'distance_swimming_km',
  hkquantitytypeidentifierdistanceswimming: 'distance_swimming_km',

  // ── Heart, beyond the resting number ────────────────────────────────────
  walking_heart_rate_average: 'walking_hr',
  walking_heart_rate: 'walking_hr',
  hkquantitytypeidentifierwalkingheartrateaverage: 'walking_hr',

  // How fast the heart drops in the minute after effort. One of the better
  // fitness markers there is, and almost nothing surfaces it.
  heart_rate_recovery: 'hr_recovery',
  heart_rate_recovery_one_minute: 'hr_recovery',
  hkquantitytypeidentifierheartraterecoveryoneminute: 'hr_recovery',

  // ── Breathing ───────────────────────────────────────────────────────────
  hkquantitytypeidentifierrespiratoryrate: 'respiratory_rate',
  respiratoryraterecord: 'respiratory_rate',

  // ── Gait: the quiet half of the health data nobody looks at ─────────────
  // Recorded as trends against a person's own history and NEVER read as a
  // clinical sign — Apple's own steadiness measure produces a fall-risk
  // classification, and repeating that back is diagnosis, which this is not.
  walking_speed: 'walking_speed',
  hkquantitytypeidentifierwalkingspeed: 'walking_speed',
  walking_step_length: 'step_length',
  hkquantitytypeidentifierwalkingsteplength: 'step_length',
  walking_asymmetry_percentage: 'walking_asymmetry',
  hkquantitytypeidentifierwalkingasymmetrypercentage: 'walking_asymmetry',
  walking_double_support_percentage: 'double_support',
  hkquantitytypeidentifierwalkingdoublesupportpercentage: 'double_support',
  apple_walking_steadiness: 'steadiness',
  hkquantitytypeidentifierapplewalkingsteadiness: 'steadiness',
  six_minute_walk_test_distance: 'six_min_walk',
  hkquantitytypeidentifiersixminutewalktestdistance: 'six_min_walk',
  stair_ascent_speed: 'stair_speed',
  hkquantitytypeidentifierstairascentspeed: 'stair_speed',

  // ── Everything else the phone happens to know ───────────────────────────
  mindful_minutes: 'mindful_minutes',
  mindful_session: 'mindful_minutes',
  hkcategorytypeidentifiermindfulsession: 'mindful_minutes',

  water: 'water_ml',
  dietary_water: 'water_ml',
  hydration: 'water_ml',
  hydrationrecord: 'water_ml',
  hkquantitytypeidentifierdietarywater: 'water_ml',

  // Hearing is health, and it is one of the few genuinely irreversible things
  // a phone can warn about early.
  environmental_audio_exposure: 'sound_exposure',
  headphone_audio_exposure: 'sound_exposure',
  hkquantitytypeidentifierenvironmentalaudioexposure: 'sound_exposure',
  hkquantitytypeidentifierheadphoneaudioexposure: 'sound_exposure',

  body_mass_index: 'bmi',
  bmi: 'bmi',
  hkquantitytypeidentifierbodymassindex: 'bmi',

  // ── Blood: the half of "how am I doing" that no fitness app touches ──────
  // A hub that holds every step you took and nothing about your blood is not a
  // hub, it is a pedometer with ambitions.
  blood_glucose: 'glucose',
  glucose: 'glucose',
  bloodglucoserecord: 'glucose',
  blood_sugar: 'glucose',
  hkquantitytypeidentifierbloodglucose: 'glucose',

  blood_pressure_systolic: 'systolic',
  systolic: 'systolic',
  bloodpressuresystolic: 'systolic',
  hkquantitytypeidentifierbloodpressuresystolic: 'systolic',

  blood_pressure_diastolic: 'diastolic',
  diastolic: 'diastolic',
  bloodpressurediastolic: 'diastolic',
  hkquantitytypeidentifierbloodpressurediastolic: 'diastolic',

  body_temperature: 'body_temp',
  body_temp: 'body_temp',
  skin_temperature: 'body_temp',
  respiratory_rate: 'respiratory_rate',
  breathing_rate: 'respiratory_rate',

  lean_body_mass: 'lean_mass_kg',
  lean_mass: 'lean_mass_kg',
  muscle_mass: 'lean_mass_kg',
  body_water: 'body_water_pct',
  bone_mass: 'bone_mass_kg',
  waist_circumference: 'waist_cm',

  // ── Bloodwork ────────────────────────────────────────────────────────────
  // Nobody aggregates these with training and food, which is exactly why the
  // combination is worth something: a ferritin result means one thing on its
  // own and another next to four months of falling resting heart rate.
  cholesterol_total: 'cholesterol_total',
  total_cholesterol: 'cholesterol_total',
  hdl: 'hdl', hdl_cholesterol: 'hdl',
  ldl: 'ldl', ldl_cholesterol: 'ldl',
  triglycerides: 'triglycerides',
  hba1c: 'hba1c', a1c: 'hba1c',
  ferritin: 'ferritin',
  vitamin_d: 'vitamin_d',
  testosterone: 'testosterone',
  tsh: 'tsh',
  crp: 'crp',
  creatinine: 'creatinine',
  alt: 'alt', ast: 'ast',

  // fitness markers
  vo2_max: 'vo2max',
  vo2max: 'vo2max',
  vo2maxrecord: 'vo2max',
  hkquantitytypeidentifiervo2max: 'vo2max',
  blood_oxygen_saturation: 'spo2',
  oxygen_saturation: 'spo2',
  oxygensaturationrecord: 'spo2',
  hkquantitytypeidentifieroxygensaturation: 'spo2',
  spo2: 'spo2',
};

// Metrics that are recorded but must NEVER be read back as a clinical finding.
// Blood oxygen, respiratory rate and Apple's steadiness score are the three
// people most reliably frighten themselves with, and steadiness ships with a
// fall-risk label attached — repeating that back IS a diagnosis. They are here
// because a hub that drops them is not a hub; they are flagged because the
// not-a-doctor rule is worth more than the feature.
export const CLINICAL_CAUTION = new Set([
  'spo2', 'respiratory_rate', 'steadiness', 'walking_asymmetry',
  'double_support', 'systolic', 'diastolic', 'glucose', 'body_temp',
]);

// Every name this vocabulary actually stores under. A canonical name is always
// itself, which stops the alias table needing a self-referencing line per
// metric — and stops the one that gets forgotten from silently rejecting a
// client that sent exactly the right word.
const CANONICAL = new Set(Object.values(METRIC_ALIASES));

export const canonicalMetric = name => {
  const k = String(name || '').toLowerCase().replace(/[\s-]+/g, '_');
  return METRIC_ALIASES[k] || (CANONICAL.has(k) ? k : null);
};

// Units arrive in whatever the device felt like. Storage is metric and minutes,
// so conversion happens once, here, and never again.
// What an Apple Shortcut actually types. A Health Sample variable dropped into
// a Text action renders as a human string — "8,412", "331 lb", "54 count/min" —
// and a hand-built Shortcut is the single most important client this endpoint
// has. Refusing "8,412" because of the comma fails the exact person this door
// was built for, so the number is dug out of whatever wrapping it arrived in.
// The unit STILL comes from the declared unit field, never parsed out of the
// value — "331 lb" with unit "lb" converts once, not twice.
export function looseNumber(value) {
  if (typeof value === 'number') return value;
  const m = String(value ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

export function normalise(metric, value, unit) {
  const u = String(unit || '').toLowerCase();
  let v = looseNumber(value);
  if (!Number.isFinite(v)) return null;
  // Nothing this door carries can be below zero — steps, energy, distance,
  // heart rate, weight, glucose, sleep, a percentage. A negative is a broken
  // sender, and a stored one subtracts from every total built on the day.
  if (v < 0) return null;

  if (metric === 'weight_kg') {
    if (u === 'lb' || u === 'lbs' || u === 'pounds') v = v / 2.2046226;
    if (u === 'g') v = v / 1000;
    if (u === 'st' || u === 'stone') v = v * 6.35029;
    return { value: Math.round(v * 100) / 100, unit: 'kg' };
  }
  if (metric === 'sleep_minutes') {
    if (u === 'h' || u === 'hr' || u === 'hours' || u === 'hrs') v = v * 60;
    if (u === 's' || u === 'sec' || u === 'seconds') v = v / 60;
    return { value: Math.round(v), unit: 'min' };
  }
  if (metric === 'active_calories' || metric === 'total_calories') {
    if (u === 'kj') v = v / 4.184;
    if (u === 'cal') v = v / 1000;
    return { value: Math.round(v), unit: 'kcal' };
  }
  if (metric === 'distance_km') {
    // Strava sends metres, Apple sends miles or km depending on the user's
    // region, Health Connect sends metres. Getting this wrong turns a 5k into
    // a 5000km run, which is at least an obvious failure — the mile/km mix-up
    // is the quiet one that would just make everybody 60% faster.
    if (u === 'm' || u === 'metres' || u === 'meters') v = v / 1000;
    if (u === 'mi' || u === 'mile' || u === 'miles') v = v * 1.609344;
    if (u === 'ft' || u === 'feet') v = v * 0.0003048;
    return { value: Math.round(v * 100) / 100, unit: 'km' };
  }
  if (metric === 'glucose') {
    // The one conversion that must not be got wrong. mg/dL is roughly 18×
    // mmol/L, so a mix-up turns a normal 5.5 into 99 or a 99 into 1783 — the
    // first looks like a medical emergency and the second like a broken sensor.
    // Stored in mmol/L.
    if (u === 'mg/dl' || u === 'mgdl' || u === 'mg_dl') v = v / 18.016;
    return { value: Math.round(v * 100) / 100, unit: 'mmol/L' };
  }
  if (metric === 'body_temp') {
    if (u === 'f' || u === '°f' || u === 'degf' || u === 'fahrenheit') v = (v - 32) * 5 / 9;
    return { value: Math.round(v * 10) / 10, unit: '°C' };
  }
  if (metric === 'lean_mass_kg' || metric === 'bone_mass_kg') {
    if (u === 'lb' || u === 'lbs') v = v / 2.2046226;
    return { value: Math.round(v * 100) / 100, unit: 'kg' };
  }
  if (metric === 'waist_cm') {
    if (u === 'in' || u === 'inch' || u === 'inches') v = v * 2.54;
    return { value: Math.round(v * 10) / 10, unit: 'cm' };
  }
  if (metric === 'active_minutes' || metric === 'stand_minutes' || metric === 'mindful_minutes') {
    if (u === 's' || u === 'sec' || u === 'seconds') v = v / 60;
    if (u === 'h' || u === 'hr' || u === 'hours') v = v * 60;
    return { value: Math.round(v), unit: 'min' };
  }
  if (metric === 'spo2' || metric === 'walking_asymmetry' || metric === 'double_support' ||
      metric === 'body_fat_pct' || metric === 'steadiness') {
    // The trap in this whole group. HealthKit hands percentages back as a
    // FRACTION — blood oxygen arrives as 0.97, not 97 — while Health Auto
    // Export and every scale send 97. Stored as a percentage either way,
    // because "your blood oxygen is 1%" is the kind of number somebody rings
    // a doctor about. Anything at or under 1 that claims to be a percentage
    // is a fraction; nothing in this group is legitimately below 1%.
    if (u === '%' || u === 'percent' || u === '' || u === 'fraction') { if (v > 0 && v <= 1) v = v * 100; }
    return { value: Math.round(v * 10) / 10, unit: '%' };
  }
  if (metric === 'stand_hours' || metric === 'flights') {
    return { value: Math.round(v), unit: metric === 'flights' ? 'count' : 'h' };
  }
  if (metric === 'distance_cycling_km' || metric === 'distance_swimming_km' || metric === 'six_min_walk') {
    if (u === 'm' || u === 'metres' || u === 'meters') v = v / 1000;
    if (u === 'mi' || u === 'mile' || u === 'miles') v = v * 1.609344;
    if (u === 'yd' || u === 'yard' || u === 'yards') v = v * 0.0009144;
    return { value: Math.round(v * 100) / 100, unit: 'km' };
  }
  if (metric === 'walking_speed' || metric === 'stair_speed') {
    // Stored in m/s, which is what HealthKit uses and what makes a step length
    // and a speed comparable without a second conversion.
    if (u === 'km/h' || u === 'kph') v = v / 3.6;
    if (u === 'mph' || u === 'mi/h') v = v * 0.44704;
    return { value: Math.round(v * 100) / 100, unit: 'm/s' };
  }
  if (metric === 'step_length') {
    if (u === 'm' || u === 'metres' || u === 'meters') v = v * 100;
    if (u === 'in' || u === 'inch' || u === 'inches') v = v * 2.54;
    return { value: Math.round(v * 10) / 10, unit: 'cm' };
  }
  if (metric === 'water_ml') {
    if (u === 'l' || u === 'litre' || u === 'litres' || u === 'liter') v = v * 1000;
    if (u === 'floz' || u === 'fl_oz' || u === 'oz') v = v * 29.5735;
    if (u === 'cup' || u === 'cups') v = v * 236.588;
    return { value: Math.round(v), unit: 'mL' };
  }
  if (metric === 'resting_calories') {
    if (u === 'kj') v = v / 4.184;
    if (u === 'cal') v = v / 1000;
    return { value: Math.round(v), unit: 'kcal' };
  }
  return { value: Math.round(v * 100) / 100, unit: unit || '' };
}

// A run from Nike Run Club, a ride from Strava, a class from Peloton — these
// arrive as sessions, not samples, and belong in the training log next to the
// lifts rather than in the metric series. Normalised here so the brief counts
// a 10k the same way it counts a squat session.
const CARDIO_HINTS = /run|jog|walk|hik|cycl|bike|ride|swim|row|elliptical|cardio|treadmill|peloton/i;
const STRENGTH_HINTS = /strength|weight|lift|resistance|functional|crossfit/i;

export function normaliseWorkout(w) {
  const kindRaw = String(w.kind || w.type || w.activity || w.name || '').trim();
  const kind = STRENGTH_HINTS.test(kindRaw) ? 'strength'
             : CARDIO_HINTS.test(kindRaw)   ? 'cardio'
             : /yoga|stretch|mobility/i.test(kindRaw) ? 'mobility'
             : 'cardio';

  // Number(null) is 0, not NaN, so a missing duration would sail through a
  // plain Number.isFinite guard and file a zero-minute workout. Resolve the
  // raw value first and check for absence explicitly.
  const rawMinutes = w.minutes ?? w.duration_min ??
                     (w.duration_s != null ? Number(w.duration_s) / 60 : null);
  const rawDistance = w.distance_km != null ? Number(w.distance_km)
                    : w.distance_m != null ? Number(w.distance_m) / 1000 : null;

  const minutes  = rawMinutes  == null ? NaN : Number(rawMinutes);
  const distance = rawDistance == null ? NaN : Number(rawDistance);

  if (!Number.isFinite(minutes) && !Number.isFinite(distance)) return null;

  const bits = [kindRaw || kind];
  if (Number.isFinite(distance)) bits.push(`${Math.round(distance * 100) / 100} km`);
  if (Number.isFinite(minutes))  bits.push(`${Math.round(minutes)} min`);
  if (Number.isFinite(Number(w.avg_hr))) bits.push(`${Math.round(Number(w.avg_hr))} bpm avg`);

  return {
    event_type: 'workout',
    summary: bits.join(' · '),
    detail: {
      kind,
      minutes: Number.isFinite(minutes) ? Math.round(minutes) : null,
      distance_km: Number.isFinite(distance) ? Math.round(distance * 100) / 100 : null,
      calories: Number.isFinite(Number(w.calories)) ? Math.round(Number(w.calories)) : null,
      // The training spike. Average is how hard the session was; peak is
      // whether there was a top end in it. Kept on the session so a run three
      // months from now can still be compared to this one at the same effort.
      avg_hr: Number.isFinite(Number(w.avg_hr)) ? Math.round(Number(w.avg_hr)) : null,
      max_hr: Number.isFinite(Number(w.max_hr)) ? Math.round(Number(w.max_hr)) : null,
      // Cardio is whole-body as far as the training matrix is concerned. Without
      // this a runner's matrix stays empty forever and the brief tells them
      // they have not trained, which is both wrong and insulting.
      muscles: kind === 'strength' ? (w.muscles || []) : ['full body'],
      source_name: kindRaw || null,
    },
    occurred_at: w.occurred_at || w.start_date || w.startDate || null,
    source_ref: w.source_ref || w.id || null,
    estimated: false,
  };
}

// Health Auto Export nests one row per sample under a named metric. Flatten it
// into the same shape a hand-built Shortcut sends.
function flattenHealthAutoExport(body) {
  const out = [];
  const metrics = body?.data?.metrics;
  if (!Array.isArray(metrics)) return out;
  for (const m of metrics) {
    for (const point of (m.data || [])) {
      out.push({
        metric: m.name,
        unit: m.units,
        value: point.qty ?? point.Avg ?? point.value,
        measured_at: point.date || point.startDate,
      });
    }
  }
  return out;
}

// THE RUN ITSELF, not just the calories it burned. Health Auto Export puts
// workouts under data.workouts and this endpoint was reading only data.metrics
// — so a watch-recorded 5k arrived as a number in the day's active energy and
// the run vanished. The brief then said "rest day" to somebody who had just
// run, which is the kind of wrongness that ends a product's credibility in one
// sentence.
//
// HAE wraps quantities as {qty, units}; distance can arrive in km or miles and
// duration in seconds or minutes depending on the app's settings, so both are
// resolved here rather than trusted.
function flattenHealthAutoExportWorkouts(body) {
  const list = body?.data?.workouts;
  if (!Array.isArray(list)) return [];

  const qty = (v) => {
    if (v == null) return null;
    if (typeof v === 'object') return Number(v.qty ?? v.value ?? NaN);
    return Number(v);
  };
  const units = (v) => String((v && typeof v === 'object' && v.units) || '').toLowerCase();

  return list.map(w => {
    const distRaw = w.distance ?? w.totalDistance;
    let km = qty(distRaw);
    const du = units(distRaw);
    if (Number.isFinite(km)) {
      if (du.startsWith('mi')) km = km * 1.609344;
      else if (du === 'm') km = km / 1000;
    }

    // "duration" is seconds in HAE's own export and minutes in some forks.
    // Anything over three hours expressed as "minutes" is almost certainly
    // seconds, and a 7,200-minute run is a worse error than a rounding.
    let minutes = qty(w.duration ?? w.durationMinutes);
    if (Number.isFinite(minutes) && minutes > 600) minutes = minutes / 60;

    return {
      kind: w.name || w.workoutActivityType || w.type,
      minutes: Number.isFinite(minutes) ? minutes : null,
      distance_km: Number.isFinite(km) ? km : null,
      calories: qty(w.activeEnergy ?? w.activeEnergyBurned ?? w.totalEnergy),
      occurred_at: w.start || w.startDate || w.date || null,
      // The workout's own identity, so re-exporting a week never doubles it.
      source_ref: w.id || (w.start ? `hae:${w.start}` : null),
    };
  });
}

/**
 * Which (day, metrics) pairs a payload's running totals replace — pure. Per
 * day, for exactly the metrics that day carries: a metric sent for today and
 * not for yesterday must never wipe yesterday's row.
 */
export function dayReplacements(cumulative = []) {
  const byDate = new Map();
  for (const r of cumulative) {
    if (!byDate.has(r.local_date)) byDate.set(r.local_date, new Set());
    byDate.get(r.local_date).add(r.metric);
  }
  return [...byDate].map(([day, metrics]) => [day, [...metrics]]);
}

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: 'POST only' }) };
  }
  if (!supabase) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'server_not_configured' }) };
  }

  const auth = event.headers?.authorization || event.headers?.Authorization || '';
  if (!auth.startsWith('Bearer ')) {
    return { statusCode: 401, headers: CORS, body: JSON.stringify({ error: 'missing_key' }) };
  }

  const { data: key, error: keyLookupError } = await supabase.from('wrought_ingest_keys')
    .select('id, user_id, revoked').eq('token_hash', hashToken(auth.slice(7).trim())).maybeSingle();

  // A key that could not be checked is not a key that was refused: the phone
  // forgets a refused one. See deviceKeyVerdict.
  const refused = deviceKeyVerdict(key, keyLookupError);
  if (refused) {
    const headers = refused.status === 503 ? { ...CORS, 'Retry-After': '30' } : CORS;
    return { statusCode: refused.status, headers, body: JSON.stringify({ error: refused.error }) };
  }

  let body;
  try {
    const raw = event.isBase64Encoded && event.body
      ? Buffer.from(event.body, 'base64').toString('utf8') : (event.body || '{}');
    body = JSON.parse(raw);
  } catch {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'invalid_json' }) };
  }

  const userId  = key.user_id;
  const profile = await getProfile(userId);
  const source  = String(body.source || 'apple_health');
  if (source === 'chatgpt_health') return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'reserved_source' }) };

  const incoming = Array.isArray(body.metrics) && body.metrics.length
    ? body.metrics
    : flattenHealthAutoExport(body);

  let rows = [];
  const skipped = [];

  for (const m of incoming) {
    const metric = canonicalMetric(m.metric || m.name);
    if (!metric) { skipped.push(m.metric || m.name); continue; }

    const norm = normalise(metric, m.value ?? m.qty, m.unit ?? m.units);
    if (!norm) { skipped.push(m.metric || m.name); continue; }

    const measuredAt = m.measured_at || m.date || m.startDate;
    const when = measuredAt ? new Date(measuredAt) : new Date();
    if (Number.isNaN(when.getTime())) { skipped.push(m.metric || m.name); continue; }

    rows.push({
      user_id: userId,
      metric,
      value: norm.value,
      unit: norm.unit,
      measured_at: when.toISOString(),
      local_date: localDateFor(profile.timezone, when),
      source,
      source_ref: m.source_ref || null,
    });
  }

  // ── A DAILY TOTAL REPLACES ITS DAY; IT DOES NOT ADD TO IT ────────────────
  // Steps and active calories arrive as the running total SO FAR TODAY — that
  // is what a phone or a watch reports. But the row carries the moment it was
  // sent, and the dashboard sums a day's readings, so running the Shortcut at
  // teatime and again at eleven counted the day twice. Idempotency on
  // measured_at cannot catch it: the two sends genuinely happened at different
  // times, they just describe the same day.
  //
  // So for the cumulative metrics, the newest reading for a (source, metric,
  // day) REPLACES the older one. That is what makes "run it whenever you like"
  // safe, which matters because the Shortcut is the main door and people press
  // it to see if it worked.
  //
  // Point-in-time readings — weight, heart rate, glucose, sleep — are NOT in
  // this list. Three weigh-ins in a day are three real facts, and collapsing
  // them would throw away the record rather than repair it.
  // EVERY running total the couriers actually send, not the five this set
  // happened to start with. The iOS courier stamps its totals `measured_at:
  // now` on every sync, so each sync is a new row under the unique index —
  // and every reader that sums a day's rows then multiplies the figure by the
  // number of times the phone synced. For resting_calories that inflated
  // basal would be used as `deviceResting` and become calories out, the net,
  // and the brief, labelled as measured. The courier's own comment ("the
  // server keeps one total per day however often it hears") states the
  // assumption this set is supposed to keep true.
  //
  // Point-in-time readings — weight, heart rate, glucose — stay out: three
  // weigh-ins in a day are three real facts. Sleep stays out too, for a
  // sharper reason: Health Auto Export sends a night as real per-segment rows,
  // and collapsing those to the newest would delete most of the night. The
  // iOS courier's re-send problem is fixed at ITS end instead — it stamps the
  // nightly total at the start of the day, so the dedupe index absorbs every
  // repeat without this set having to know which shape a sleep row is.
  const DAILY_TOTALS = new Set([
    'steps', 'active_calories', 'total_calories', 'distance_km', 'active_minutes',
    'resting_calories', 'stand_minutes', 'stand_hours',
    'flights', 'water_ml', 'mindful_minutes',
    'distance_cycling_km', 'distance_swimming_km',
  ]);
  // ONE daily total per metric per day — across sources, not per source. The
  // founder's Shortcut and Health Auto Export both describe THE SAME day, and
  // keeping one row from each meant every reader that sums a day's rows
  // counted the day twice. Two totals for the same day are two claims about
  // one fact: keep the newest claim, never add them. (Point-in-time readings
  // keep their per-source, per-moment identity — this collapse applies only
  // to the running totals.)
  const cumulative = rows.filter(r => DAILY_TOTALS.has(r.metric));
  if (cumulative.length) {
    // ONE delete per day, all at once, and a failed one STOPS the write. The
    // phone now closes the last two finished days on every send, which tripled
    // the (metric, day) pairs — and the old loop deleted them one awaited
    // round trip at a time and never looked at the result, so a delete that
    // failed was followed by an insert that DOUBLED the day's steps. Grouped
    // by day rather than a metrics × days cross product: a metric sent for
    // today but not for yesterday must not wipe yesterday's row.
    const pending = dayReplacements(cumulative).map(([day, metrics]) =>
      supabase.from('wrought_metrics').delete()
        .eq('user_id', userId).eq('local_date', day).in('metric', metrics).neq('source', 'chatgpt_health'));
    const deletes = await Promise.all(pending);
    const failed = deletes.find(d => d?.error);
    if (failed) {
      return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: `could not replace the day's totals: ${failed.error.message}` }) };
    }
    // Within ONE payload, the last reading for a day is the one it meant.
    const keep = new Map();
    for (const r of rows) {
      if (!DAILY_TOTALS.has(r.metric)) continue;
      keep.set(`${r.metric}|${r.local_date}`, r);
    }
    rows = rows.filter(r => !DAILY_TOTALS.has(r.metric)).concat([...keep.values()]);
  }

  let written = 0;
  if (rows.length) {
    // ignoreDuplicates is the whole idempotency story — the unique index on
    // (user_id, source, metric, measured_at) does the deduping in the database
    // rather than in a read-then-write race up here.
    const { data, error } = await supabase.from('wrought_metrics')
      .upsert(rows, { onConflict: 'user_id,source,metric,measured_at', ignoreDuplicates: true })
      .select('id');
    if (error) {
      return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: error.message }) };
    }
    written = data?.length || 0;
  }

  // Discrete sessions: a run from Nike Run Club, a ride from Strava, a lift the
  // watch recorded. Same door, same dedupe, via source_ref this time.
  // `workouts` is the friendly shape a Shortcut can build; `events` is the raw
  // one. Both land in the same place.
  const incomingEvents = [
    ...(Array.isArray(body.events) ? body.events : []),
    ...(Array.isArray(body.workouts) ? body.workouts.map(normaliseWorkout).filter(Boolean) : []),
    ...flattenHealthAutoExportWorkouts(body).map(normaliseWorkout).filter(Boolean),
  ];

  let eventsWritten = 0, eventsError = null, eventsFallback = false;
  if (incomingEvents.length) {
    const eventRows = incomingEvents.slice(0, 200).map(e => {
      const when = e.occurred_at ? new Date(e.occurred_at) : new Date();
      const at = Number.isNaN(when.getTime()) ? new Date() : when;
      return {
        user_id: userId,
        event_type: e.event_type || 'note',
        occurred_at: at.toISOString(),
        local_date: localDateFor(profile.timezone, at),
        summary: String(e.summary || 'device entry').slice(0, 500),
        detail: e.detail && typeof e.detail === 'object' ? e.detail : {},
        source,
        source_ref: e.source_ref || null,
        estimated: !!e.estimated,
      };
    });
    const { data, error } = await supabase.from('wrought_events')
      .upsert(eventRows, { onConflict: 'user_id,source,source_ref', ignoreDuplicates: true })
      .select('id');

    if (!error) {
      eventsWritten = data?.length || 0;
    } else {
      // THE UPSERT CAN FAIL ENTIRELY, AND IT DID, FOR WEEKS.
      //
      // 001 created the dedupe index as a partial one. Postgres will not infer
      // a partial unique index from a bare column list, so every ON CONFLICT
      // against this table came back 42P10 and every device-sent workout was
      // thrown away — while metrics, whose index is not partial, sailed
      // through. Steps arriving and workouts never arriving is a bug shaped
      // like a HealthKit permission problem, which is where the hunting went.
      //
      // 015 fixes the index. This path exists so the endpoint is correct
      // BEFORE anybody runs it, and so the same class of failure can never
      // again be invisible: dedupe by reading the refs that already exist,
      // then insert plainly.
      eventsError = error.message;

      const refs = eventRows.map(r => r.source_ref).filter(Boolean);
      let seen = new Set();
      if (refs.length) {
        const { data: already } = await supabase.from('wrought_events')
          .select('source_ref').eq('user_id', userId).eq('source', source).in('source_ref', refs);
        seen = new Set((already || []).map(r => r.source_ref));
      }
      const fresh = eventRows.filter(r => !r.source_ref || !seen.has(r.source_ref));

      if (fresh.length) {
        const { data: put, error: err2 } = await supabase.from('wrought_events')
          .insert(fresh).select('id');
        if (err2) eventsError = `${error.message} / retry: ${err2.message}`;
        else { eventsWritten = put?.length || 0; eventsError = null; eventsFallback = true; }
      } else {
        eventsError = null;
      }
    }
  }

  await Promise.all([
    supabase.from('wrought_ingest_keys').update({ last_used_at: new Date().toISOString() }).eq('id', key.id),
    supabase.from('wrought_connections').upsert(
      { user_id: userId, provider: source, mode: 'push', status: 'active', last_sync_at: new Date().toISOString() },
      { onConflict: 'user_id,provider' }),
  ]);

  // Hand the day's verdict back in the response.
  //
  // This is the whole notification story, and it costs nothing. MCP cannot push
  // — the protocol is strictly request/response, so no server can ever make
  // ChatGPT surface anything. But the user's phone is ALREADY calling us every
  // night to deliver health data. So the reply carries the brief, and one extra
  // "Show Notification" action in the Shortcut they have already built puts the
  // verdict on their lock screen. No app, no push certificates, no permissions.
  const { data: brief } = await supabase.from('wrought_briefs')
    .select('verdict, local_date')
    .eq('user_id', userId).eq('local_date', localDateFor(profile.timezone))
    .eq('kind', 'evening')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();

  return {
    statusCode: 200,
    headers: CORS,
    body: JSON.stringify({
      ok: true,
      received: incoming.length,
      metrics_written: written,
      sessions_received: incomingEvents.length,
      events_written: eventsWritten,
      // Surfaced rather than swallowed. The whole reason a broken workout
      // write survived for weeks is that this endpoint answered 200 with a
      // cheerful count while the insert was failing underneath it.
      ...(eventsError ? { events_error: eventsError } : {}),
      ...(eventsFallback ? { events_note: 'Written through the fallback path — run schema/015_wrought_ingest_dedupe_fix.sql in Supabase to restore atomic deduplication.' } : {}),
      duplicates_ignored: rows.length - written,
      // Put this straight into a Show Notification action.
      notification: brief?.verdict || null,
      notification_title: brief?.verdict ? `Wrought — ${brief.local_date}` : null,
      // Naming what was thrown away is the difference between a working
      // Shortcut and an hour of silent confusion.
      skipped_unknown: [...new Set(skipped)].slice(0, 20),
    }),
  };
};
