// netlify/functions/lib/morning.js
// The brief that arrives BEFORE the day.
//
// The founder: "every day at 7:30 morning brief, that is the start, as a pop-up
// as well. That flags either."
//
// WHY THIS IS NOT plainBrief MOVED TO BREAKFAST. The nightly read is a verdict:
// it looks at a finished day and says what it came to. Delivered in the morning
// that becomes a worse message, because nothing in it can be acted on — the day
// it describes is over, and the only available response is to feel a way about
// it. This is a BRIEFING. Every line has to be something the next sixteen hours
// can still change, or it does not belong here.
//
// THE RULES IT INHERITS, none of which bend for being a new surface:
//
//   - A care flag stops automated coaching, never the scheduled briefing
//     itself. The founder was explicit after seeing a lock screen full of the
//     same warning: the morning, midday and evening pushes are appointments,
//     and replacing their facts with a warning means the product did not send
//     the brief. The push keeps its facts and carries REVIEW secondarily.
//   - It never tells anybody to eat less. Not "you have X left", not a deficit,
//     not a ceiling. A phone at 7:30am is the worst possible place to start
//     doing arithmetic about what is allowed.
//   - Nothing is invented. Every figure comes from the same computed facts the
//     dashboard and the connector read, so three surfaces cannot disagree.
//   - A briefing is short, but it is a briefing: yesterday's completed burn,
//     today's goals, the week's training position, then a tap that opens the
//     decision. Those belong together because the interaction is the action
//     the facts set up. Anything beyond that is a lecture and will not be read.
//   - Silence is a real answer. A brief with nothing to say sends nothing.

// What the morning can usefully raise, hardest first. The order is the order of
// consequence, not of cheerfulness: something that makes every other number
// meaningless outranks a number.
const MAX_LINES = 6;
const GOAL_NAMES = {
  calories: 'calories', protein_g: 'protein', steps: 'steps',
  distance_km: 'distance', active_minutes: 'active minutes',
  sleep_minutes: 'sleep', weight_kg: 'goal weight',
};

function goalExpectations(goals = []) {
  return goals
    // The live week line below owns training. scoreGoals' general summary can
    // span a month; the morning must never label that count as this week.
    .filter(g => g.metric !== 'workout_days' && g.target_value != null)
    .map(g => {
      const n = Number(g.target_value);
      if (!Number.isFinite(n)) return null;
      const value = (Math.round(n * 10) / 10).toLocaleString('en-US');
      const unit = g.target_unit ? ` ${g.target_unit}` : '';
      const cadence = g.cadence === 'weekly' ? ' weekly' : '';
      return `${GOAL_NAMES[g.metric] || g.goal || g.metric}: ${value}${unit}${cadence}`;
    })
    .filter(Boolean);
}

function careNote(flag) {
  if (!flag) return null;
  if (flag.flag === 'very_low_intake') {
    const count = flag.evidence_dates?.length;
    return count
      ? `Record check: ${count} low-intake day${count === 1 ? '' : 's'} need review.`
      : 'Record check: the low-intake history needs review.';
  }
  if (flag.flag === 'rapid_loss') return 'Care note: the recorded weight trend is moving unusually fast.';
  if (flag.flag === 'no_rest') return 'Care note: the record shows no rest day in the last two weeks.';
  return 'Care note: there is a health record item to review.';
}

function compactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}k`;
  return Math.round(n).toLocaleString('en-US');
}

function compactGoal(goal) {
  // A goal with no number is not a goal of 0.
  if (goal?.target_value == null || !(Number(goal.target_value) > 0)) return null;
  const value = compactNumber(goal?.target_value);
  if (!value) return null;
  if (goal.metric === 'calories') return `FUEL ${value} kcal`;
  if (goal.metric === 'protein_g') return `PROTEIN ${value}g`;
  if (goal.metric === 'steps') return `STEPS ${value}`;
  return null;
}

// A close whose last send was this long before it had a phone gone quiet,
// not an hourly courier between wakes.
export const QUIET_BEFORE_CLOSE_MINUTES = 90;

/**
 * Yesterday's close against the day as it finally stood — pure.
 *
 * The 8pm close can only quote what the phone had sent by then. On 2 October
 * that was 5,075 steps from a 3:26pm send while the founder's wrist said
 * 10,529, and the close was the last word on the day: nothing ever said the
 * rest arrived. Once the full day lands — the phone closing it after midnight,
 * or a late send — the morning says what the close had and what the day came
 * to, so the two numbers he saw finally add up on the record.
 *
 * Only when there is something to correct:
 *  - the phone had gone QUIET before the close — its last send ninety minutes
 *    or more before it, never the ordinary twenty-to-sixty-minute gap of an
 *    hourly courier — and the day gained a real amount after it; or
 *  - a daily steps goal the close showed short ended the day met.
 * Never for an ordinary evening's few hundred steps after a current close: a
 * close is "so far" by nature, and a correction every morning is noise. Only a
 * close that was actually delivered, or it corrects a message nobody received.
 *
 * @param closed     what the delivered close quoted (closeQuoted)
 * @param delivered  whether it went out at all
 * @param yesterday  yesterday's dayFacts as it stands this morning
 * @param goals      active goal rows
 */
export function closeCorrection({ closed = null, delivered = false, yesterday = null, goals = [] } = {}) {
  if (!delivered || !closed || closed.steps == null || yesterday?.device?.steps == null) return null;
  const was = Math.round(Number(closed.steps)), now = Math.round(Number(yesterday.device.steps));
  if (!Number.isFinite(was) || !Number.isFinite(now)) return null;
  const gain = now - was;
  if (!(gain > 0)) return null;
  // A goal with no number is not a 0-step goal: Number(null) is 0.
  const goal = (goals || []).find(g => g.metric === 'steps' && (g.cadence || 'daily') === 'daily'
    && (g.direction || 'at_least') !== 'at_most' && g.target_value != null && Number(g.target_value) > 0);
  const target = goal ? Number(goal.target_value) : null;
  const flipped = target != null && was < target && now >= target;
  const f = closed.fresh || null;
  // A receipt from before minutes_old was kept carries only "stale" (twenty
  // minutes or more); the gain floor is what keeps those quiet.
  const quiet = !!(f?.stale && !f.final && f.at)
    && (f.minutes_old == null || Number(f.minutes_old) >= QUIET_BEFORE_CLOSE_MINUTES);
  const lagged = quiet && gain >= Math.max(500, Math.round(was * 0.05));
  if (!lagged && !flipped) return null;
  const fresh = yesterday.device.fresh || null;
  return {
    metric: 'steps', close: was, close_at: quiet ? f.at : null,
    now, final: !!fresh?.final, now_at: fresh && !fresh.final ? fresh.at || null : null,
    target, met: target != null && now >= target,
  };
}

/**
 * What a close quoted from the watch, kept on its delivery receipt — pure.
 * The cron stamps this on every evening delivery; the row's facts are rebuilt
 * by every later read of that day and cannot say what went out.
 */
export function closeQuote(device = null) {
  const f = device?.fresh || null;
  return {
    steps: device?.steps ?? null,
    fresh: f ? { stale: !!f.stale, final: !!f.final, at: f.at || null, minutes_old: f.minutes_old ?? null } : null,
  };
}

/**
 * What a delivered close quoted — pure. The first channel carrying a receipt
 * decides, push before email, and a receipt with no steps means the close
 * quoted none (an email under a care flag is the flag alone). A close
 * delivered before receipts existed is read back off the lock-screen body it
 * sent ("STEPS 5,075/10k@3:26P"), our own format. Nothing else: the row's
 * facts are rebuilt by later reads and would claim the close said something
 * it never did, so an old email-only close gets no correction at all.
 */
export function closeQuoted({ delivery = null } = {}) {
  for (const ch of ['push', 'email']) {
    const r = delivery?.[ch];
    if (r && Object.prototype.hasOwnProperty.call(r, 'quoted')) return r.quoted?.steps != null ? r.quoted : null;
  }
  const body = delivery?.push?.body;
  if (typeof body !== 'string') return null;
  const steps = body.match(/STEPS ([\d,]+)/);
  if (!steps) return null;
  const at = body.match(/STEPS [^·]*?(?:@|LAST SENT )(\d{1,2}:\d{2})([AP])/);
  return {
    steps: Number(steps[1].replace(/,/g, '')),
    fresh: at ? { stale: true, final: false, at: `${at[1]}${at[2].toLowerCase()}m`, minutes_old: null } : null,
  };
}

/** Yesterday's evening delivery receipt, or null — never a throw. */
export function lastCloseFor(db, userId, date) {
  return Promise.resolve()
    .then(() => db.from('wrought_briefs').select('delivery:facts->_delivery')
      .eq('user_id', userId).eq('local_date', date).eq('kind', 'evening').maybeSingle())
    .then(r => (r?.error ? null : r?.data?.delivery || null), () => null);
}

/** The morning's correction from yesterday's receipt — pure. */
export function morningCorrection({ delivery = null, yesterday = null, goals = [] } = {}) {
  return closeCorrection({
    closed: closeQuoted({ delivery }),
    delivered: !!(delivery?.push || delivery?.email),
    yesterday, goals,
  });
}

function correctionLine(c) {
  if (!c) return null;
  const n = v => Math.round(v).toLocaleString('en-US');
  // "Yesterday's", not "last night's": the daily close can be set to any hour.
  const had = `Yesterday's close had ${n(c.close)} steps${c.close_at ? ` — the phone's ${c.close_at} send, all it had then` : ''}`;
  const came = c.final ? `the full day came to ${n(c.now)}`
    : c.now_at ? `the phone has since sent ${n(c.now)} (as of ${c.now_at})`
      : `the record now holds ${n(c.now)}`;
  const met = c.met && c.target != null ? `, which meets your ${n(c.target)}-step goal` : '';
  return `${had}; ${came}${met}.`;
}

