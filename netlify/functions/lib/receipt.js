// lib/receipt.js
// The day as a receipt: every line with its own number, both sides, and the
// subtraction at the bottom.
//
// The founder, after logging four hours at the petting zoo and being told only
// that it was "logged as activity": "it should tell me everything, not just —
// I should see what those four hours of calories are worth against what's on
// there, and it should be kind of a receipt of everything, each calories for
// each. Be more specific."
//
// He is right, and it is the same argument he has now made three times: about
// the day card ("one steak's up to the right and the pizza's to the left"),
// about the conversation ("give the individual calories as well, not just a
// total"), and now about the OTHER SIDE OF THE SUBTRACTION. Every one of those
// was the same complaint — a total with nothing beside it is unauditable — and
// until now only the eating half had ever been itemised. The burn was three
// summed figures and a sentence, on the one product whose whole pitch is that
// it does the subtraction honestly.
//
// THE RULE THAT MAKES THIS SAFE: THE LINES ADD UP TO THE TOTAL, EXACTLY.
// A receipt whose rows do not sum to its own total is worse than no receipt —
// it is a screen arguing with itself, and the person reading it is right to
// stop believing both numbers. So the three OUT lines are the counted figures
// straight off energyBalance, never recomputed here, and what each is MADE OF
// hangs underneath as its inputs rather than as more lines.
//
// AND WHAT WAS SET ASIDE IS SAID. The burn deliberately takes the larger of a
// logged shift and a watch's day rather than their sum — adding them counts
// the same hours twice. That is correct and it is invisible: somebody who
// logged four hours and sees a figure smaller than their arithmetic will
// conclude the log was ignored. So the receipt names what was not counted and
// why, every time it happens. Silence there is how a correct number loses an
// argument it should win.

import { macroLine } from './wrought.js';

const n = v => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
const money = v => n(v).toLocaleString();

/**
 * @param day      dayFacts() for the date
 * @param balance  energyBalance() output, or null/unknown
 * @param date     the local date it covers
 */
