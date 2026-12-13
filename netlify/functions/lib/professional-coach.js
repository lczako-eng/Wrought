// Shared host contract: the complete training/nutrition read is a product
// surface, not a free-form calorie receipt. All values come from stored facts.
import { STYLES, creditedName, styleFrom } from './design.js';

const nutrients = ['calories','protein_g','carbs_g','fat_g','sugar_g','fibre_g','sat_fat_g'];
const markerNames = ['vo2max','resting_hr','hrv','hr_recovery','walking_hr','six_min_walk'];

export const COACH_CONTRACT = 'PROFESSIONAL COACH v1: For a complete day read, use get_profile, recall, and get_day/brief; read professional_report in section order: confirmed objective and method, nutrition and completeness, recorded activity and every workout, recovery/health, goal progress, and data quality. Ask for missing objectives or method instead of silently selecting them. If authorized, fetch current host Health aggregates and use sync_health_snapshot before reading the day; if unavailable, show host data separately with source/time, not as saved. For every prescribed exercise show its exact demonstration link or explicitly “verified video unavailable”, technique cue, sets/reps or time, rest, and a suitable alternative when available. Never present a search link as an actual video. Use a saved method/routine only as confirmed; do not invent weights or sessions. Never display a deficit, calorie budget or weight-loss projection for an open/incomplete diary, mismatched energy windows or care flag; prioritize adequate nutrition and recovery. Missing is not zero. Full reports are not the short meal-log confirmation.';

// Exact aliases, not a substring match (a bench dip is not a parallel-bar dip).
// Public demonstrations checked by title/publisher; no copyrighted video copied.
// Unknown/new variants deliberately have no URL. The host can find a verified one.
const videos = [
  [['bench press','barbell bench press','flat barbell bench press'], 'CayG6UYqL8g','NASM','Control the descent and keep your feet planted.','Dumbbell bench press'],
  [['incline barbell press','incline barbell bench press'], 'BjGLs6KGWUc','NASM','Keep the shoulder blades stable and lower under control.','Incline dumbbell press'],
  [['overhead press','barbell overhead press','standing barbell press','military press'], 'cGnhixvC8uA','NASM','Brace the trunk and avoid excessive back arch.','Seated dumbbell press'],
  [['rdl','romanian deadlift','romanian deadlift (rdl)','barbell romanian deadlift'], 'xgusDooVfKU','NASM','Hinge at the hips with the bar close to the legs.','Dumbbell Romanian deadlift'],
  [['back squat','barbell back squat','barbell squat'], '-bJIpOq-LWk','NASM','Keep the feet planted and use a comfortable controlled depth.','Goblet squat'],
  [['barbell row','bent over barbell row','barbell bent over row'], 'bm0_q9bR_HA','NASM','Keep the torso stable; row rather than jerk the weight.','Chest-supported row'],
  [['pull up','pull ups','pull-up','pull-ups'], '9yVGh3XbJ34','NASM','Control the lowering phase rather than swinging.','Band-assisted pull-up'],
  [['band assisted pull-up','band-assisted pull-up'], 'B_VkNQS5YLs','NASM','Check the band position and control the descent.','Assisted pull-up machine'],
  [['plank','planks','forearm plank'], 'mwlp75MS6Rg','NASM','Maintain a comfortable neutral trunk position.','Elevated plank'],
  [['seated row machine','seated machine row','close grip seated machine row'], 'k0cTJCfxa0Y','NASM','Move the arms with a stable trunk.','Chest-supported row'],
  [['straight arm pulldown','straight-arm cable pulldown','straight arm cable pulldown'], 'G9uNaXGTJ4w','Renaissance Periodization','Keep the elbows nearly fixed and move from the shoulders.','Cable pullover'],
  [['ab roller','ab wheel rollout','ab wheel rollouts'], 'h2c8V0YCD6c','Squat University','Limit range to where you can keep the trunk stable.','Dead bug'],
  [['lat pulldown','lat pulldown — thighs locked under pads'], '3PmWIGn0dwU','Renaissance Periodization','Keep your torso stable and pull within a comfortable range.','Assisted pull-up'],
  [['dip','dips','parallel bar dip','parallel bar dips'], 'iPGy_PBYnNw','Renaissance Periodization','Control the movement and use a comfortable range.','Assisted parallel-bar dip'],
  [['power clean'], 'tAD-200RNY8','NSCA','Learn the progression with qualified coaching; avoid guessing at technique or load.','Clean technique drills'],

];
const norm = s => String(s || '').toLowerCase().trim().replace(/\s+/g,' ');
const byName = new Map(videos.flatMap(([names,id,publisher,cue,alternative]) =>
  names.map(name => [norm(name), {status:'verified_link',url:'https://www.youtube.com/watch?v='+id,publisher,cue,alternative}])));