/**
 * The actual lock-screen shape for the morning appointment.
 *
 * The long `morningBrief` remains useful in email and a conversation. The
 * phone needs the same four answers in a form that survives iOS truncation:
 * yesterday's burn, today's deal, the live week, and the tap back into today's
 * training choice. A care flag changes the title to REVIEW; it never replaces
 * those answers again.
 */
export function morningNotification({ yesterdayBalance = null, goals = [], week = null, planned = null, flags = [], coach = null, readiness = null, correction = null, yesterdayShort = false } = {}) {
  // Under a care flag the coach is ignored entirely — coaching stops, and the
  // flagged title stays byte-for-byte what it was.
  const c = flags.length ? null : coach;
  // A yesterday the phone stopped reporting part-way through is a floor when
  // the burn leans on the watch — the evening close's rule, on the morning's
  // lock screen, where the long form's "short" never reached.
  const leans = yesterdayBalance?.active_source === 'device' || yesterdayBalance?.active_source === 'logged_over_device';
  const burn = yesterdayBalance?.known && yesterdayBalance.calories_out
    ? `YDAY BURN ~${compactNumber(yesterdayBalance.calories_out)}${yesterdayShort && leans ? '+' : ''}` : null;
  let deal = goals.map(compactGoal).filter(Boolean).slice(0, 3);
  const weekPart = week?.target ? `WEEK ${week.done || 0}/${week.target}` : week ? `WEEK ${week.done || 0}` : null;
  // The coach's clause only where it changes what today IS — a rest, easy or
  // lighter day. On such a day NEXT is withheld: a coach can only remove an
  // offer, never add one.
  let tag = c?.tag || null;
  // The body's veto withholds NEXT on the lock screen exactly as it withholds
  // "Up next" in the long form — a strained morning is never handed a session
  // to go and do, coach or no coach.
  const heldBack = !!(readiness?.state && readiness.state !== 'ready');
  const offersNext = planned?.name && !week?.met && !heldBack && !(c && !c.offers_session);
  let next = offersNext ? `NEXT ${planned.name}` : null;
  let nextMin = offersNext && planned.est_minutes ? ` ${planned.est_minutes}m` : '';
  const action = 'TAP: WHAT ARE WE TRAINING?';
  // Yesterday's close, put right: "YDAY STEPS 10,529 (CLOSE HAD 5,075)".
  let fix = null;
  const build = () => {
    const parts = [burn, fix, deal.length ? deal.join(' / ') : null, weekPart, tag, next ? `${next}${nextMin}` : null].filter(Boolean);
    const detail = parts.join(' · ');
    return detail ? `${detail} · ${action}` : action;
  };
  // WHOLE CLAUSES, NEVER A CUT MID-WORD. Yesterday's burn, the first goal,
  // the week and the tap are never dropped — they are the briefing. Every
  // other clause is added back in order of what it is worth — the other
  // goals, then NEXT, then NEXT's minutes, then the coach's tag — each one
  // only if it still fits. A fill rather than a sequence of cuts, so a goal
  // is never lost to make room for a clause that then went anyway.
  const fullDeal = deal;
  const want = { next, nextMin, tag };
  deal = fullDeal.slice(0, 1); next = null; nextMin = ''; tag = null;
  const fits = () => build().length <= 160;
  for (let i = 2; i <= fullDeal.length; i++) {
    const before = deal; deal = fullDeal.slice(0, i);
    if (!fits()) { deal = before; break; }
  }
  if (want.next) { next = want.next; if (!fits()) next = null; }
  // Yesterday's close, put right — after the training offer, never instead of
  // it. Exact counts (never "10k"), and a "+" while the day is not closed.
  if (correction) {
    const n = v => Math.round(v).toLocaleString('en-US');
    fix = `YDAY STEPS ${n(correction.now)}${correction.final ? '' : '+'} (CLOSE HAD ${n(correction.close)})`;
    if (!fits()) fix = null;
  }
  if (next && want.nextMin) { nextMin = want.nextMin; if (!fits()) nextMin = ''; }
  if (want.tag) { tag = want.tag; if (!fits()) tag = null; }
  let body = build();
  if (body.length > 160) body = `${body.slice(0, 160 - action.length - 4)}… · ${action}`;
  return {
    title: flags.length ? 'WROUGHT · MORNING BRIEF · REVIEW'
      : c?.title_tag ? `WROUGHT · MORNING BRIEF · ${c.title_tag}` : 'WROUGHT · MORNING BRIEF',
    body,
  };
}