export function dayReceipt({ day = null, balance = null, date = null, today = null, professional = false, flags = [] } = {}) {
  if (!day) return null;

  // A DAY STILL RUNNING IS NOT A FINISHED SUBTRACTION.
  //
  // The rule already written for the dashboard hero, and it applies here for
  // exactly the same reason: the resting burn is a WHOLE DAY's figure, so at
  // 7pm against 330 eaten the net reads "4,603 down" — which is a fact about
  // the day being incomplete, not a reading of it. And it errs in the
  // dangerous direction: an overstated deficit is the number that tells
  // somebody to eat less than they need.
  //
  // It is still SHOWN, because hiding a number somebody asked for is its own
  // kind of dishonesty. It is labelled.
  const partial = !!(today && (date || day.date) === today);

  // ── IN ────────────────────────────────────────────────────────────────────
  // Straight off the stored rows, so a figure here is what the record holds
  // rather than what anybody meant to write.
  const inLines = (day.log || [])
    .filter(e => e.type === 'food' || e.type === 'drink')
    .map(e => ({
      at: e.at, what: e.summary,
      calories: e.calories,
      protein_g: e.protein_g, carbs_g: e.carbs_g, fat_g: e.fat_g,
      sugar_g: e.sugar_g ?? null, fibre_g: e.fibre_g ?? null, sat_fat_g: e.sat_fat_g ?? null,
      estimated: e.estimated,
      ...(e.calories == null ? { counts_as: 0, why: 'no calories on it, so it adds nothing to the total' } : {}),
    }));

  const inn = {
    lines: inLines,
    total: n(day.food?.calories),
    protein_g: n(day.food?.protein_g),
    carbs_g: n(day.food?.carbs_g),
    fat_g: n(day.food?.fat_g),
    // Only when some item carries them: the day's sums start at zero, so a
    // figure nobody stated would read as "0g sugar".
    ...Object.fromEntries(['sugar_g', 'fibre_g', 'sat_fat_g'].map(k => [k, inLines.some(l => l[k] != null && Number.isFinite(Number(l[k]))) ? n(day.food?.[k]) : null])),
    items: inLines.length,
    without_calories: n(day.food?.meals_uncounted),
    estimated: !!day.food?.estimated,
  };

  if (!balance?.known) {
    return {
      date: date || day.date,
      in: inn,
      out: null,
      net: null,
      partial,
      say: receiptSay(inn, null, null),
      note: 'Only the eating half can be shown — calories out needs the missing profile facts before the subtraction means anything. Say so rather than presenting the intake alone as if it were the whole picture.',
    };
  }

  // ── OUT ───────────────────────────────────────────────────────────────────
  // Three lines, and they are the COUNTED figures. What each is made of hangs
  // underneath as `of`, never as further lines, because the inputs do not
  // always sum to the counted figure and pretending otherwise is the lie this
  // whole file exists to avoid.
  const t = balance.training_detail || {};
  const a = balance.logged_activity || {};
  // How much of the day this burn covers, decided once (burnSpan) — whether a
  // net can be given at all, and what has to be said beside it.
  const span = burnSpan({ balance, day, partial });
  const cav = netCaveat(span, { partial, training: n(balance.training_burn) });

  const outLines = [
    {
      what: 'Resting',
      calories: n(balance.resting_burn),
      // The working, on the line. "2,473 resting" with nothing beside it is
      // the figure the founder could not audit and stopped believing.
      ...(balance.resting_basis?.say ? { basis: balance.resting_basis.say } : {}),
      note: balance.resting_source === 'device'
        ? (span.restingWhole
          ? 'your watch\'s own basal figure for today'
          : `your watch's own basal, only what it had counted${span.at ? ` by ${span.at}` : ' so far'} — not the whole day`)
        : 'estimated from your height, weight, age and sex — the whole day, not what has been spent so far',
    },
    {
      what: 'Training',
      calories: n(balance.training_burn),
      ...(t.entries?.length ? { of: t.entries.map(e => ({
        what: e.summary, minutes: e.minutes, ...(e.km ? { km: e.km } : {}), calories: e.kcal,
        ...(e.source === 'uncounted' ? { counts_as: 0, counted: false, why: e.why }
          : e.source === 'distance' ? { from: 'distance', counted: true, why: e.why }
          : { from: e.source, counted: true }),
      })) } : {}),
      ...(balance.training_burn === 0 && !t.entries?.length ? { note: 'nothing logged' } : {}),
    },
    {
      what: 'Work and moving about',
      calories: n(balance.other_burn),
      of: otherInputs(balance, a, day),
      note: otherNote(balance, a),
    },
  ];

  const out = {
    lines: outLines,
    total: n(balance.calories_out),
    // A receipt whose rows do not sum to its own total is a screen arguing
    // with itself. Carried explicitly so the harness can hold it and so a
    // future change that breaks it is caught rather than shipped.
    lines_sum: outLines.reduce((s, l) => s + l.calories, 0),
    source: balance.active_source,
    projected: !!balance.other_projected,
  };

  // What was logged and deliberately NOT added. Never silent.
  const setAside = [];
  if (balance.active_source === 'logged_over_device' || balance.active_source === 'device') {
    if (a.raw_kcal) {
      setAside.push(balance.active_source === 'device'
        ? `The work you logged comes to about ${money(a.raw_kcal)} on its own, but your watch counted more ${day?.device?.fresh && !day.device.fresh.final && day.device.fresh.at ? `by ${day.device.fresh.at}` : 'for the whole day'}, so its figure is the one used. They are not added together — that would count the same hours twice.`
        : `Your watch's figure for the day is lower than the work you logged, so the logged figure is the one used. They are not added — that would count the same hours twice.`);
    }
  }
  if (a.capped) {
    setAside.push(`The logged work adds up to about ${money(a.raw_kcal)}; it is held at ${money(a.kcal)}, because past 1.5× your resting burn it stops being a number worth planning against.`);
  }
  // THE CLAMP, NAMED. A session whose own figure is larger than everything the
  // watch measured all day has almost certainly not been seen by the watch —
  // most often because it is not a session at all but a shift filed as one.
  // Either way the person is looking at a row that says one number and a total
  // that moved by another, and until this line existed nothing explained the
  // gap.
  if (balance.training_clamped) {
    const c = balance.training_clamped;
    setAside.push(
      ((t.entries || []).length === 1
        ? `The session logged today comes to about ${money(c.own)} on its own, `
        : `The sessions logged today come to about ${money(c.own)} between them, `) +
      `but your watch measured ${money(c.counted)} moving for the WHOLE day — a session cannot be more than that, so ${money(c.counted)} is what is counted. ` +
      `If that was work rather than training, log it with log_activity instead: work is priced from hours on task and is not capped by what the watch saw.`);
  }
  const uncounted = (t.entries || []).filter(e => e.source === 'uncounted');
  if (uncounted.length) {
    setAside.push(`${uncounted.map(e => `"${e.summary}"`).join(' and ')} ${uncounted.length === 1 ? 'is' : 'are'} counting nothing — ${uncounted[0].why}.`);
  }
  if (inn.without_calories) {
    setAside.push(`${inn.without_calories} thing${inn.without_calories === 1 ? '' : 's'} you ate ${inn.without_calories === 1 ? 'has' : 'have'} no calories on ${inn.without_calories === 1 ? 'it' : 'them'}, so the real intake is higher than the total below.`);
  }

  // No net off half a burn, or off a resting figure that is only part of the
  // day: a number that reads as eating over when somebody may be well under.
  // And NONE OFF NOTHING EATEN — today or any day. "0 in − 3,179 out = 3,179
  // down" off a past day with nothing logged is a deficit nobody ran, and the
  // whole-day read beside this receipt already says there is no
  // in-versus-out; one reply must not say both.
  const counted = inLines.some(l => l.calories != null && l.calories !== '' && Number.isFinite(Number(l.calories)));
  const noIntake = !counted || !(inn.total > 0);
  const hold = professional && (partial || day.food?.log_complete !== true || flags.length || !!balance.projected);
  const netCav = hold && !noIntake
    ? { show:false, why:'the day is open, the food record is unconfirmed, or nutrition/recovery needs review; do not calculate or display a deficit' }
    : noIntake
    ? { show: false, why: `${inLines.length && !counted ? `nothing with a calorie figure ${partial ? 'is logged yet' : 'was logged this day'}`
      : inLines.length ? `nothing with calories in it ${partial ? 'is logged yet' : 'was logged this day'}`
      : partial ? 'nothing eaten is logged yet' : 'nothing eaten was logged this day'}, so there is no in-versus-out` }
    : cav;
  const net = netCav.show ? inn.total - out.total : null;

  // THE MATH, SHOWN. The founder, on being handed lines without the add-up:
  // "do the math, do the add-up — we have to see either plus or minus. My
  // basal rate should be on there, plus what I burnt, minus what I've eaten,
  // as an overview." The safe part is that these are the SAME figures as the
  // lines above — the OUT equation is the three counted lines, which the
  // harness already holds to sum exactly to the total — so an equation here
  // can never argue with the receipt it sits on.
  const math = {
    out: `${out.lines.map(l => `${money(l.calories)} ${shortName(l.what)}`).join(' + ')} = ${money(out.total)} out`,
    net: net == null
      ? `not worked out — ${netCav.why}`
      : `${money(inn.total)} in − ${money(out.total)} out = ${net < 0 ? `${money(Math.abs(net))} down` : net > 0 ? `${money(net)} over` : 'level'}`,
  };

  return {
    date: date || day.date,
    in: inn,
    out,
    net,
    math,
    direction: hold ? null : balance.direction,
    projected_kg_per_week: hold ? null : balance.projected_kg_per_week,
    ...(hold ? {professional_hold:netCav.why} : {}),
    partial,
    ...(partial ? { partial_note: !cav.show
      ? `Today is not over, and the burn is not whole yet: ${cav.why}. No net is given until it is — never work one out.`
      : span.watchSoFar
        ? `Today is not over. Resting is the whole day's figure, but the watch's part is only as of ${span.at || 'its last send'} and the food is only what has been logged so far, so the net will move as they eat and move — it is not a deficit they have actually run.`
        : 'Today is not over. The burn is the WHOLE day\'s figure while the food is only what has been logged so far, so the net will close up as they eat — it is not a deficit they have actually run.' } : {}),
    ...(span.short ? { short_note: `The watch stopped reporting for this day at ${span.at || 'before midnight'}, so the evening is missing from the burn: the real burn is higher and the real net further down.` } : {}),
    ...(setAside.length ? { set_aside: setAside } : {}),
    estimated: true,
    say: receiptSay(inn, out, net, netCav),
    note:
      'READ THIS OUT AS A RECEIPT, line by line, not as a summary. Every line keeps its own number and the two totals go underneath, ' +
      (!netCav.show ? `THERE IS NO NET HERE: ${netCav.why}. Say that, and never work one out yourself. `
        : partial ? 'SAY THAT TODAY IS NOT OVER whenever you quote the net: ' + (span.watchSoFar ? `resting is a whole-day figure, the watch's part is only as of ${span.at || 'its last send'}` : 'the burn is a whole-day figure') + ' and the food is only what has been logged so far, so a large-looking deficit is the day being incomplete rather than a deficit they have run. Never let it stand as a finished number — an overstated deficit is the one that tells somebody to eat less than they need. '
        : span.short ? 'Say the watch stopped reporting early on this day, so the burn is short and the net is further down than it reads. ' : '') +
      'then the net. Do not round them differently, do not add them up yourself, and do not drop the lines and quote only the totals — ' +
      'the whole point is that they can be checked one at a time. ' +
      (setAside.length ? 'Say what was set aside and why — a correct figure that looks smaller than their own arithmetic reads as the log having been ignored. ' : '') +
      'END WITH THE MATH: say both equations in `math` — the burn added up, then in minus out with its plus or minus. ' +
      'THE BURN IS NEVER YOURS TO ESTIMATE. It comes only off these lines. If a piece is missing — a session with no minutes, a watch that has not synced — say exactly what is missing and ask for it, then log it and read the day again. Never fill the gap with a figure or a range of your own, at any size, under any framing. ' +
      'Every figure here is an estimate and is said to be one.',
  };
}

