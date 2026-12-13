// Assistant-mediated Health import. The host reads its connected Health source;
// Wrought receives only an explicitly authorized, de-duplicated daily snapshot.
// No provider credentials, arbitrary user IDs, raw clinical data or invented
// readings are accepted here.
export const HOST_HEALTH_SOURCE = 'chatgpt_health';
const CORE = new Set(['steps','active_calories','resting_calories']);
const EXTRA = {distance_km:[250,'km'],active_minutes:[1440,'min'],stand_minutes:[1440,'min'],
  flights:[2000,'count'],sleep_minutes:[1440,'min']};
const MARKERS = {vo2max:[100,'ml/kg/min'],resting_hr:[250,'bpm'],hrv:[1000,'ms'],
  walking_hr:[250,'bpm'],hr_recovery:[250,'bpm'],six_min_walk:[2000,'m']};
const TOTALS = new Set([...CORE,...Object.keys(EXTRA)]);
const LIMITS = {steps: 200000, active_calories: 20000, resting_calories: 12000};
const localDate = (at, zone) => new Intl.DateTimeFormat('en-CA', {
  timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit'
}).format(at);

export function healthSnapshotRows(args, userId, zone, now = new Date()) {
  const fail = error => ({error, say:
    error === 'explicit_import_authorization_required'
      ? 'No Health data was saved. Explicit permission to import this snapshot is required.'
      : 'No Health data was saved. The snapshot has missing or invalid dates, times or readings (' + error + '). Check the source and retry.'
  });
  if (!userId || args?.authorized !== true) return fail('explicit_import_authorization_required');
  const date = args.date;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail('invalid_date');
  const parsed = new Date(date+'T00:00:00Z');
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0,10) !== date) return fail('invalid_date');
  if (typeof args.as_of !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(args.as_of)) return fail('invalid_as_of');
  const asOf = new Date(args.as_of);
  if (!Number.isFinite(+asOf) || +asOf > +now + 60000) return fail('invalid_as_of');
  let captureDay;
  try {
    captureDay = localDate(asOf, zone);
    // Require the host's actual aggregation window to match the user's day.
    if (typeof args.window_start !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(args.window_start)) return fail('invalid_window_start');
    const start = new Date(args.window_start);
    if (!Number.isFinite(+start) || localDate(start,zone) !== date ||
      new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(start) !== '00:00' ||
      start.getUTCSeconds() !== 0 || start.getUTCMilliseconds() !== 0 || +start > +asOf) return fail('day_timezone_mismatch');
  } catch { return fail('day_timezone_mismatch'); }
  if (date > captureDay || (args.final === true && date >= captureDay)) return fail('day_not_closed');
  if (date < captureDay && args.final !== true) return fail('historical_day_requires_closed_window');
  const rows = [];
  for (const metric of CORE) {
    const value = args[metric];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > LIMITS[metric] ||
      (metric === 'steps' && !Number.isInteger(value))) return fail('invalid_or_missing_'+metric);
    rows.push({user_id:userId, source:HOST_HEALTH_SOURCE, metric, value,
      unit:metric==='steps'?'count':'kcal', measured_at:asOf.toISOString(),
      local_date:date, source_ref:args.final === true?'day_final':'day_total'});
  }
  // Optional observations are never filled in. Daily sums must be deduplicated
  // upstream, while sparse measurements retain their actual timestamp/date.
  for (const [metric,[limit,unit]] of Object.entries(EXTRA)) {
    if (args[metric] == null) continue;
    const value=args[metric];
    if (typeof value!=='number' || !Number.isFinite(value) || value<0 || value>limit ||
      (metric==='flights' && !Number.isInteger(value))) return fail('invalid_'+metric);
    rows.push({user_id:userId,source:HOST_HEALTH_SOURCE,metric,value,unit,
      measured_at:asOf.toISOString(),local_date:date,source_ref:args.final===true?'day_final':'day_total'});
  }
  if (args.observations != null && (!Array.isArray(args.observations)||args.observations.length>30))
    return fail('invalid_observations');
  for(const o of args.observations||[]) {
    if (!o || !Object.hasOwn(MARKERS,o.metric)) return fail('invalid_observation_metric');
    const [limit,unit]=MARKERS[o.metric];
    if(typeof o.value!=='number'||!Number.isFinite(o.value)||o.value<=0||o.value>limit)
      return fail('invalid_observation_value');
    if(typeof o.measured_at!=='string'||!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(o.measured_at))
      return fail('invalid_observation_timestamp');
    const at=new Date(o.measured_at);
    if(!Number.isFinite(+at)||+at>+asOf||+asOf- +at>90*86400000)
      return fail('invalid_observation_timestamp');
    const measuredDate=localDate(at,zone);
    if(measuredDate>date) return fail('observation_after_report_date');
    rows.push({user_id:userId,source:HOST_HEALTH_SOURCE,metric:o.metric,value:o.value,unit,
      measured_at:at.toISOString(),local_date:measuredDate,source_ref:'host_reading'});
  }
  // PostgreSQL conflict targets cannot update the same row twice in one batch.
  return {rows:[...new Map(rows.map(r=>[[r.metric,r.measured_at].join('|'),r])).values()]};

}

// A daily aggregate is one claim about a day, never an extra pile of activity.
// Keep legacy incremental rows unchanged unless a host aggregate competes.
// With competing aggregates, a final row beats an unfinished one; otherwise
// newest observation/receipt wins. Replayed older host snapshots cannot win.
export function reconcileHealthTotals(rows = []) {
  const groups = new Map(), output = [];
  for (const row of rows) {
    if (!TOTALS.has(row.metric)) { output.push(row); continue; }
    const key = (row.local_date || '')+'|'+row.metric;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const stamp = r => Date.parse(r.source === HOST_HEALTH_SOURCE
    ? r.measured_at : (r.created_at || r.measured_at)) || 0;
  for (const group of groups.values()) {
    if (!group.some(r => r.source === HOST_HEALTH_SOURCE)) { output.push(...group); continue; }
    group.sort((a,b) => Number(b.source_ref==='day_final')-Number(a.source_ref==='day_final') ||
      stamp(b)-stamp(a) || Number(b.source===HOST_HEALTH_SOURCE)-Number(a.source===HOST_HEALTH_SOURCE));
    output.push(group[0]);
  }
  return output;
}

export async function saveHealthSnapshot(db, args, userId, zone, now = new Date()) {
  const validated = healthSnapshotRows(args,userId,zone,now);
  if (validated.error) return validated;
  const {rows} = validated;
  // One atomic upsert, with existing unique index. No delete-then-insert,
  // no touching other metrics or other accounts; exact retries are idempotent.
  const {error} = await db.from('wrought_metrics').upsert(rows,{
    onConflict:'user_id,source,metric,measured_at',ignoreDuplicates:true
  });
  if (error) return {error:'health_snapshot_write_failed', say:'The Health snapshot could not be saved. Retry before reporting it as recorded.'};
  return {saved:true, date:args.date, source:HOST_HEALTH_SOURCE, as_of:rows[0].measured_at,
    final:args.final===true, metrics:[...new Set(rows.map(r=>r.metric))],
    say:'Health summary saved to Wrought. Read the day again for the reconciled record.'};
}