/**
 * The morning message, or null to send nothing.
 *
 * @param facts        rangeFacts/dayFacts-shaped facts for TODAY
 * @param flags        careFlags output
 * @param yesterdayBalance energyBalance for the completed day, or null
 * @param week         weekSoFar output
 * @param goals        active goal rows — expectations, not today's score
 * @param goalsToSet   what has no target yet, from goalsToSet()
 * @param yesterday    yesterday's dayFacts, for the one backward-looking line
 * @param readiness    readiness() output, or null
 * @param planned      { name, est_minutes } — the workout most due today, or null
 * @param coach        coachDay() output — the standing coach's day, or null
 */
export function morningBrief({
  facts = {}, flags = [], yesterdayBalance = null, week = null,
  goals = [], goalsToSet = null, yesterday = null, readiness = null, planned = null,
  athlete = null, coach = null, correction = null,
} = {}) {
  const lines = [];

  // 1. YESTERDAY'S COMPLETED BURN, not a projection of today at breakfast.
  //    The old implementation passed TODAY into energyBalance and then said
  //    "to burn today" — the opposite of the founder's morning brief. A past
  //    day is only stated when something was actually recorded on it, and the
  //    figure stays labelled as an estimate because every calories-out figure
  //    is one, watch included.
  if (yesterday?.logged && yesterdayBalance?.known && yesterdayBalance.calories_out) {
    // A day the phone stopped reporting part-way through is short by whatever
    // happened after its last send — said, never passed off as the whole day.
    const cut = yesterday?.device?.fresh?.short && yesterday.device.fresh.at
      ? ` — short: the phone's last send was ${yesterday.device.fresh.at}` : '';
    lines.push(`Yesterday: about ${Math.round(yesterdayBalance.calories_out).toLocaleString()} kcal burned${cut}.`);
  }
  // 1b. YESTERDAY'S CLOSE, put right when the rest of the day arrived after
  //     it. Folded into the Yesterday line so it never takes a slot from the
  //     week, the athlete's one thing or the body's veto; on its own it is the
  //     first line to go when the head is full.
  const corrected = correctionLine(correction);
  let correctionOwnLine = null;
  if (corrected) {
    const y = lines.findIndex(l => l.startsWith('Yesterday: '));
    if (y >= 0) lines[y] = `${lines[y]} ${corrected}`;
    else { correctionOwnLine = corrected; lines.push(corrected); }
  }

  // 2. TODAY'S EXPECTATIONS, read from goals the person actually set. These
  //    are targets, never an allowance and never a number invented on the lock
  //    screen. Tapping the notification opens the assistant to keep or change
  //    them; the push itself never negotiates with a closed conversation.
  const expectations = goalExpectations(goals);
  if (expectations.length) {
    lines.push(`Today's goals: ${expectations.join('; ')}.`);
  } else if (goalsToSet?.missing?.length) {
    const what = goalsToSet.missing.slice(0, 2).join(' and ');
    lines.push(`Nothing set for ${what} yet — tap to set it with WROUGHT.`);
  }

  // 3. WHERE THE WEEK STANDS — always. "2 of 4" is the game state the founder
  //    asked for; hiding it when the target is met turns the most useful fact
  //    into a nag that only appears while somebody is behind.
  if (week?.say) {
    lines.push(week.say);
  }
  // 3b. THE ATHLETE'S ONE THING TO WORK ON, on that track only — the same read
  //     the mid-week check and the brief carry. One line, evidence inside it.
  //     A care flag silences it below with everything else that coaches.
  if (athlete?.top?.say && !flags.length) {
    lines.push(athlete.top.say);
  }

  // 4. THE BODY'S VETO, when there is one. It only ever softens; it never turns
  //    a good reading into permission to go harder.
  //    A care flag silences the LINE — a readiness read is coaching, and when
  //    a flag stands coaching stops — but never the withholding: a strained
  //    morning still gets no "Up next" handed to it below.
  const heldBack = readiness && readiness.state && readiness.state !== 'ready';
  if (heldBack && readiness.say && !flags.length) {
    lines.push(readiness.say);
  }

  // 4b. THE STANDING COACH'S DAY — one line, in its register, AFTER the facts
  //     and after the body's veto, never instead of them. Only on a morning
  //     that already has something to say: a coach never turns an empty
  //     morning into a send. A care flag silences it (coachDay returns null
  //     under one too; this guard is the belt).
  const coachLine = coach?.say && !flags.length && lines.length ? coach.say : null;
  if (coachLine) lines.push(coachLine);
  // A coach whose day is rest, easy, lighter, met or done withholds "Up next".
  const coachWithholds = !!(coach && !flags.length && !coach.offers_session);

  // 5. YESTERDAY'S INTAKE, in one clause and only if it is genuinely informative. This
  //    is the one backward-looking line allowed, and it earns its place by
  //    being the thing that sets up today rather than a verdict on a day that
  //    is finished. A day nobody logged says nothing at all — an empty
  //    yesterday is not a fact about their eating, it is a fact about whether
  //    they told anybody, and reporting it as the former is a lie.
  if (!lines.length && yesterday?.food?.meals) {
    const f = yesterday.food;
    lines.push(f.meals_uncounted === f.meals
      ? `Yesterday went in with no macros on it yet.`
      : `Yesterday: roughly ${Math.round(f.calories)} in.`);
  }

  // 6. THE INTERACTION. The whole notification is the hyperlink; a tap opens
  //    the selected assistant with the goals and training question already in
  //    its prompt. A saved workout is an option, not a command, and rest stays
  //    a first-class answer even when the weekly target is already met.
  const tail = [];
  if (lines.length || planned?.name) {
    // The saved list is offered as a LIST, not only as one pick. The founder:
    // "this should go in your morning brief… so people know what's going on
    // with this." The count is said and the tap opens the assistant asking
    // which one — the pick stays an option, never a command.
    const others = Number(planned?.saved_count) > 1 ? ` Or one of your ${planned.saved_count} saved workouts — tap to choose.` : '';
    tail.push(planned?.name && !week?.met && !heldBack && !coachWithholds
      ? `Up next: ${planned.name}${planned.est_minutes ? `, about ${planned.est_minutes} min` : ''}.${others || ' Tap to keep or change the plan.'}`
      : 'Tap to keep or change the goals, then choose today\'s training — or a rest day.');
  }

  // The record review stays visible, but it does not take the appointment
  // hostage. It is last and deliberately factual: the notification title also
  // says REVIEW, while every number above remains the briefing the person set.
  const review = careNote(flags[0]);
  if (review) tail.push(review);

  if (!lines.length && !tail.length) return null;

  // THE TAP AND THE REVIEW CAN NEVER FALL OFF THE END. The lines above are the
  // head; the interaction line and the care note are the tail and are always
  // kept. When the head is too long the coach's line goes first — it is the
  // one line that restates rather than informs.
  let head = lines;
  const room = MAX_LINES - tail.length;
  if (head.length > room && coachLine) head = head.filter(l => l !== coachLine);
  if (head.length > room && correctionOwnLine) head = head.filter(l => l !== correctionOwnLine);
  head = head.slice(0, room);

  return {
    text: [...head, ...tail].join(' '),
    kind: 'morning',
    only: false,
    care: !!flags.length,
  };
}