/**
 * HOW MUCH OF THE DAY THE BURN COVERS — pure, and the one place it is decided,
 * so the card, the whole-day read and the receipt cannot make three different
 * calls about the same net.
 *
 *   half         only the resting half (and any training) is counted — the
 *                watch has not sent, or nothing measures the rest of the day.
 *                The real burn is higher, so a net would read as eating over.
 *   restingWhole false when the resting figure is the watch's basal as it
 *                stood at its last send (Health Auto Export's 3pm basal is
 *                three-fifths of a day) and nothing carried it to midnight.
 *   watchSoFar   a day still running whose "other" line is the watch's figure
 *                as of its last send.
 *   short        a finished day whose watch stopped reporting before midnight
 *                — the evening is missing from the burn.
 *   netOk        a net can be printed at all: never off half a burn, never off
 *                a resting figure that is only part of the day.
 */
export function burnSpan({ balance = null, day = null, partial = false } = {}) {
  const src = balance?.active_source ?? null;
  const fresh = day?.device?.fresh || null;
  const half = ['awaiting_device', 'none', 'training_only'].includes(src);
  const deviceRest = balance?.resting_source === 'device';
  const restingWhole = !partial || !deviceRest || !!day?.device?.resting_projected;
  const watchSoFar = src === 'device' && partial && !fresh?.final;
  const short = !partial && !!fresh?.short && (src === 'device' || deviceRest);
  const at = fresh?.at || null;
  return { src, half, restingWhole, watchSoFar, short, at, netOk: !!balance?.known && !half && restingWhole };
}

