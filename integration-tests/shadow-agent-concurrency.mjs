// Independent PostgreSQL sessions in an explicitly disposable loopback fixture.
// This never connects to Supabase, calls a model, or publishes a post.
import {Client} from 'pg';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {newPagedShadowRun} from '../supabase/functions/news-agent/paged-runtime.mjs';
import {requestProfileForModel} from '../supabase/functions/news-agent/model-profiles.mjs';
import {newShadowRun} from '../supabase/functions/news-agent/workflow.mjs';

const connection = process.env.WARPCORE_TEST_DATABASE_URL;
if (!connection) throw Error('WARPCORE_TEST_DATABASE_URL must name a disposable loopback warpcore_test database');
const url = new URL(connection);
if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.pathname !== '/warpcore_test' || url.search || url.hash) {
  throw Error('Dedicated loopback warpcore_test database without URL options required');
}
const clients = Array.from({length: 3}, () => new Client({connectionString: url.href}));
const [a, b, observer] = clients;
const query = (client, text, args = []) => client.query(text, args);
const scalar = async (client, text, args = []) => (await query(client, text, args)).rows[0].value;
const states = new Map();
const claim = (client, id) => scalar(client, 'select shadow_agent.claim($1,60) as value', [id]);
const save = (client, id, token, revision) => scalar(client,
  'select shadow_agent.save($1,$2,$3,$4) as value',
  [id, token, revision, {...states.get(id), revision:revision + 1}]);
const reserve = (client, id, token, hash, cost) => scalar(client,
  'select shadow_agent.reserve($1,$2,$3,$4) as value', [id, token, hash, cost]);
const dispatch = (client, attempt, token) => scalar(client,
  'select shadow_agent.dispatch($1,$2) as value', [attempt, token]);