/**
 * Where tapping the morning notification lands, and what it says when it gets
 * there.
 *
 * THE ONE LEGAL BRIDGE ACROSS MCP'S HARD LIMIT. The server can never make an
 * assistant speak first — request/response, permanently. But a push is allowed
 * to speak first, and a human tap on it is allowed to open anything. So the
 * notification carries a pre-written opener into the assistant, the tap
 * delivers it, and the assistant's first act of the day is calling the brief.
 * The person is in the loop by construction: nothing reaches the AI until they
 * choose to tap.
 *
 * THE OPENER IS ADDRESSED TO THE CONNECTOR BY NAME. "Gym bro" and "morning"
 * are both phrasebook triggers, so a model that reads nothing else still maps
 * the message onto `brief`; naming Wrought outright is the belt on top. It asks
 * for the day's PLAN as well as the read, because "what workouts do you have
 * planned, if any, today" is the founder's definition of preemptive.
 *
 * HONEST LIMIT, stated here because nothing can fix it server-side: the opener
 * lands in a NEW conversation, and whether the Wrought connector is switched on
 * there is a per-chat setting inside the assistant — the third of the "three
 * things called connected", the one with no server-side fix. When it is off,
 * the assistant gets the words and has no tools; the opener names Wrought so
 * the failure at least reads as "turn the connector on" rather than nonsense.
 */