/**
 * The day's burn when it can honestly be called the whole day — pure. Null
 * when only half of it is counted, when the resting figure is the watch's so
 * far, or when the watch's part is only as of its last send: "today's burn is
 * about 2,479 for the whole day" beside a target is false on every one.
 */
export function wholeDayBurn({ balance = null, day = null, partial = false } = {}) {
  if (!balance?.known) return null;
  const span = burnSpan({ balance, day, partial });
  return span.netOk && !span.watchSoFar && !span.short ? balance.calories_out : null;
}

/**
 * What goes with the net — pure. `show` false means no net is printed at all
 * and `why` says why in words a person reads; `tail` rides after a net that is
 * printed ("so far — …", or the short watch). `training` is the counted
 * training figure, so "resting only" is never said over a workout.
 */
export function netCaveat(span, { partial = false, training = 0 } = {}) {
  const counts = `resting${training > 0 ? ' and training' : ''}`;
  if (span.half) {
    return { show: false, why: span.src === 'awaiting_device'
      ? `the watch ${partial ? 'has not sent today' : 'sent nothing for this day'}, so only the ${counts} burn is counted and the real figure is higher`
      : `nothing is measuring the rest of the day, so only the ${counts} burn is counted and the real figure is higher` };
  }
  if (!span.restingWhole) {
    return { show: false, why: `the resting figure is only what your watch had counted${span.at ? ` by ${span.at}` : ' so far'}, not the whole day, so the real burn is higher` };
  }
  if (span.short) {
    return { show: true, tail: `— the watch's last send for this day was ${span.at || 'before midnight'}, so the evening is missing from the burn and the real net is further down than this` };
  }
  if (!partial) return { show: true, tail: '' };
  return { show: true, tail: span.watchSoFar
    ? `so far — resting is the whole day, the watch's part is as of ${span.at || 'its last send'}, and the food is only what is logged yet`
    : 'so far — the burn is the whole day, the food is only what is logged yet' };
}