async function seed(id, cap = 1) {
  const candidate = {id:'a'.repeat(64),sourceUrl:'https://example.com/shadow-concurrency',
    sourceType:'rss',sourceCreatedAt:new Date().toISOString(),discoveryText:'Synthetic test candidate, not public evidence.'};
  const state = {...newShadowRun({runId:id,scanStartedAt:new Date().toISOString()}),
    phase:'reviewing',activeBatch:[candidate.id],cursor:'b'.repeat(64),candidates:[candidate,{...candidate,id:'b'.repeat(64)}]};
  states.set(id, state);
  await query(observer, 'insert into shadow_agent.runs(id,state,limit_credits) values ($1,$2,$3)',
    [id, state, cap]);
}
async function waitsOnLock(pid) {
  for (let i = 0; i < 100; i++) {
    const row = (await query(observer,
      'select wait_event_type from pg_stat_activity where pid=$1', [pid])).rows[0];
    if (row?.wait_event_type === 'Lock') return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}
// Capture rejections immediately so a delayed transaction cannot cause an
// unhandled rejection while the observer checks actual lock contention.
const outcome = promise => promise.then(value => ({value}), error => ({error}));

try {
  await Promise.all(clients.map(client => client.connect()));
  await Promise.all(clients.map(client => query(client, "set statement_timeout='8s'")));
  // Never drop/reuse a possibly active shadow fixture or alter existing limits.
  assert.equal(await scalar(observer,
    "select exists(select 1 from pg_namespace where nspname='shadow_agent') as value"), false,
    'Use a fresh disposable database: shadow_agent already exists');
  for (const role of ['anon', 'authenticated', 'service_role']) {
    if (!(await query(observer, 'select 1 from pg_roles where rolname=$1', [role])).rowCount) {
      await query(observer, `create role ${role}`);
    }
  }
  await query(observer, await fs.readFile(new URL('../supabase/functions/news-agent/sql/shadow-state.sql', import.meta.url), 'utf8'));
  await query(observer, "insert into shadow_agent.budgets(day,limit_credits) values ((now() at time zone 'utc')::date,1)");
  await Promise.all([a, b].map(client => query(client, 'set role service_role')));
  const bPid = await scalar(b, 'select pg_backend_pid() as value');

  // Competing workers cannot obtain the same run lease.
  const run = randomUUID();
  await seed(run);
  const scanState=newShadowRun({runId:run,scanStartedAt:new Date().toISOString()});
  await query(observer,'update shadow_agent.runs set state=$2 where id=$1',[run,scanState]);
  states.set(run,{...scanState,phase:'review'});
  const claims = await Promise.all([claim(a, run), claim(b, run)]);
  assert.equal(claims.filter(Boolean).length, 1, 'Exactly one claimant wins');
  const lease = claims.find(Boolean);

  // Both sessions attempt the same old revision. B must really wait for A.
  await query(a, 'begin');
  assert.equal(await save(a, run, lease, 0), true);
  const competingSave = outcome(save(b, run, lease, 0));
  assert.equal(await waitsOnLock(bPid), true, 'CAS updates must contend on the run row');
  await query(a, 'commit');
  const saved = await competingSave;
  assert.ifError(saved.error);
  assert.equal(saved.value, false, 'CAS loser cannot overwrite the winning state');
  const state = await scalar(observer, 'select state as value from shadow_agent.runs where id=$1', [run]);
  assert.equal(state.revision, 1);

  // Distinct runs share the daily budget, not merely a per-run ceiling.
  const first = randomUUID(), second = randomUUID();
  await seed(first); await seed(second);
  const firstLease = await claim(a, first), secondLease = await claim(b, second);
  await query(a, 'begin');
  const attempt = await reserve(a, first, firstLease, 'a'.repeat(64), 0.6);
  assert.ok(attempt);
  const competingReservation = outcome(reserve(b, second, secondLease, 'b'.repeat(64), 0.6));
  assert.equal(await waitsOnLock(bPid), true, 'Different runs must contend on the global daily budget');
  await query(a, 'commit');
  const reservation = await competingReservation;
  assert.ok(reservation.error, 'Second 0.6 reservation cannot fit the remaining 0.4');
  assert.match(reservation.error.message, /budget/i);
  // The rejected transaction must not poison the run or reserve phantom credit.
  const remaining = await reserve(b, second, secondLease, 'c'.repeat(64), 0.4);
  assert.ok(remaining);
  await assert.rejects(() => reserve(a, first, firstLease, 'd'.repeat(64), 0.001), /already reserved/i);
  const budgetProbe = randomUUID();
  await seed(budgetProbe);
  const probeLease = await claim(a, budgetProbe);
  await assert.rejects(() => reserve(a, budgetProbe, probeLease, 'd'.repeat(64), 0.001), /budget/i);

  // Exactly one worker may dispatch an already reserved attempt.
  const dispatches = await Promise.all([dispatch(a, attempt, firstLease), dispatch(b, attempt, firstLease)]);
  assert.deepEqual(dispatches.sort(), [false, true], 'A reserved request is dispatched at most once');

  // Two late settlement callers account for a completed request only once.
  const settle = client => scalar(client,
    "select shadow_agent.settle($1,$2,'settled',0.3) as value", [attempt, firstLease]);
  await query(a, 'begin');
  assert.equal(await settle(a), true);
  const competingSettlement = outcome(settle(b));
  assert.equal(await waitsOnLock(bPid), true, 'Concurrent settlement must serialize accounting');
  await query(a, 'commit');
  const settled = await competingSettlement;
  assert.ifError(settled.error);
  assert.equal(settled.value, true, 'Identical settlement is idempotent');
  const accounting = (await query(observer,
    'select held_credits::float as held,spent_credits::float as spent from shadow_agent.budgets')).rows[0];
  assert.deepEqual(accounting, {held:0.4, spent:0.3}, 'Release only the first reservation and charge once');
  // Advance to a distinct, coherent reviewing checkpoint before a second call.
  const prior = states.get(first);
  const completed = {...prior, phase:'review',activeBatch:null,
    decisions:[{id:prior.candidates[0].id,action:'skip',reason:'Synthetic concurrency fixture.'}]};
  states.set(first, completed);
  assert.equal(await save(a, first, firstLease, 0), true);
  states.set(first,{...completed,phase:'reviewing',activeBatch:[prior.candidates[1].id]});
  assert.equal(await save(a, first, firstLease, 1), true);
  const lastAttempt = await reserve(a, first, firstLease, 'e'.repeat(64), 0.3);
  assert.ok(lastAttempt);
  await assert.rejects(() => reserve(b, second, secondLease, 'f'.repeat(64), 0.001), /already reserved/i);
  await assert.rejects(() => reserve(a, budgetProbe, probeLease, 'f'.repeat(64), 0.001), /budget/i);

  // Overspend must block dispatch in a different, individually healthy run.
  assert.equal(await dispatch(a, lastAttempt, firstLease), true);
  assert.equal(await scalar(a, "select shadow_agent.settle($1,$2,'settled',0.5) as value",
    [lastAttempt, firstLease]), true);
  assert.equal(await scalar(observer, 'select blocked as value from shadow_agent.runs where id=$1', [second]), false);
  assert.equal(await scalar(observer, 'select status as value from shadow_agent.attempts where id=$1', [remaining]), 'reserved');
  assert.equal(await dispatch(b, remaining, secondLease), false, 'Global circuit breaker blocks other runs before network dispatch');

  // Lease fencing survives expiration/reacquisition, even at a valid revision.
  await query(observer, "update shadow_agent.runs set lease_until=now()-interval '1 second' where id=$1", [run]);
  const replacement = await claim(b, run);
  assert.ok(replacement);
  assert.notEqual(replacement, lease);
  states.set(run,{...scanState,phase:'complete'});
  assert.equal(await save(a, run, lease, 1), false, 'Expired worker cannot save after another worker reacquires');
  assert.equal(await save(b, run, replacement, 1), true, 'New lease can continue from exact revision');
  // Normalized page writes and batch acquisition also serialize on revision.
  await query(observer,await fs.readFile(new URL('../supabase/functions/news-agent/sql/shadow-paged.sql',import.meta.url),'utf8'));
  await query(observer,await fs.readFile(new URL('../supabase/functions/news-agent/sql/shadow-audit.sql',import.meta.url),'utf8'));
  const paged=randomUUID();
  await query(observer,'insert into shadow_agent.runs(id,state,limit_credits) values ($1,$2,1)',[paged,newPagedShadowRun({runId:paged,scanStartedAt:new Date().toISOString()})]);
  const pagedLease=await claim(a,paged);
  const cfg={model:'fixture/concurrency',maxOutputTokens:100,timeoutMs:1000,maxResponseBytes:200000,maxCostCredits:0.2,policyVersion:newPagedShadowRun({runId:paged,scanStartedAt:new Date().toISOString()}).policyVersion,routing:'openrouter-no-fallback'};
  assert.equal(await scalar(a,'select shadow_agent.paged_bind_config($1,$2,$3) as value',[paged,pagedLease,cfg]),true);
  const page=[{id:'1'.repeat(64),sourceUrl:'https://example.com/paged',sourceType:'rss',sourceCreatedAt:new Date().toISOString(),discoveryText:'Synthetic contention fixture.'}];
  const append=(client,revision,rows)=>scalar(client,'select shadow_agent.paged_append($1,$2,$3,$4) as value',[paged,pagedLease,revision,JSON.stringify(rows)]);
  await query(a,'begin');
  assert.equal((await append(a,0,page)).candidateCount,1);
  const appendRace=outcome(append(b,0,page));
  assert.equal(await waitsOnLock(bPid),true,'Normalized append must contend on the run');
  await query(a,'commit');
  const appended=await appendRace;assert.ifError(appended.error);assert.equal(appended.value,null);
  assert.equal((await append(a,1,[])).phase,'review');
  const beginBatch=client=>scalar(client,'select shadow_agent.paged_begin($1,$2,$3,$4) as value',[paged,pagedLease,2,25]);
  await query(a,'begin');
  assert.equal((await beginBatch(a)).batch.length,1);
  const batchRace=outcome(beginBatch(b));
  assert.equal(await waitsOnLock(bPid),true,'Normalized batch acquisition must contend on the run');
  await query(a,'commit');
  const acquired=await batchRace;assert.ifError(acquired.error);assert.equal(acquired.value,null);
  assert.equal((await scalar(observer,'select shadow_agent.load($1) as value',[paged])).revision,3);
  // Trusted fixture setup opens capacity after the earlier breaker assertion;
  // preserve prior holds/spend while testing the separate audited paged path.
  await query(observer,'update shadow_agent.budgets set limit_credits=100,blocked=false');
  const reserved=await scalar(a,'select shadow_agent.paged_reserve($1,$2,$3,$4,$5) as value',[paged,pagedLease,3,'9'.repeat(64),0.2]);
  assert.equal(reserved.status,'reserved');
  await assert.rejects(()=>scalar(b,'select shadow_agent.paged_reserve($1,$2,$3,$4,$5) as value',[paged,pagedLease,3,'8'.repeat(64),0.2]),/already reserved/i);
  assert.deepEqual((await Promise.all([dispatch(a,reserved.attemptId,pagedLease),dispatch(b,reserved.attemptId,pagedLease)])).sort(),[false,true]);
  const audit={model:cfg.model,generationId:'fixture-paged-generation',usage:{promptTokens:10,completionTokens:5,totalTokens:15,costCredits:0.1}};
  const auditedSettle=client=>scalar(client,'select shadow_agent.paged_settle($1,$2,$3,$4,$5) as value',[reserved.attemptId,pagedLease,'settled',0.1,audit]);
  await query(a,'begin');assert.equal(await auditedSettle(a),true);
  const auditRace=outcome(auditedSettle(b));assert.equal(await waitsOnLock(bPid),true);
  await query(a,'commit');const audited=await auditRace;assert.ifError(audited.error);assert.equal(audited.value,true);
  const decision=[{id:page[0].id,action:'skip',reason:'Synthetic normalized contention fixture.'}];
  const commitBatch=client=>scalar(client,'select shadow_agent.paged_commit($1,$2,$3,$4) as value',[paged,pagedLease,3,JSON.stringify(decision)]);
  await query(a,'begin');assert.equal((await commitBatch(a)).reviewedCount,1);
  const commitRace=outcome(commitBatch(b));assert.equal(await waitsOnLock(bPid),true);
  await query(a,'commit');const committed=await commitRace;assert.ifError(committed.error);assert.equal(committed.value,null);
  assert.equal(await scalar(observer,'select count(*)::int as value from shadow_agent.decisions where run_id=$1',[paged]),1);
  assert.equal((await scalar(a,'select shadow_agent.paged_begin($1,$2,$3,$4) as value',[paged,pagedLease,4,25])).state.phase,'complete');
  await query(observer,await fs.readFile(new URL('../supabase/functions/news-agent/sql/shadow-ranking.sql',import.meta.url),'utf8'));
  await query(observer,await fs.readFile(new URL('../supabase/functions/news-agent/sql/shadow-producer.sql',import.meta.url),'utf8'));
  await query(observer,await fs.readFile(new URL('../supabase/migrations/20261226170000_warpcore_selector_indexes.sql',import.meta.url),'utf8'));
  await query(observer,'update shadow_agent.producer_settings set enabled=true,run_limit_credits=1,policy_version=$1,first_seen_since=now()',[cfg.policyVersion]);
  const held='2'.repeat(64),published='3'.repeat(64),eligible='f'.repeat(64);
  const stories=[page[0].id,held,published,eligible].map(story_key=>({
    uri:'fixture:selector-'+story_key,story_key,source_type:'rss',source_id:'fixture',actor:'fixture',
    text:'Synthetic selector fixture',source_created_at:new Date().toISOString(),source_url:'https://example.com/'+story_key
  }));
  await query(observer,'select public.warpcore_ingest($1::jsonb)',[JSON.stringify(stories)]);
  await query(observer,`insert into public.warpcore_publications(account_did,story_key,record_key,content_hash,record_payload,state)
    values('did:plc:abcdefghijklmnopqrstuvwx',$1,'selector-test','hash','{}','published')`,[published]);
  await query(observer,"insert into shadow_agent.candidates values($1,0,$2,'{}')",[second,held]);
  assert.equal(await dispatch(b,remaining,secondLease),true);
  assert.equal(await scalar(b,"select shadow_agent.settle($1,$2,'uncertain') as value",[remaining,secondLease]),true);

  // Hold the candidate write after the selector inserts its run. PostgreSQL
  // must cancel the whole statement, leaving no empty run to strand the retry.
  const runCount=()=>scalar(observer,'select count(*) as value from shadow_agent.runs');
  const beforeTimeout=await runCount();
  await query(a,'begin; set local role none; lock table shadow_agent.candidates in share mode');
  await query(b,"set statement_timeout='500ms'");
  const timedOut=outcome(scalar(b,'select public.warpcore_shadow_select_run() as value'));
  assert.equal(await waitsOnLock(bPid),true);
  assert.equal((await timedOut).error?.code,'57014');
  await query(a,'commit');
  await query(b,"set statement_timeout='8s'");
  assert.equal(await runCount(),beforeTimeout);
  await query(a,'begin');
  const selected=await scalar(a,'select public.warpcore_shadow_select_run() as value');assert.ok(selected);
  const selectorRace=outcome(scalar(b,'select public.warpcore_shadow_select_run() as value'));assert.equal(await waitsOnLock(bPid),true);
  await query(a,'commit');const selectedAgain=await selectorRace;assert.ifError(selectedAgain.error);assert.equal(selectedAgain.value,selected);
  assert.equal(await scalar(observer,'select count(*)::int as value from shadow_agent.producer_slots'),0);
  assert.deepEqual((await query(observer,'select candidate_id from shadow_agent.candidates where run_id=$1',[selected])).rows,
    [{candidate_id:eligible}],'Retry selects only fresh work, excluding assessed, held and published items');
  assert.equal(await scalar(observer,"select status as value from shadow_agent.attempts where id=$1",[remaining]),'uncertain');
  assert.equal(await dispatch(b,remaining,secondLease),false,'Unknown spend cannot be dispatched twice');
  const selectedClaims=await Promise.all([claim(a,selected),claim(b,selected)]);assert.equal(selectedClaims.filter(Boolean).length,1);
  // A finalizer races on the same run-row lock and cannot persist twice.
  const ranked=randomUUID();
  await query(observer,'insert into shadow_agent.runs(id,state,limit_credits) values($1,$2,1)',[ranked,newPagedShadowRun({runId:ranked,scanStartedAt:new Date().toISOString()})]);
  const rankedLease=await claim(a,ranked);
  const rankedConfig={...cfg,model:'openai/gpt-oss-120b',requestProfile:requestProfileForModel('openai/gpt-oss-120b','2026-11-16.4'),expectedProvider:'Groq'};
  assert.equal(await scalar(a,'select shadow_agent.paged_bind_config($1,$2,$3) as value',[ranked,rankedLease,rankedConfig]),true);
  await scalar(a,'select shadow_agent.paged_append($1,$2,0,$3) as value',[ranked,rankedLease,'[]']);
  const finalize=client=>scalar(client,'select shadow_agent.paged_begin($1,$2,1,25) as value',[ranked,rankedLease]);
  await query(a,'begin');assert.equal((await finalize(a)).state.phase,'complete');
  const finalRace=outcome(finalize(b));assert.equal(await waitsOnLock(bPid),true);
  await query(a,'commit');const finalResult=await finalRace;assert.ifError(finalResult.error);assert.equal(finalResult.value,null);
  const summary=await scalar(a,'select public.warpcore_shadow_selection($1) as value',[ranked]);
  assert.equal(summary.finalizedRevision,2);assert.deepEqual(summary.items,[]);
  console.log('PASS: real PostgreSQL concurrent lease, CAS, shared daily budget, one-time dispatch, idempotent settlement and lease fencing; no external calls');
} finally {
  await Promise.all(clients.map(client => query(client, 'rollback').catch(() => {})));
  await Promise.all(clients.map(client => client.end().catch(() => {})));
}
