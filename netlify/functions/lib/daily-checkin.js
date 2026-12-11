// A scheduled snapshot, independent of any model or open chat.
// We never turn an incomplete diary into a deficit or a prescription.
const number = n => n != null && Number.isFinite(Number(n)) ? Number(n) : null;
const fmt = n => Math.round(n).toLocaleString('en-US');

export function dailyHealthCheckin({ facts = {}, flags = [], profile = {} } = {}) {
  const food = facts.food || {}, device = facts.device || {}, training = facts.training || {};
  const meals = number(food.meals) || 0;
  const counted = meals > (number(food.meals_uncounted) || 0);
  const intake = counted ? number(food.calories) : null;
  const low = intake != null && intake < (String(profile.sex).toLowerCase() === 'male' ? 1500 : 1200);
  const review = flags.length > 0 || low;
  const lines = [], parts = [];
  if (number(device.steps) != null) {
    const steps = device.steps;
    const goal = (facts.goals || []).find(g => g.metric === 'steps' && g.scored && number(g.target) > 0);
    const stepText = fmt(steps) + (goal ? '/' + fmt(goal.target) : '');
    lines.push('Steps recorded: ' + stepText + (device.fresh?.at ? ' as of ' + device.fresh.at : '') + '.');
    parts.push('STEPS ' + stepText + (device.fresh?.stale ? ' (partial)' : ''));
  } else lines.push('Steps not synced yet.');
  if (number(device.distance_km) != null) lines.push('Walking/running distance recorded: ' + Number(device.distance_km).toFixed(1) + ' km.');
  if (number(device.active_minutes) != null) lines.push('Active time recorded: ' + fmt(device.active_minutes) + ' min.');
  if (number(device.sleep_minutes) != null) lines.push('Sleep recorded: ' + fmt(device.sleep_minutes) + ' min.');
  if (training.sessions) {
    lines.push(fmt(training.sessions) + ' workout(s)' + (training.minutes ? ', ' + fmt(training.minutes) + ' min' : '') + '.');
    parts.push('WORKOUTS ' + fmt(training.sessions));
  } else lines.push('No workout logged; a rest day is fine.');
  if (facts.training_week?.target != null) {
    const week = fmt(facts.training_week.done || 0) + '/' + fmt(facts.training_week.target);
    lines.push('Training week: ' + week + ' sessions.');
    parts.push('WEEK ' + week);
  }
  if (review) {
    lines.push('Review your food record and make sure you have had enough to eat. If low intake is persistent, speak with a healthcare professional.');
    parts.unshift('FOOD REVIEW');
  } else if (intake != null) {
    lines.push('Food recorded so far: ' + (food.estimated ? 'estimated ' : '') + fmt(intake) + ' kcal' + (food.meals_uncounted ? ' (some entries uncounted)' : '') + '.');
    const macros = [['Protein', food.protein_g], ['Carbs', food.carbs_g], ['Fat', food.fat_g]]
      .filter(([,v]) => number(v) != null).map(([k,v]) => k + ' ' + fmt(v) + ' g');
    if (macros.length) lines.push('Logged macros: ' + macros.join(', ') + '.');
    parts.push('FOOD ' + (food.estimated ? '~' : '') + fmt(intake) + ' kcal');
    // Only recorded wearable energy, not a projected full-day burn beside a partial intake.
    if (number(device.recorded_energy?.total_calories) != null)
      lines.push('Wearable estimated energy through last sync: ' + fmt(device.recorded_energy.total_calories) + ' kcal.');
  } else {
    lines.push(meals ? 'Food entries still need nutrition details.' : 'No food entries recorded yet (not evidence of no food).');
    parts.push('FOOD LOG INCOMPLETE');
  }
  lines.push('The day is still open. Add any missing food or activity later; the current record will update.');
  // Keep a lock-screen-sized message with a complete closing instruction.
  const suffix = ' · Log more anytime';
  const kept = [];
  for (const part of parts) if ([...kept, part].join(' · ').length + suffix.length <= 160) kept.push(part);
  return { text: lines.join(' '), notification: kept.join(' · ') + suffix, review };
}
