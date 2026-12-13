import assert from 'node:assert/strict';
import {professionalReport, exerciseMedia, exerciseWithMedia, methodFor, COACH_CONTRACT} from '../netlify/functions/lib/professional-coach.js';
import {dayReceipt} from '../netlify/functions/lib/receipt.js';
import {dayReadout} from '../netlify/functions/lib/dayread.js';
const date='2026-06-02';
const day={date,food:{meals:1,calories:600,protein_g:20,log_complete:null},log:[{type:'food',summary:'breakfast',calories:600,estimated:true}],training:{sessions:0},device:{steps:5000,active_calories:420,as_of:'2026-06-02T20:05:00Z',sources:['apple_health']}};
const profile={notes:'Training intent: recomposition. Prior method still unknown.',train_days:3};
const r=professionalReport({profile,day,today:date,goals:[{goal:'Walk daily',metric:'steps',target_value:8000}]});
assert.deepEqual(r.order,['plan','nutrition','training','activity','recovery','progress','data_quality']);
assert.equal(r.plan.objective_status,'confirm');
assert.equal(r.plan.previously_noted_objective,'recomposition');
assert.equal(r.plan.method.source,'unselected');
assert.equal(r.activity.steps,5000);
assert.equal(r.recovery.sleep_minutes,null);
assert.equal(r.data_quality.energy_balance_status,'withheld_pending_complete_data_and_recovery_review');
assert.equal(r.nutrition.completeness,'day_in_progress');
assert.equal(r.progress.goals[0].target,8000);
assert.equal(professionalReport({profile,day,goals:[{goal:'Build strength and improve performance',metric:null}]}).plan.objective_status,'saved');
assert.equal(professionalReport({day:{date}}).data_quality.wearable_status,'missing');
assert.equal(exerciseMedia('Barbell Bench Press').url,'https://www.youtube.com/watch?v=CayG6UYqL8g');
assert.equal(exerciseMedia('incline barbell press').url,'https://www.youtube.com/watch?v=BjGLs6KGWUc');
assert.equal(exerciseMedia('bench dip').url,null);
assert.equal(exerciseMedia('proprietary machine variant').status,'unavailable');
assert.equal(exerciseWithMedia({name:'Bench press',sets:3,reps:8,rest_s:120}).rest_s,120);
assert.equal(methodFor({coach_style:'not-a-real-style'}).source,'unselected');
assert.match(COACH_CONTRACT,/sync_health_snapshot/);
const balance={known:true,calories_out:3800,resting_burn:2400,training_burn:0,other_burn:1400,active_source:'activity_level',projected:true,net:-3200,projected_kg_per_week:-2.9};
const receipt=dayReceipt({day,balance,date,today:date,professional:true,flags:[{flag:'very_low_intake'}]});
assert.equal(receipt.net,null);
assert.equal(receipt.projected_kg_per_week,null);
assert.equal(dayReadout({day,balance,receipt,date,today:date}).net,null);
console.log('Professional coach contract tests passed');

const {renderDailyReport,dailyHealthCheckin}=await import('../netlify/functions/lib/daily-checkin.js');
const actualDay={date,read_status:{log:'read',wearable:'read'},food:{meals:2,calories:1120,protein_g:55,carbs_g:125,fat_g:48,sugar_g:32,fibre_g:7,sat_fat_g:17,estimated:true},
  log:[{type:'food',summary:'Eggs and toast',calories:400,protein_g:25,carbs_g:35,fat_g:18,sugar_g:null,fibre_g:2,sat_fat_g:5,estimated:true},
    {type:'food',summary:'Sandwich and snack',calories:720,protein_g:30,carbs_g:90,fat_g:30,sugar_g:32,fibre_g:5,sat_fat_g:12,estimated:true}],
  training:{sessions:0},device:{steps:8324,distance_km:4.52,active_minutes:17,stand_minutes:112,flights:4,
    readings:[{metric:'heart_rate',value:97,unit:'bpm'}],fresh:{say:'retrieved 8:45pm'},sources:['apple_health']}};
const full=professionalReport({day:actualDay,today:date,markerRows:[
  {metric:'vo2max',value:33.7,unit:'ml/kg/min',local_date:'2026-06-01',measured_at:'2026-06-01T10:00:00Z'},
  {metric:'vo2max',value:33.2,unit:'ml/kg/min',local_date:'2026-05-29'},
  {metric:'vo2max',value:99,unit:'ml/kg/min',local_date:'2026-06-03'}],markerStatus:'read'});
const text=renderDailyReport(full,{review:true});
for(const token of ['8,324','1,120 kcal','55 g','125 g','48 g','32 g (partial)','7 g','17 g','33.7 ml/kg/min','2026-06-01','112 min','Eggs and toast','Heart rate: 97 bpm','2026-05-29'])
  assert.ok(text.includes(token),token);
assert.doesNotMatch(text,/99 ml\/kg\/min|\bnet\b|calorie budget/);
assert.equal(full.recovery.markers[0].today,false);
assert.equal(full.nutrition.nutrient_completeness.sugar_g,'partial');
assert.equal(dailyHealthCheckin({facts:{...actualDay,professional_report:full}}).text,text);
assert.ok(dailyHealthCheckin({facts:{...actualDay,professional_report:full}}).notification.length<=160);
const failed=professionalReport({day:{date,read_status:{log:'failed',wearable:'failed'}},today:date,markerStatus:'failed'});
assert.match(renderDailyReport(failed),/failed after retry/);
assert.equal(failed.nutrition.totals,null);
assert.equal(failed.training.sessions,null);
const unknown=professionalReport({day:{date,food:{meals:1,meals_uncounted:1,calories:0},log:[{type:'food',summary:'Meal'}]},today:date});
assert.equal(unknown.nutrition.totals.calories,null);
console.log('Full daily-report regression tests passed');