// The equation reads as words a person says — "resting", not a column header.
function shortName(what) {
  if (/resting/i.test(what)) return 'resting';
  if (/training/i.test(what)) return 'training';
  return 'work/moving';
}

// EVERY CALORIE IN "OTHER", ACCOUNTED FOR.
//
// The founder, reading "2,473 resting + 953 active" on his phone: "they
// should tell you how much your burn was. It should be more specific — every
// calorie has to be accounted for." The 953 was the watch's day; the three
// hours he had logged came to more, and nothing on the reply said which had
// been taken or what the other came to. A figure that won an argument the
// reader never saw is a figure they stop believing.
//
// So the counted line is broken into its inputs: each logged shift, the
// watch's active energy (with the steps that came with it), the sedentary
// floor or the level projection when those are what filled the day — each
// marked counted or set aside, with the reason. They are inputs, not further
// lines: the larger of two figures wins here, and pretending both add up to
// the total is the lie this file exists to avoid.
function otherInputs(balance, a, day) {
  const money = v => n(v).toLocaleString();
  const steps = day?.device?.steps;
  // "For the whole day" was only true once the day was over AND the phone had
  // sent its last total. A figure the phone sent at 6:01pm is the day AS OF
  // 6:01pm, and the receipt says which.
  const fresh = day?.device?.fresh;
  const span = fresh && !fresh.final && fresh.at ? `as of ${fresh.at}` : 'for the whole day';
  const watchLabel = `your watch's active energy ${span}${steps ? ` (${money(steps)} steps)` : ''}`;
  const train = n(balance.training_burn);
  const inputs = [];

  const all = (a.entries || []).map(e => ({ what: e.summary, hours: e.hours, calories: e.kcal == null ? null : n(e.kcal), estimated: true }));
  // A shift with no figure yet competes with nothing: it is named, and why.
  const shifts = all.filter(s => s.calories != null);
  for (const s of all.filter(x => x.calories == null)) inputs.push({ ...s, counted: false, why: 'not priced yet — it needs a recent weigh-in' });

  switch (balance.active_source) {
    case 'logged_over_device':
      for (const s of shifts) inputs.push({ ...s, counted: true, why: 'priced from hours on task against a standard effort table' });
      inputs.push({
        what: watchLabel, calories: n(balance.device_active), measured: true, counted: false,
        why: `lower than the work you logged${train ? ` once the ${money(train)} of training inside it is taken out (${money(balance.device_less_training)})` : ''} — a wrist does not see carrying, so the logged figure is the one used. Not added together: that would count the same hours twice`,
      });
      break;
    case 'device':
      inputs.push({
        what: watchLabel, calories: n(balance.device_active), measured: true, counted: true,
        ...(train ? { why: `${money(train)} of it is the training counted above, leaving ${money(balance.device_less_training)} here` } : {}),
      });
      for (const s of shifts) inputs.push({ ...s, counted: false, why: `your watch counted more ${span === 'for the whole day' ? span : `by ${fresh.at}`}, so its figure is the one used; the two are not added — same hours` });
      break;
    case 'logged':
      for (const s of shifts) inputs.push({ ...s, counted: true, why: 'priced from hours on task against a standard effort table' });
      inputs.push({ what: 'the rest of the day at the sedentary floor', calories: n(balance.sedentary_floor), counted: true, why: 'the hours not logged as work, charged at the lowest activity multiplier' });
      if (train) inputs.push({ what: 'less the training counted above', calories: -train, counted: true });
      if (n(balance.level_projection) - train > n(balance.logged_work) + n(balance.sedentary_floor) - train) {
        inputs.push({ what: 'your activity level\'s projection', calories: n(balance.level_projection), counted: true, why: 'higher than the work plus the floor, so it stands — logging work never makes the burn go down' });
      }
      break;
    case 'activity_level':
      inputs.push({ what: 'projected from your activity level', calories: n(balance.level_projection), counted: true, why: 'nothing measured this — it is the same number all day' });
      if (train) inputs.push({ what: 'less the training counted above', calories: -train, counted: true });
      break;
    case 'awaiting_device':
      inputs.push({ what: watchLabel, calories: 0, counted: false, why: 'not sent today; nothing is projected in its place' });
      break;
    default:
      break;
  }
  return inputs;
}