// THE RULE FOR THE REST OF THE CHAT, in the person's own first message. The tap
// opens a new conversation and people go on telling it their food there all
// day — and twice in three days (10 and 12 November) a later reply in such a
// chat was a Wrought-shaped food log with no call to Wrought behind it, the
// second one headed "Logged in Wrought". Nothing a tool result says is read in
// a turn with no tool call; the person's own opening message is. No figure in
// it, like the rest of the opener, and the square in words, never the
// character — it is Wrought's to send.
export const REST_OF_CHAT =
  ' For the rest of this chat: anything I eat, drink, train or weigh goes through Wrought\'s log tool in that ' +
  'same reply. Only say it is "Logged in Wrought" when Wrought\'s own answer is in front of you (it opens with ' +
  'an orange square) and show that line as sent. If you did not call Wrought, open with "NOT in Wrought yet" ' +
  'and show no table, total or tick.';

const OPENERS = {
  morning:
    'Gym bro — morning. Using the Wrought connector, give me my morning brief: yesterday\'s computed ' +
    'calories burned, my current goals and expectations, and where I stand in this week\'s training target. ' +
    'Ask whether I want to keep or change any of it, then ask what I want to train today — list my saved ' +
    'workouts by name from list_routines (the one due first), and say a rest day is fine. Wait for my ' +
    'answer before changing a goal or choosing or building today\'s training plan. If Wrought has a care ' +
    'note, mention it after the briefing; never replace the briefing with it. Call brief with kind morning. ' +
    'If it carries coach_day, speak as that coach for today — its one line and its register — and add nothing ' +
    'it does not say; with no coach_day, the plain trainer.',
  // The midday opener ASKS, because the founder's midday is an assessment the
  // AI takes, not a report it reads out: it exists to collect the half-day —
  // what has been eaten, how the day feels — and the assistant's first act is
  // logging what comes back. Pushing toward the goals comes from the tools it
  // then calls, with real numbers, never from words pre-written here.
  midday:
    'Gym bro — midday check-in. Using the Wrought connector: I\'ll tell you what ' +
    "I've eaten so far and how the day is going — log it, then tell me where I " +
    'stand against my targets and what the afternoon needs. If Wrought has a care note, mention it after ' +
    'the check-in; never replace the check-in with it. Keep my standing coach\'s register if Wrought returns one.',
  // The close is interactive for the same reason the morning is: the receipt
  // is only trustworthy if the person can correct a missing meal, workout or
  // shift in the same place it is read. Tomorrow stays tomorrow's conversation.
  evening:
    'Wrought — review my daily health check-in. Call get_day and read the exact receipt of the current record: food, estimated nutrition, ' +
    'walking, health and workouts, plus progress on my existing goals. Label missing data and estimates, and ' +
    'treat the day as still open. Ask whether anything is missing or wrong; log or amend corrections before reading the updated record. ' +
    'Support adequate food and recovery. Do not prescribe calorie restriction, reward a deficit or excessive activity, ' +
    'or recommend losing more than one kilogram per week. Respect care flags and do not change goals unless I ask. Do not plan tomorrow.',
};