export function exerciseMedia(name) {
  const match = byName.get(norm(name));
  return match ? {...match} : {status:'unavailable',url:null,
    search_query: String(name || 'exercise')+' exercise technique demonstration',
    note:'No exact verified video in the catalogue; verify the movement and publisher before offering an external video.'};
}
export function exerciseWithMedia(exercise) {
  const name = typeof exercise === 'string' ? exercise : exercise.name || exercise.exercise;
  const media = exerciseMedia(name);
  return { ...(typeof exercise === 'string' ? {name} : exercise), demonstration:media,
    cue: (typeof exercise === 'object' && exercise.cue) || media.cue || null,
    alternative:media.alternative || null };
}
export function methodFor(profile = {}, requested = null) {
  const named = styleFrom(requested);
  const style = named || (STYLES[profile.coach_style] ? profile.coach_style : null);
  return style ? { key:style, label:creditedName(STYLES[style]), source:named?'requested':'stored',
    focus:STYLES[style].focus_default || null, provenance:STYLES[style].provenance || null } :
    {key:null,label:null,source:'unselected',focus:null,question:'Which training approach should be the standing method? Read trainer_styles or your saved routines before choosing.'};
}

export function professionalReport({ profile={}, goals=[], day={}, scored=[], week=null,
  flags=[], ready=null, coach=null, today=null, markerRows=[], markerStatus='not_read', memory=[], retrievedAt=null }={}) {
  const d=day.device || {}, food=day.food || {}, training=day.training || {};
  const recent = d.fresh || null;
  // A legacy note can surface a preference, never certify that it is current.
  const legacy = String(profile.notes || '').match(/Training intent:\s*([^.;]+)/i)?.[1] || null;
  const objective = goals.find(g => !g.metric && /recomp|strength|muscle|performance|endurance|fitness|health|mobility/i.test(g.goal || '')) || goals.find(g=>g.metric==='weight_kg') || null;
  const method=methodFor(profile);
  const safeGoals=(goals || []).filter(g=>!['calories','weight_kg'].includes(g.metric)).map(g=>({
    goal:g.goal, metric:g.metric || null, cadence:g.cadence || null,
    target:g.target_value ?? g.target ?? null, direction:g.direction || null }));
  const open=!!today && day.date===today;
  const complete=food.log_complete === true && !food.meals_uncounted;
  const logFailed = day.read_status?.log === 'failed';
  const items = (day.log||[]).filter(e=>e.type==='food'||e.type==='drink');
  const totals = food.meals>0 ? Object.fromEntries(nutrients.map(k=>[k,
    items.length ? (items.some(e=>e[k]!=null) ? food[k]??null : null) : (k==='calories' && food.meals_uncounted===food.meals ? null : food[k]??null)])) : null;
  const nutrientCompleteness = Object.fromEntries(nutrients.map(k=>[k,
    !items.length || items.every(e=>e[k]==null) ? 'missing' :
    items.some(e=>e[k]==null) ? 'partial' : 'recorded']));
  const markers = markerNames.map(metric => {
    const rows = markerRows.filter(r=>r.metric===metric && r.local_date<=day.date &&
      r.value!=null && r.value!=='' && Number.isFinite(Number(r.value)))
      .sort((a,b)=>String(a.local_date).localeCompare(String(b.local_date)) ||
        String(a.measured_at||'').localeCompare(String(b.measured_at||'')));
    const latest=rows.at(-1), prior=rows.filter(r=>r.local_date<latest?.local_date).at(-1);
    return latest ? {metric,value:Number(latest.value),unit:latest.unit,date:latest.local_date,
      as_of:latest.measured_at||null,today:latest.local_date===day.date,source:latest.source||null,
      prior:prior?{value:Number(prior.value),date:prior.local_date}:null} : {metric,value:null,date:null};
  });
  return {
    version:2,
    order:['plan','nutrition','training','activity','recovery','progress','data_quality'],
    plan:{objective:objective && objective.metric !== 'weight_kg' ? objective.goal : null,
      objective_status:objective && objective.metric !== 'weight_kg' ? 'saved' : 'confirm',
      previously_noted_objective:legacy,
      objective_question:objective && objective.metric !== 'weight_kg' ? null : 'Confirm your primary training outcome before prescribing a programme.',
      method, training_age:profile.training_age||null, training_days:profile.train_days??null,
      equipment:profile.equipment||[], coach_state:coach?.state||null,
      restrictions:memory.filter(m=>['injury','health'].includes(m.category)).map(m=>m.fact),
      dietary_constraints:profile.dietary||[]},
    nutrition:{items:items.map(e=>({
      at:e.at,description:e.summary,calories:e.calories??null,protein_g:e.protein_g??null,
      carbs_g:e.carbs_g??null,fat_g:e.fat_g??null,sugar_g:e.sugar_g??null,
      fibre_g:e.fibre_g??null,sat_fat_g:e.sat_fat_g??null,estimated:e.estimated??null})),
      totals, nutrient_completeness:nutrientCompleteness, estimated:food.estimated??null,
      uncounted:food.meals_uncounted??null,
      completeness:logFailed?'read_failed':open?'day_in_progress':complete?'confirmed_complete':'unconfirmed',
      care_review:flags.length>0},
    training:{sessions:logFailed?null:training.sessions??null,minutes:logFailed?null:training.minutes??null,
      volume_kg:training.volume_kg??null,muscles:training.muscles||[],
      entries:training.entries||[], summaries:training.summaries||[]},
    activity:{steps:d.steps??null,distance_km:d.distance_km??null,exercise_minutes:d.active_minutes??null,
      stand_minutes:d.stand_minutes??null,stand_hours:d.stand_hours??null,flights:d.flights??null,
      active_energy_kcal:d.active_calories??null,resting_energy_kcal:d.resting_so_far??null,
      recorded_energy:d.recorded_energy??null, logged_activity:day.activity?.entries||[]},
    body:day.body||{},
    recovery:{sleep_minutes:d.sleep_minutes??null,resting_hr:d.resting_hr??null,
      hrv:d.hrv??null,readings:d.readings||[],markers,readiness:ready||null,
      flags:flags.map(f=>({flag:f.flag,detail:f.detail,guidance:f.guidance}))},
    progress:{goals:safeGoals,scored:scored.filter(g=>!['calories','weight_kg'].includes(g.metric)),week},
    data_quality:{date:day.date||null,day_open:open,wearable_as_of:d.as_of??null,
      freshness:recent,sources:d.sources||[],retrieved_at:retrievedAt,
      log_status:day.read_status?.log||'not_reported',marker_status:markerStatus,
      wearable_status:day.read_status?.wearable==='failed'?'read_failed':
        d.steps!=null||d.active_calories!=null||d.readings?.length?'available':'missing',
      energy_balance_status:open||!complete||flags.length?'withheld_pending_complete_data_and_recovery_review':'review_matched_source_windows',
      note:'Missing values are unknown. A workout is part of an aggregate active-energy total, never an additional burn. Host-only data is separate until a successful import.'},
    render:COACH_CONTRACT
  };
}