/**
 * The OUT block as words, every input on its own line with what it is, how
 * much it came to, and whether it counted. Shared by the receipt's own read
 * and the whole-day read, so the two can never account for the burn
 * differently.
 */
export function outSay(out) {
  const money = v => n(v).toLocaleString();
  const lines = [];
  if (!out) {
    lines.push('OUT — not known yet (needs your height, weight and birth year)');
    return lines;
  }
  lines.push(`OUT — ${out.lines.map(l => `${money(l.calories)} ${shortName(l.what)}`).join(' + ')} = ${money(out.total)}`);
  for (const l of out.lines) {
    const tail = l.basis ? ` · ${l.basis}` : l.note && !(l.of || []).length ? ` · ${l.note}` : '';
    lines.push(`  ${l.what} — ${money(l.calories)}${tail}`);
    for (const o of l.of || []) {
      const how = o.hours ? `${o.hours}h on task` : o.minutes ? `${o.minutes} min` : o.km ? `${o.km} km` : null;
      const tag = o.counted === false ? 'set aside' : o.measured ? 'measured' : o.estimated || o.from === 'estimate' || o.from === 'distance' ? 'estimated' : o.from === 'device' ? 'watch' : null;
      // An input with no figure says so and is never printed as a zero.
      lines.push(o.calories == null
        ? `    ${o.what}${how ? ` (${how})` : ''} — ${o.why || 'no figure yet'}`
        : `    ${o.what}${how ? ` (${how})` : ''} — ${money(o.calories)}${tag ? `, ${tag}` : ''}${o.why ? ` — ${o.why}` : ''}`);
    }
    // The line's note only when the inputs have not already said it — a
    // reason stated twice reads as a system unsure of itself.
    if ((l.of || []).length && l.note && !(l.of || []).some(o => o.why)) lines.push(`    → ${l.note}`);
  }
  return lines;
}

function otherNote(balance, a) {
  switch (balance.active_source) {
    case 'logged':             return 'from the work you logged, plus the rest of the day at the sedentary floor';
    case 'logged_over_device': return 'from the work you logged — higher than your watch\'s figure, so this is the one counted';
    case 'device':             return (a?.entries?.length || a?.count) ? 'from your watch, which already includes the hours you were at work' : 'from your watch';
    case 'activity_level':     return 'projected from your activity level — nothing measured this, so it is the same number all day';
    case 'awaiting_device':    return 'nothing counted yet — your watch has not sent today and nothing is projected';
    case 'training_only':      return 'nothing is counting the rest of your day, so the real figure is higher';
    default:                   return 'nothing is counting your movement, so the real figure is higher and the deficit smaller than it looks';
  }
}

// The receipt as something a person can hear or read straight through. Composed
// here, like every other number in this server, so the model relays rather than
// arranges.
function receiptSay(inn, out, net, cav = { show: true, tail: '' }) {
  const lines = [];

  // Every item with all of its numbers, and the total in the same shape —
  // never a bare calorie figure. macroLine is the one renderer for a food
  // line, shared with the log confirmation and the whole-day read.
  lines.push(inn.items
    ? `IN — ${macroLine({ ...inn, calories: inn.total })}`
    : `IN — ${money(inn.total)} (nothing logged)`);
  for (const l of inn.lines) {
    lines.push(`  ${l.what} — ${macroLine(l)}`);
  }

  // The add-up is ON the total line — "my basal rate should be on there, plus
  // what I burnt". These are the same three counted figures as the lines
  // below, which the harness holds to sum exactly, so the equation can never
  // disagree with its own receipt. Every input under each line, with whether
  // it counted — outSay is the one renderer, shared with the whole-day read.
  lines.push(...outSay(out));
  if (!out) return lines.join('\n');

  // The subtraction, written out with its plus or minus — never a bare verdict
  // whose working the reader has to reconstruct.
  if (net == null) {
    lines.push(`NET — not worked out: ${cav.why}`);
    return lines.join('\n');
  }
  lines.push(`NET — ${money(inn.total)} in − ${money(out.total)} out = `
    + (net < 0 ? `${money(Math.abs(net))} down`
     : net > 0 ? `${money(net)} over`
     : 'level')
    + (cav.tail ? ` ${cav.tail}` : ''));
  return lines.join('\n');
}