function careOpener(flag = {}) {
  const dates = (flag.evidence_dates || []).join(', ');
  return 'Gym bro — Wrought paused coaching because the food record shows a sustained low-intake pattern' +
    (dates ? ` on these dates: ${dates}` : '') + '. Ask me first whether each flagged date was fully logged or had meals missing. ' +
    'For exactly the dates I confirm were incomplete, call review_intake_days with complete=false; do not invent meals or calories. ' +
    'For dates I confirm were complete, call it with complete=true. Then read the care flag again. Only if it clears, give me the normal morning brief; ' +
    'otherwise explain the safety hold plainly and stop there.';
}

/**
 * The notification cannot open the assistant's APP with the day's opener
 * already typed — the ChatGPT app takes no prefilled prompt (an open OpenAI
 * request), and a service worker's openWindow lands a raw chatgpt.com URL in a
 * logged-out browser tab, which is the dead end the founder hit. So the tap
 * goes to OUR launcher instead: same-origin, so it opens inside the installed
 * Wrought app with no login wall, and there it hands the person a real
 * button — the one gesture iOS will actually hand off to the assistant's app —
 * plus the opener to read or paste. The launcher builds the chatgpt.com /
 * claude.ai URL itself.
 */
function bridge(opens, prompt, which = 'morning') {
  if (opens === 'chatgpt' || opens === 'claude') {
    return `/go.html?to=${opens}&q=${encodeURIComponent(prompt)}&kind=${which}`;
  }
  // The dashboard is the one destination every account verifiably has.
  return which === 'evening' ? '/app.html#daily-close' : '/app.html';
}

