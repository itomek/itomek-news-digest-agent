import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createIncidentNotifier} from '../supabase/functions/news-agent/notification-incidents.mjs';

const db=new PGlite();
await db.exec('create role anon;create role authenticated;create role service_role;');
const path=new URL('../supabase/functions/news-agent/sql/notification-incidents.sql',import.meta.url);
await db.exec(await fs.readFile(path,'utf8'));
const query=async(sql,parameters=[]) => (await db.query(sql,parameters)).rows;
const claim=async()=> (await query('select warpcore_notification_claim(true) as value'))[0].value;
const legacyClaim=async()=> (await query('select warpcore_notification_claim() as value'))[0].value;
const ack=async(id,token,status)=>(await query('select warpcore_notification_ack($1,$2,$3) as ok',[id,token,status]))[0].ok;
const store={observeBatch:rows=>query('select warpcore_notification_observe_batch($1::jsonb)',[JSON.stringify(rows)]),claim,ack};
const mails=[];
const fresh=(status='sent')=>createIncidentNotifier({store,send:async input=>{mails.push(input);return {status};}});
const src=(classes,id='rss:one',hash='a',generation=1)=>({id,generation:hash.repeat(64),sourceGeneration:generation,classes,resolved:['source_http_error','source_network','source_timeout']});
const step=(jobId,reason,status='deferred')=>({mode:'verification',jobId,reason,status});
const state=(entity)=>query('select * from warpcore_private.notification_incidents where entity=$1 order by id',[entity]);
const age=entity=>query("update warpcore_private.notification_incidents set first_observed_at=now()-interval '65 minutes',last_observed_at=now()-interval '65 minutes',next_attempt_at=now() where entity=$1",[entity]);
const due=entity=>query("update warpcore_private.notification_incidents set next_attempt_at=now()-interval '1 second',claim_until=null where entity=$1",[entity]);
try{
  // Three separate invocations see fail, recover, fail. No open/recovery mail or false sent record.
  await fresh()({sourceObservations:[src(['source_http_429'])]});
  await fresh()({sourceObservations:[src([])]});
  await fresh()({sourceObservations:[src(['source_http_500'])]});
  assert.equal(mails.length,0,'a recovered source flap never emails');
  const [flap]=await state('rss:one');
  assert.equal(flap.generation,2);
  assert.equal(flap.class,'source_http_error');
  assert.equal(flap.last_sent_at,null);
  await age('rss:one');
  assert.equal((await fresh()({})).status,'suppressed','age alone cannot qualify a single observation');
  await fresh()({sourceObservations:[src(['source_http_500'])]});
  assert.deepEqual(mails.pop(),{incidentSummary:[{domain:'source',class:'source_http_error',count:1}]});
  assert.equal((await state('rss:one'))[0].last_sent_at!==null,true);
  await due('rss:one');
  await fresh()({sourceObservations:[src(['source_http_429'])]});
  await fresh()({sourceObservations:[src([])]});
  assert.equal(mails.length,0,'no routine reminder or recovery mail');

  const failedRun={error:'agent_run_failed'};
  const workerRecovery={workerObservations:[{entity:'hosted-agent',resolved:['agent_run_failed']}]};
  await fresh()(failedRun);
  assert.equal(mails.length,0,'one worker failure does not page');
  await age('hosted-agent');
  assert.equal(await legacyClaim(),null,'time alone cannot convert a single failure into an outage');
  await fresh()(workerRecovery);
  assert.equal(mails.length,0,'a transient worker failure recovers silently');
  await fresh()(failedRun);
  await fresh()(failedRun);
  assert.equal(mails.length,0,'immediate retries are not evidence of a sustained failure');
  await age('hosted-agent');
  await fresh()(failedRun);
  assert.equal(mails.length,1);
  assert.equal(mails[0].incident.class,'agent_run_failed');
  assert.equal(mails[0].incident.event,'opened');
  await fresh()(failedRun);
  assert.equal(mails.length,1,'a confirmed outage does not page every turn');
  await fresh()(workerRecovery);
  assert.equal(mails[1].incident.event,'recovered');
  mails.length=0;

  const two=[step('job-a','history_lock_contention'),step('job-b','history_lock_contention'),step('job-editorial','verification_post_unpublishable')];
  assert.equal((await fresh()({steps:two})).status,'suppressed','ordinary deferral/editorial skip is not an immediate page');
  await Promise.all(two.map(s=>age(s.jobId)));
  await fresh()({error:'hosted_agent_unavailable',steps:[...two,
    step('job-spend-a','paid_outcome_unknown','uncertain'),step('job-spend-b','paid_outcome_unknown','uncertain'),
    step('job-publish','finish_unconfirmed','uncertain')]});
  assert.deepEqual(mails.map(m=>m.incident?.class??'summary'),['finish_unconfirmed','hosted_agent_unavailable','summary'],'immediate worker/publishing uncertainty outranks aged routine items');
  assert.deepEqual(mails.at(-1).incidentSummary,[
    {domain:'verification',class:'paid_outcome_unknown',count:2},
    {domain:'verification',class:'history_lock_contention',count:2},
  ]);
  assert.equal((await state('job-editorial'))[0].active,true,'expected skip kept in durable ledger');
  assert.equal((await state('job-editorial'))[0].last_sent_at,null);
  await due('job-a');await due('job-publish');
  await fresh()({});
  assert.equal(mails.length,3,'no per-job reminder even after a due timestamp');
  await fresh()({workerObservations:[{entity:'hosted-agent',resolved:['hosted_agent_unavailable']}]});
  assert.equal(mails.at(-1).incident.event,'recovered','confirmed worker opening can produce a recovery');

  await fresh('timeout')({steps:[step('job-unknown','paid_outcome_unknown','uncertain')]});
  const [uncertain]=await state('job-unknown');
  assert.equal(uncertain.last_sent_at,null,'uncertain SMTP never records a send');
  assert.equal(await claim(),null,'uncertainty has backoff');
  await due('job-unknown');
  assert.equal(await legacyClaim(),null,'old Edge revisions cannot drain the new summary backlog');
  const first=await claim();assert.equal(first.delivery,'summary');
  assert.equal(await claim(),null,'same row cannot be reserved twice');
  assert.equal(await ack(first.id,first.token,'sent'),true);
  assert.equal(await ack(first.id,first.token,'sent'),false,'stale acknowledgment cannot mutate the row');
  await store.observeBatch([{domain:'worker',entity:'discovery',configuration:'v1',classes:['claim_unavailable'],resolved:[]}]);
  const legacyUrgent=await legacyClaim();assert.equal(legacyUrgent.delivery,'urgent');
  assert.equal(await claim(),null,'old and new Edge routes share the urgent claim fence');
  assert.equal(await ack(legacyUrgent.id,legacyUrgent.token,'sent'),true);

  for(const role of ['anon','authenticated']){
    await db.exec('set role '+role);
    await assert.rejects(()=>query('select warpcore_notification_claim()'));
    await assert.rejects(()=>query('select warpcore_notification_claim(true)'));
    await assert.rejects(()=>query('select * from warpcore_private.notification_incidents'));
    await db.exec('reset role');
  }
  await assert.rejects(()=>store.observeBatch([{domain:'source',entity:'rss:one',configuration:'test',classes:['private body'],resolved:[]}]));
  let batches=0;const roster=createIncidentNotifier({store:{...store,observeBatch:async rows=>{batches++;return store.observeBatch(rows);}},send:async()=>assert.fail('single flaps should not send')});
  await roster({sourceObservations:Array.from({length:55},(_,n)=>src(['source_network'],'rss:roster-'+n))});
  assert.equal(batches,1);
  assert.equal((await query("select count(*)::int n from warpcore_private.notification_incidents where entity like 'rss:roster-%'"))[0].n,55);
  await fresh()({sourceObservations:[src(['source_network'],'rss:restored','a',1)]});
  await fresh()({sourceObservations:[src(['source_network'],'rss:restored','b',2)]});
  await fresh()({sourceObservations:[src(['source_network'],'rss:restored','a',3)]});
  assert.equal((await state('rss:restored')).length,3,'configuration generations remain separate');
  await db.exec("update warpcore_private.notification_incidents set active=false,recovered_at=now()-interval '91 days' where entity='rss:restored' and configuration like '1:%'");
  await fresh()({sourceObservations:[src(['source_network'],'rss:restored','a',3)]});
  assert.equal((await state('rss:restored')).length,2,'resolved unsent notifications still expire without SMTP');
  console.log('PASS notification persistence, priority, grouped delivery, and private grants');
} finally {await db.close();}
