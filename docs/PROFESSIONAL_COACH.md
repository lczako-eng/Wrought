# Professional coaching contract (v1)

A complete report is different from a short logging confirmation. The MCP
server emits an ordered, versioned `professional_report` from both `get_day`
and `brief` (and a log explicitly asking for the full day). An assistant must
render the report sections rather than improvise a summary. Keep the contract
in the tool response as well as initialize instructions; some hosts cache the
tool catalogue or do not pass initialize instructions to the model.

1. **Plan:** confirmed qualitative objective, any previously noted objective
   requiring confirmation, selected training method, training age, equipment,
   frequency and missing configuration. Do not infer a current goal from free
   text, a stale weight or a step target. Persist the user's confirmed outcome
   using the qualitative goal API and select a credited method explicitly.
2. **Nutrition:** every recorded food and drink, timestamp, estimates and
   macros, and diary completeness; unknown is not zero.
3. **Training:** session records, time, volume, muscle groups and exercises;
   only recorded sets, reps, loads and effort.
4. **Activity:** actual device totals, source, timestamp, distance and exercise.
   A workout included in active energy is not a second expenditure.
5. **Recovery:** recorded sleep, heart rate, HRV and other device readings,
   readiness and outstanding care review, not a diagnosis.
6. **Progress:** confirmed safe goals with progress from the log, training
   week and data availability. Never substitute a generic judgement.
7. **Data quality:** date, open/closed diary, wearable timestamps and gaps.
   For incomplete/open or flagged diaries, separate facts rather than
   presenting a deficit, remaining calorie budget or weight-loss forecast.
   Do not intensify nutrition restriction or pressure somebody to train when
   care flags or missing readiness/objectives prevent responsible programming.

Every prescribed movement has a structured demonstration object, cue, rest,
and an alternative where available. Its URL is an exact, manually sourced
video, not a generated search URL. An unknown variant has no URL and a search
query the host may use to locate and verify the correct movement and publisher.
Video availability can change; the host should state inability to verify a
video or offer a suitable alternative rather than claim playback. Existing
saved routines can be read with details using `list_routines` and its optional
exact routine name. No videos are copied or endorsements implied.

The shared plan builder applies the chosen coaching method in both suggestion
and session generation. Saved named routines preserve their own sequence.
Medical limitations and care review override coaching intensity; unknown goals
require confirmation. Loads remain based on the athlete's own actual records.

## Connected Health

The native Wrought importer and assistant-mediated Health import are different
connections. The host must obtain actual deduplicated, local-day aggregate
measurements and use `sync_health_snapshot` only with authorization and actual
window/timestamp. A successful response is the only evidence of storage. Until
then, a host may display Health facts next to Wrought, labelled as separate
source, not synced. Missing tool support requires host catalogue refresh;
publishing source code alone cannot prove the tool is visible in ChatGPT or
that native watch background sync is working.

## Verification

`npm test` includes the offline protocol, simulation, Health import and
professional coach contract regression tests. Production verification additionally
requires a deployed server and an authorized host with the updated tool list.