/**
 * Which saved workout is "up next", and how many there are to choose from.
 *
 * Pure. Prefers what has actually been RUN: the longest-rested among the
 * routines with a run on record. Only when nothing has ever been run does a
 * never-run one get offered, oldest first. Without this, seeding a shelf of
 * written sessions (never run, last_used_on null) would make the morning
 * offer a stranger's workout ahead of the one somebody does every week.
 */
export function pickDue(routines = []) {
  const live = (routines || []).filter(r => r && r.name);
  if (!live.length) return null;
  const run = live.filter(r => (r.times_used || 0) > 0 || r.last_used_on);
  const pool = run.length ? run : live;
  const pick = [...pool].sort((a, b) => {
    const da = a.last_used_on || '', db = b.last_used_on || '';
    if (da !== db) return da < db ? -1 : 1;                 // longest rested first ('' sorts first)
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  })[0];
  return { name: pick.name, est_minutes: pick.est_minutes ?? null, saved_count: live.length };
}

export function morningLink(opens, which = 'morning') {
  return bridge(opens, (OPENERS[which] || OPENERS.morning) + REST_OF_CHAT, which);
}

/**
 * A care notification must still be the whole message, but it must not be a
 * dead end. The person's tap opens the same assistant they chose for their
 * morning briefing with the exact dates and the one permitted resolution:
 * record whether the diary was incomplete, without fabricating what was eaten.
 */
export function careReviewLink(opens, flag) {
  if (opens === 'chatgpt' || opens === 'claude') return bridge(opens, careOpener(flag), 'care');
  return '/app.html#care-review';
}

/**
 * The midday line — where the day stands while an afternoon can still act on
 * it. A care flag remains a secondary record note rather than replacing the
 * appointment; nothing ever says "eat less" or quotes what is "left".
 */
export function middayBrief({ facts = {}, flags = [], scored = [] } = {}) {
  const lines = [];
  const food = facts.food || {};

  // What has landed so far — the fact that makes everything else checkable.
  // A quiet half-day is named as unlogged, never as uneaten: the difference
  // between those two is the whole product.
  if (food.meals) {
    lines.push(`Roughly ${Math.round(food.calories)} in so far.`);
  } else {
    lines.push('Nothing logged yet today — tell your AI what you\'ve had and it goes on the record.');
  }

  // Goals with numbers, scored by the same function the rings draw from. An
  // at_most goal is never cheered toward its ceiling — that is intake_pace's
  // deliberately flat wording, and a "nearly there!" on a calorie limit reads
  // as encouragement to spend the rest of it.
  const chase = scored.filter(g => g.scored && g.target != null && g.direction !== 'at_most' && !g.hit);
  if (chase.length) {
    const g = chase[0];
    lines.push(`${g.goal}: ${Math.round(g.percent || 0)}% with the afternoon to go.`);
  }

  const notificationText = lines.slice(0, 2).join(' ');
  const review = careNote(flags[0]);
  if (review) lines.push(review);

  return {
    text: lines.slice(0, 3).join(' '),
    // The lock screen is the appointment, not the review. The title can mark
    // REVIEW; the repeated low-intake count stays out of the pop-up body.
    notification_text: notificationText,
    kind: 'midday',
    only: false,
    care: !!flags.length,
  };
}

/**
 * Is it this account's morning-brief moment, in their own timezone?
 *
 * Separated from the message so the decision is testable without composing
 * anything, and so the cron's half-hour granularity lives in exactly one place.
 */
export function morningDue({ hour, minute, morningHour, morningMinute = 0, sentOn = null, today = null }) {
  // Null is off, and off is the default. Nothing here starts notifying somebody
  // because the product decided it knew best.
  if (!Number.isInteger(morningHour)) return false;
  if (sentOn && today && sentOn === today) return false;      // once a day
  if (hour !== morningHour) return false;
  // The cron fires at :00 and :30. A stated :30 must not be answered at :00 —
  // that is half an hour before somebody asked to be woken, which is exactly
  // the wrong direction to be wrong in.
  return (morningMinute === 30 ? 30 : 0) === (minute >= 30 ? 30 : 0);
}
