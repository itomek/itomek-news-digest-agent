// Real disposable SQL, one fabricated model call per invocation; no sender.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {deterministicTid} from '../supabase/functions/_shared/publishing.mjs';
import {sendPrepared,reconcile} from '../supabase/functions/_shared/sender.mjs';
import {candidateRow} from '../supabase/functions/bluesky-collect/store.mjs';
import {runVerificationInvocation} from '../supabase/functions/news-agent/verification-runtime.mjs';
import {CURRENT_BATCH_POLICY_VERSION} from '../supabase/functions/news-agent/current-batch.mjs';
import {newPagedShadowRun,runPagedShadowInvocation} from '../supabase/functions/news-agent/paged-runtime.mjs';
const db=new PGlite(),model='openai/gpt-oss-120b',account='did:plc:pfq2p7n2oiiy2k4pv6xnsgdk';
const cfg={enabled:true,model,allowedModels:[model],maxOutputTokens:8192,maxCostCredits:.076596,apiKey:'fixture',timeoutMs:1000};
const key=n=>n.toString(16).padStart(64,'0');
const q=async(s,a=[])=>(await db.query(s,a)).rows;
const load=async f=>db.exec(await fs.readFile(new URL(f,import.meta.url),'utf8'));
const make=(n,title,url='https://example.com/'+n)=>({id:key(n),sourceUrl:url,sourceType:'rss',sourceCreatedAt:new Date().toISOString(),discoveryText:title});
async function seed(...stories){
 const runId=randomUUID(),stamp=new Date().toISOString();
 await q('select public.warpcore_ingest($1)',[stories.map(c=>({uri:'fixture:'+c.id,story_key:c.id,source_type:'rss',source_id:'official',actor:'official',text:c.discoveryText,source_created_at:c.sourceCreatedAt,source_url:c.sourceUrl,source_links:[c.sourceUrl]}))]);
 await q('insert into shadow_agent.runs(id,state,limit_credits) values($1,$2,1)',[runId,newPagedShadowRun({runId,scanStartedAt:stamp})]);
 return runId;
}
const read=async()=>q('select story_key,state,record_payload,approved_at,record_key,content_hash from public.warpcore_publications order by story_key');
function directRelay(story,headline,createdAt){
 const prefix=headline+'\n\n',text=prefix+story.sourceUrl;
 const record={$type:'app.bsky.feed.post',text,createdAt,facets:[{
  index:{byteStart:Buffer.byteLength(prefix),byteEnd:Buffer.byteLength(text)},
  features:[{$type:'app.bsky.richtext.facet#link',uri:story.sourceUrl}]
 }]};
 return {storyKey:story.id,record,recordKey:deterministicTid(story.id,createdAt),contentHash:createHash('sha256').update(text).digest('hex')};
}

async function review(stories,{changeHistory,skip=[],enabled=true,articleFetcher}={}){
 const runId=await seed(...stories);let requests=0,historyHash,coverage;
 const invoke=()=>runPagedShadowInvocation({runId,config:{...cfg,allowedSourceHosts:['example.com']},articleFetcher,fetchPage:async({cursor})=>cursor?[]:stories,query:(sql,args)=>db.query(sql.replace(/shadow_agent\.(paged_link_[a-z]+)/,'public.warpcore_shadow_$1'),args).catch(error=>{console.error(sql,error.message);throw error;}),fetcher:async(_url,{body})=>{
  requests++;
  assert.ok(!body.includes('The publisher opened access'));
  const transmitted=JSON.parse(body);
  const {priorCoverage,candidates}=JSON.parse(transmitted.messages[1].content);
  if(candidates.some(candidate=>candidate.sourceUrl.includes('/releases/tag/'))){
   assert.match(transmitted.messages[0].content,/verify means investigate through full verification/);
   assert.match(transmitted.messages[0].content,/When both are in this batch/);
  }
  assert.equal(Object.hasOwn(transmitted.provider,'max_price'),!enabled,'Reservation hash uses the actual wire form');
  if(enabled){assert.ok(Array.isArray(priorCoverage.entries));historyHash=priorCoverage.snapshotHash;coverage=priorCoverage;}
  else assert.equal(priorCoverage,undefined);
  const h=createHash('sha256').update(body).digest('hex');
  assert.equal((await q("select status from shadow_agent.attempts where request_hash=$1",[h]))[0]?.status,'dispatched');
  await changeHistory?.();
  return Response.json({id:'fixture-generation-'+runId,model,provider:'Cerebras',usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4,cost:.01},choices:[{finish_reason:'stop',message:{content:JSON.stringify({decisions:Object.fromEntries(candidates.map(c=>[c.id,{rating:skip.includes(c.id)?'skip':'verify_i2_r2',reason:'Synthetic relevance decision'}]))})}}]});
 }},{pageSteps:2,reviewBatchSize:16,releaseLeaseOnSuccess:true,sourceLinkSelection:enabled});
 await invoke();const result=await invoke();
 assert.equal(result.state.reviewedCount,stories.length);assert.equal(requests,1);
 return {runId,historyHash,coverage,invoke};
}
try{
 await db.exec('create role anon;create role authenticated;create role service_role bypassrls;');
 for(const f of ['20261112145946_warpcore_review_base.sql','20261112164434_warpcore_source_provenance.sql','20261112175929_warpcore_curator_inbox.sql','20261112190000_warpcore_publication_hour_guard.sql','20261112192659_warpcore_tid_record_keys.sql','20261112201145_warpcore_hourly_batch_budget.sql','20261113011427_warpcore_native_reposts.sql'])await load('../supabase/migrations/'+f);
 for(const f of ['shared-admission','shadow-state','shadow-paged','shadow-audit','shadow-ranking','agent-verification','shadow-release'])await load('../supabase/functions/news-agent/sql/'+f+'.sql');
 await db.exec(`create table public.warpcore_source_roster(source_key text primary key,config_hash text not null);
 create table public.warpcore_source_sync(source_key text primary key,config_hash text not null);
 insert into public.warpcore_source_roster values('rss:official',repeat('b',64));
 insert into public.warpcore_source_sync values('rss:official',repeat('b',64));
 insert into shadow_agent.budgets(day,limit_credits) values((now() at time zone 'utc')::date,5);`);
 await load('../supabase/migrations/20261123172000_warpcore_one_pass_headlines.sql');
 await load('../supabase/migrations/20261123193500_warpcore_optional_article_excerpt.sql');
 await load('../supabase/migrations/20261203003000_warpcore_bounded_prior_coverage.sql');
 await load('../supabase/migrations/20261224190000_warpcore_release_relay_guard.sql');
 const first=make(1,'新 Release from the publisher\nThis description must not appear.'),unwanted=make(2,'Unrelated copy');
 const {runId,historyHash}=await review([first,unwanted],{skip:[unwanted.id]});
 const [post]=await read();assert.equal(post.story_key,first.id);assert.equal(post.state,'prepared');assert.ok(post.approved_at);
 assert.equal(post.record_payload.text,'新 Release from the publisher\n\n'+first.sourceUrl);
 assert.equal(post.record_payload.facets[0].features[0].uri,first.sourceUrl);
 assert.equal((await read()).length,1);
 assert.deepEqual(await q('select history_hash,current_at_commit from shadow_agent.source_link_reviews where run_id=$1',[runId]),[{history_hash:historyHash,current_at_commit:true}]);
 assert.equal((await q('select count(*)::int as n from agent_verification.receipts'))[0].n,0);
 assert.equal((await q('select count(*)::int as n from public.warpcore_curator_inbox'))[0].n,0);
 // A different story key and changed heading do not bypass exact URL dedup.
 await review([make(3,'A differently worded story',first.sourceUrl)]);assert.equal((await read()).length,1);
 // Change actual published history between HTTP and commit; old judgment may not enqueue.
 const stale=await review([make(4,'Another distinct development')],{changeHistory:()=>q("update public.warpcore_candidates set text='New past context' where story_key=$1",[first.id])});
 assert.equal((await q('select current_at_commit from shadow_agent.source_link_reviews where run_id=$1',[stale.runId]))[0].current_at_commit,false);assert.equal((await read()).length,1);
 await review([make(5,'A legacy decision')],{enabled:false});assert.equal((await read()).length,1);
 assert.equal((await q('select count(*)::int n from public.warpcore_publications where account_did=$1',[account]))[0].n,1);
 const job={accountDid:account,storyKey:post.story_key,record:post.record_payload,recordKey:post.record_key,contentHash:post.content_hash};
 const args=[account,job.storyKey,job.contentHash,job.record],uri='at://'+account+'/app.bsky.feed.post/'+job.recordKey;
 const sq=async(name,extra=[])=>(await q('select public.warpcore_'+name+'('+[...args,...extra].map((_,i)=>'$'+(i+1)).join(',')+') as value',[...args,...extra]))[0].value;
 const adapter={
  claim:async()=>{const rows=await q('select * from public.warpcore_claim_publication($1,$2,$3,$4)',args);return rows.length?job:null;},
  uncertain:()=>sq('mark_uncertain'),checked:()=>sq('mark_checked'),manualReview:()=>sq('mark_manual_review'),published:(_job,url)=>sq('mark_published',[url])
 };
 let remoteRecord,writes=0;
 const remote={put:async(_did,_tid,record)=>{writes++;remoteRecord=record;throw Error('Synthetic lost response after write');},get:async()=>({uri,record:remoteRecord})};
 const policy={enabled:true,accountDid:account};
 assert.equal((await sendPrepared(job,adapter,remote,policy)).state,'uncertain');
 assert.equal((await sendPrepared(job,adapter,remote,policy)).state,'not_claimed');
 assert.equal((await reconcile(job,adapter,remote)).state,'published');
 assert.equal((await read())[0].state,'published');assert.equal(writes,1,'Uncertain write never sends a second time');
 const nextA=make(6,'Independent release A'),nextB=make(7,'Independent release B'),duplicate=make(8,'A rewrite of release A',nextA.sourceUrl);
 const fetched=[];
 await review([nextA,nextB,duplicate],{articleFetcher:async url=>{
  fetched.push(url);
  if(url===nextB.sourceUrl)return new Response('bot denied',{status:403});
  return new Response('<article><p>The publisher opened access to its new testing console in Europe.</p></article>',{headers:{'content-type':'text/html'}});
 }});
 const queued=(await read()).filter(row=>row.state==='prepared');
 assert.deepEqual(queued.map(row=>row.story_key),[nextA.id,nextB.id]);
 assert.ok(fetched.includes(nextA.sourceUrl)&&fetched.includes(nextB.sourceUrl));
 assert.equal(queued[0].record_payload.facets[0].features[0].uri,nextA.sourceUrl);
 assert.equal(queued[0].record_payload.text,'Independent release A\n\nThe publisher opened access to its new testing console in Europe.\n\n'+nextA.sourceUrl);
 assert.equal(queued[1].record_payload.text,'Independent release B\n\n'+nextB.sourceUrl);
 assert.equal(new Set(queued.map(row=>row.record_key)).size,2,'Same hash prefix and batch cannot collide');

 // Over the old 100k threshold, with astral UTF-8 and escaped JSON payloads.
 // The first story is older than all of these and must not enter the prompt.
 await q('update public.warpcore_publications set prepared_at=$1 where story_key=$2',['2025-01-01',first.id]);
 await q('update public.warpcore_publications set prepared_at=$1 where story_key=any($2::text[])',['2026-02-01',[nextA.id,nextB.id]]);
 const filler=Array.from({length:384},(_,i)=>make(1000+i,'🦷'.repeat(110)+String.fromCharCode(34,92).repeat(110)+' Headline '+i));
 await seed(...filler);
 await q(`insert into public.warpcore_publications(account_did,story_key,state,record_payload,record_key,content_hash,prepared_at)
 select $1,s,'published','{}'::jsonb,right(s,13),s,'2026-01-01'::timestamptz
 from unnest($2::text[]) s`,[account,filler.map(c=>c.id)]);
 const [{bytes}]=await q(`select octet_length(jsonb_agg(jsonb_build_object('storyKey',item->>'storyKey',
  'headline',item->'candidateContext'->0->>'text','url',item->'candidateContext'->0->>'url'))::text) as bytes
 from agent_verification.history_rows()`);
 assert.ok(bytes>100000,'fixture must exceed the rejected SQL projection size');
 const [{digest}]=await q('select agent_verification.history_hash() as digest');
 const oldDuplicate=await review([make(9,'Reused original URL under a new headline',first.sourceUrl)]);
 const window=oldDuplicate.coverage;
 assert.equal(window.snapshotHash,digest);
 assert.equal(window.coverageMode,'recent-bounded-v1');
 assert.equal(window.complete,false);
 assert.equal(window.totalCount,387);
 assert.equal(window.includedCount,window.entries.length);
 assert.ok(window.includedCount>2&&window.includedCount<128,'wire ceiling must leave real prompt headroom');
 assert.equal(window.omittedCount,window.totalCount-window.includedCount);
 assert.ok(new TextEncoder().encode(JSON.stringify(JSON.stringify(window.entries))).byteLength<=48000);
 assert.deepEqual(window.entries.slice(0,4).map(c=>c.storyKey),[nextA.id,nextB.id,filler[0].id,filler[1].id],'newest first, stable key tie break');
 assert.ok(!window.entries.some(c=>c.storyKey===first.id||c.url===first.sourceUrl));
 assert.equal((await q('select relay_count from shadow_agent.source_link_reviews where run_id=$1',[oldDuplicate.runId]))[0].relay_count,0,'full-history exact URL admission must reject an omitted duplicate');
 const changed=await review([make(10,'Fresh candidate with old history drift')],{changeHistory:()=>q("update public.warpcore_candidates set text='Corrected omitted evidence' where story_key=$1",[first.id])});
 assert.deepEqual(changed.coverage.entries,window.entries,'omitted history change does not touch prompt entries');
 assert.equal((await q('select current_at_commit from shadow_agent.source_link_reviews where run_id=$1',[changed.runId]))[0].current_at_commit,false);
 assert.ok(!(await read()).some(row=>row.story_key===key(10)),'full snapshot drift suppresses admission');
 // Preserve the existing dispatch fence. A fresh invocation after completion
 // cannot create an additional reserved/dispatched attempt for this review.
 await oldDuplicate.invoke();
 assert.equal((await q('select count(*)::int n from shadow_agent.attempts where run_id=$1',[oldDuplicate.runId]))[0].n,1);
 const distinct=make(11,'Apollo 11');
 await review([distinct]);
 assert.equal((await read()).find(row=>row.story_key===distinct.id)?.state,'prepared');

 // Synthetic verify votes confirm each real candidate survives selection for
 // the full verifier. Older workers can still send exact legacy drafts, so
 // test the server-side guard separately from the new renderer.
 const releases=[
  make(12,'agent-pkg-gaia-v0.3.14\nFlagship agent 0.3.14','https://github.com/amd/gaia/releases/tag/agent-pkg-gaia-v0.3.14'),
  make(13,'v2.1.353\nSkills from MCP servers are now generally available','https://github.com/anthropics/claude-code/releases/tag/v2.1.353'),
  make(14,'v0.40.25-rc0: Add muse-glimmer-1.5 (#20680)','https://github.com/ollama/ollama/releases/tag/v0.40.25-rc0'),
  make(15,'v0.40.25: Add muse-glimmer-1.5 (#20680)','https://github.com/ollama/ollama/releases/tag/v0.40.25'),
  make(16,'Headline: Claude Code v2.1.353','https://example.com/version-headline'),
  make(17,'Changes to the Vulkan backend','https://github.com/ggml-org/llama.cpp/pull/12535'),
 ];
 for(let start=0;start<releases.length;start+=2){
  const batch=releases.slice(start,start+2);
  const {runId:releaseRun}=await review(batch);
  const stored=await q("select decision->>'action' as action from shadow_agent.decisions where run_id=$1 order by ordinal",[releaseRun]);
  assert.deepEqual(stored,batch.map(()=>({action:'verify'})),'no release decision is lost after a blocked relay');
  for(const entry of batch){
   const [{proof}]=await q("select shadow_agent.source_link_capture($1,$2,public.warpcore_curator_snapshot($2)->>'evidence_hash') as proof",[releaseRun,entry.id]);
   assert.ok(proof,'the legacy candidate satisfies upstream quote/provenance gates');
   const createdAt=new Date().toISOString();
   const relay=directRelay(entry,entry.discoveryText.split('\n')[0],createdAt);
   const [{admitted}]=await q('select shadow_agent.admit_source_link($1,$2,$3,$4) as admitted',[releaseRun,entry.id,createdAt,relay]);
   assert.equal(admitted,false,entry.discoveryText);
  }
 }
 assert.ok(!(await read()).some(row=>releases.some(entry=>entry.id===row.story_key)),'the release fixture produces no public record');
 // Migrate the real disposable schema after the legacy-mode tests.
 await load('../supabase/functions/news-agent/sql/shadow-producer.sql');
 await load('../supabase/functions/news-agent/sql/verification-jobs.sql');
 const finishWithReason=await fs.readFile(new URL('../supabase/migrations/20261118175407_warpcore_interest_policy_and_reasons.sql',import.meta.url),'utf8');
 await db.exec(finishWithReason.split('do $$')[0]+'commit;');
 await db.exec("create table shadow_agent.health_progress(entity text,entity_id text,created_at timestamptz,progressed_at timestamptz,primary key(entity,entity_id));");
 await load('../supabase/migrations/20261123051515_unpaid_verification_source_recovery.sql');
 await db.exec(`update shadow_agent.producer_settings set policy_version='2026-11-21.1',enabled=false;
 update shadow_agent.runs set lease_until=null,state=state||jsonb_build_object('phase','complete')
 where state->>'storageKind'='paged-v1';`);
 await load('../supabase/migrations/20261224193000_warpcore_current_batch.sql');
 await q("update public.warpcore_publications set state='published' where state='prepared'");
 const enlarge=Array.from({length:1200},(_,i)=>({
  ...make(2000+i,'Pre-cutover historical evidence marker '+i+' '+'x'.repeat(550)),
  sourceCreatedAt:'2024-01-01T00:00:00Z'
 }));
 await seed(...enlarge);
 const archiveKeys=enlarge.map(c=>c.id);
 await q(`insert into public.warpcore_publications(account_did,story_key,state,record_payload,record_key,content_hash,prepared_at)
 select $1,s,'published','{}'::jsonb,right(s,13),s,'2024-01-01'::timestamptz
 from unnest($2::text[]) s`,[account,archiveKeys]);
 const [archive]=await q(`select count(*)::int rows,
  sum(octet_length(c.text)+octet_length(c.source_url))::int bytes
  from public.warpcore_publications p join public.warpcore_candidates c using(story_key)
  where p.account_did=$1 and p.state='published' and p.story_key=any($2::text[])`,[account,archiveKeys]);
 assert.ok(archive.rows>1090,'archive exceeds the production row baseline');
 assert.ok(archive.bytes>582000,'archived candidate text and links exceed the old 500,000-byte limit and production baseline');
 const releasesNow=[
  make(30,'Project enables offline inference on the Example X2','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.0'),
  make(31,'Project makes memory tuning available directly through its remote console','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.1'),
  make(32,'Project introduces an accessibility tool','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.2'),
  make(33,'Project enables offline inference on previously unsupported Y3','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.3'),
  make(34,'Project releases a separate deployment integration','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.4'),
  make(35,'Offline inference arrives on the X2, same announcement from a second source','https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.5')
 ];
 const batchRun=await seed(...releasesNow),batchBodies=[];
 await q("update shadow_agent.runs set state=jsonb_set(state,'{policyVersion}',to_jsonb($2::text)) where id=$1",[batchRun,CURRENT_BATCH_POLICY_VERSION]);
 const current=()=>runPagedShadowInvocation({runId:batchRun,config:cfg,fetchPage:async({cursor})=>cursor?[]:releasesNow,
  query:(sql,args)=>db.query(sql.replace(/shadow_agent\.(paged_link_[a-z]+)/,'public.warpcore_shadow_$1'),args),
  fetcher:async(_url,{body})=>{
   const req=JSON.parse(body),modelData=JSON.parse(req.messages[1].content);
   batchBodies.push(modelData);
   assert.equal(modelData.policyVersion,CURRENT_BATCH_POLICY_VERSION);
   assert.equal('priorCoverage' in modelData,false);
   assert.doesNotMatch(body,/Pre-cutover historical evidence marker|Historic evidence/);
   assert.doesNotMatch(req.messages[0].content,/Read all published|Compare against priorCoverage/);
   assert.equal('max_price' in req.provider,false);
   if(batchBodies.length===2){
    assert.equal(modelData.currentBatch.entries[0].storyKey,releasesNow[0].id);
    await q("update public.warpcore_candidates set text='Changed prior sync, unrelated to current comparison' where story_key=$1",[enlarge[0].id]);
   }
   return Response.json({id:'scope-fixture-'+batchBodies.length,model,provider:'Cerebras',
    usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4,cost:.01},choices:[{finish_reason:'stop',message:{content:JSON.stringify({decisions:Object.fromEntries(
     modelData.candidates.map(c=>[c.id,{rating:c.id===releasesNow[5].id&&modelData.currentBatch.entries.length?'skip':'verify_i2_r2',reason:'Synthetic current run comparison'}])
    )})}}]});
  }
 },{pageSteps:2,reviewBatchSize:16,releaseLeaseOnSuccess:true,sourceLinkSelection:true,currentBatchOnly:true});
 await current();await current();await current();await current();
 assert.equal(batchBodies.length,2);
 assert.equal(batchBodies[0].currentBatch.entries.length,0);
 assert.deepEqual(batchBodies[1].currentBatch.entries.map(e=>e.storyKey),releasesNow.slice(0,5).map(e=>e.id));
 assert.deepEqual((await q("select decision->>'action' action from shadow_agent.decisions where run_id=$1 order by ordinal",[batchRun])).map(d=>d.action),['verify','verify','verify','verify','verify','skip']);
 assert.equal((await q("select count(*)::int n from shadow_agent.source_link_reviews where run_id=$1 and current_at_commit",[batchRun]))[0].n,2);
 assert.ok(!(await read()).some(row=>releasesNow.some(c=>c.id===row.story_key)));

 // The selected predecessor was saved already. The next full verification
 // receives its same-run selection without sending any old ledger entries.
 await q(`insert into public.warpcore_publications(account_did,story_key,state,record_payload,record_key,content_hash,prepared_at)
 values($1,$2,'published','{}',right($2,13),$2,'2024-01-01')`,[account,releasesNow[0].id]);
 await q("update shadow_agent.verification_settings set enabled=true,submit_enabled=true,job_limit_credits=.3");
 const rpcNames={
  warpcore_verification_claim:[],warpcore_curator_snapshot:['p_story'],warpcore_verification_batch:['p_job','p_lease','p_evidence_hash'],
  warpcore_verification_reserve:['p_job','p_lease','p_hash','p_max','p_metadata'],warpcore_verification_dispatch:['p_job','p_lease'],
  warpcore_verification_settle:['p_job','p_lease','p_status','p_cost','p_audit'],warpcore_agent_issue_receipt:['p_material'],
  warpcore_verification_finish:['p_job','p_lease','p_status','p_receipt','p_reason'],warpcore_verification_handoff:['p_job','p_lease']
 };
 let verifiedCalls=0;
 const verified=await runVerificationInvocation({config:{...cfg,expectedProvider:'Cerebras',allowedSourceHosts:['github.com']},currentBatchOnly:true,
  rpc:async(name,args)=>{
   const fields=rpcNames[name];assert.ok(fields,name);
   return (await q('select public.'+name+'('+fields.map((_,i)=>'$'+(i+1)).join(',')+') as value',fields.map(key=>args[key])))[0].value;
  },
  evidenceFetcher:async url=>{
   assert.equal(url,'https://api.github.com/repos/lemonade-sdk/lemonade/releases/tags/v100.1.1');
   return Response.json({html_url:releasesNow[1].sourceUrl,tag_name:'v100.1.1',draft:false,prerelease:false,
    published_at:new Date(Date.now()-1000).toISOString(),body:'This release adds remote console memory tuning. Users can adjust memory settings without restarting the service.'});
  },
  modelFetcher:async(_url,{body})=>{
   verifiedCalls++;
   const req=JSON.parse(body),input=JSON.parse(req.messages[1].content),roles=input.sources[0].quoteRoles;
   assert.equal('history' in input,false);
   assert.deepEqual(input.currentBatch.entries.map(row=>row.storyKey),[releasesNow[0].id]);
   assert.doesNotMatch(body,/PriorCoverage|Pre-cutover historical evidence marker|Changed prior sync/);
   await q("update public.warpcore_candidates set text='Another unrelated ledger revision' where story_key=$1",[enlarge[1].id]);
   const result={action:'approve',editorial:{political:false,summary:'The remote console adds memory tuning.',
    whyItMatters:'Changes no longer require a service restart.',change:'Memory tuning from the remote console.',evidenceIds:[input.evidence[0].id]},
    publicationDate:new Date().toISOString().slice(0,10),scopeReason:'Tools for remote inference tuning.',changeReason:'A distinct tuning feature.',
    dedupReason:'Different from hardware support.',supports:{summary:roles.content[0],whyItMatters:roles.content[0],change:roles.content[0],publicationDate:roles.publicationDate[0]}};
   return Response.json({id:'verified-current-batch',model,provider:'Cerebras',usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5,cost:.01},
    choices:[{finish_reason:'stop',message:{content:JSON.stringify({result})}}]});
  }
 });
 assert.equal(verifiedCalls,1,JSON.stringify(verified));
 assert.equal(verified.status,'submitted',JSON.stringify(verified));
 const [{material}]=await q('select material from agent_verification.receipts where id=$1',[verified.receiptId]);
 assert.equal(material.policyVersion,CURRENT_BATCH_POLICY_VERSION);
 assert.equal((await q('select agent_verification.receipt_current($1) as current',[verified.receiptId]))[0].current,true);

 await assert.rejects(q('select public.warpcore_agent_history()'),/Legacy history is unavailable/);
 await assert.rejects(q('select public.warpcore_agent_issue_receipt($1)',[{...material,policyVersion:'2026-11-21.1'}]),/Invalid current batch receipt policy/);
 const unrelatedLegacy={...material,runId,policyVersion:'2026-11-21.1',requestSha256:createHash('sha256').update('legacy immutable fixture').digest('hex')};
 const [{digest:legacyHash}]=await q('select agent_verification.history_hash($1) as digest',[material.storyKey]);
 unrelatedLegacy.judgment={...material.judgment,historyHash:legacyHash};
 const [{legacyReceipt}]=await q('select public.warpcore_agent_issue_receipt($1) as "legacyReceipt"',[unrelatedLegacy]);
 await q("update public.warpcore_candidates set text='Unrelated ledger revision after both receipts' where story_key=$1",[enlarge[2].id]);
 assert.equal((await q('select agent_verification.receipt_current($1) as current',[legacyReceipt]))[0].current,false);
 assert.equal((await q('select agent_verification.receipt_current($1) as current',[verified.receiptId]))[0].current,true);
 await q("update shadow_agent.decisions set decision=jsonb_set(decision,'{action}','\"skip\"') where run_id=$1 and ordinal=1",[batchRun]);
 assert.equal((await q('select agent_verification.receipt_current($1) as current',[verified.receiptId]))[0].current,false);
 const [{retryAllowed}]=await q('select shadow_agent.in_verification_cohort($1) as "retryAllowed"',[runId]);
 assert.equal(retryAllowed,false,'prior discovery version cannot reenter the outstanding verification cohort');

 const rollingUrl='https://api-docs.deepseek.com/updates/';
 const dated=(date)=>candidateRow({uri:'urn:warpcore:official_html:deepseek_updates:'+encodeURIComponent(rollingUrl+'#date-'+date),
  source_type:'official_html',source_id:'deepseek_updates',actor:'DeepSeek',text:'Dated fixture update '+date,
  created_at:date+'T12:00:00Z',links:[rollingUrl]});
 const firstDate=await dated('2026-12-22'),nextDate=await dated('2026-12-23'),repeatDate=await dated('2026-12-22');
 assert.equal(firstDate.story_key,repeatDate.story_key);
 assert.notEqual(firstDate.story_key,nextDate.story_key);
 await q('select public.warpcore_ingest($1)',[[firstDate,nextDate,repeatDate]]);
 await q(`insert into public.warpcore_publications(account_did,story_key,state,record_payload,record_key,content_hash,prepared_at)
 values($1,$2,'published','{}',right($2,13),$2,'2024-01-01')`,[account,firstDate.story_key]);
 const [{repeated}]=await q("select agent_verification.exact_repeat($1,public.warpcore_curator_snapshot($1)->'evidence') repeated",[nextDate.story_key]);
 assert.equal(repeated,false,'trusted distinct rolling changelog dates must not collapse into one story');

 const exactConflict=make(36,'Same canonical X2 link under an alternate key',releasesNow[0].sourceUrl);
 await seed(exactConflict);
 assert.equal((await q("select agent_verification.exact_repeat($1,public.warpcore_curator_snapshot($1)->'evidence') repeated",[exactConflict.id]))[0].repeated,true);
 const nativeSubject='at://did:plc:fixtureabcdefghijklmnop/app.bsky.feed.post/nativeoriginal';
 const nativeEarlier=make(37,'First capture of the native record','https://publisher.example/news/native');
 await seed(nativeEarlier);
 await q('update public.warpcore_candidates set native_uri=$2 where story_key=$1',[nativeEarlier.id,nativeSubject]);
 await q(`insert into public.warpcore_publications(account_did,story_key,state,record_payload,record_key,content_hash,prepared_at)
 values($1,$2,'published','{}',right($2,13),$2,'2024-01-01')`,[account,nativeEarlier.id]);
 const [{nativeRepeat}]=await q('select agent_verification.exact_repeat($1,$2) as "nativeRepeat"',[key(38),
  [{url:'https://other.example/different-url',nativeUri:nativeSubject}]]);
 assert.equal(nativeRepeat,true,'same original record identity survives URL changes');

 // Replay retained feed entities against real admission after the current-batch migration.
 await load('../supabase/migrations/20261228190000_warpcore_source_link_entities.sql');
 const [{def}]=await q("select pg_get_functiondef('shadow_agent.admit_source_link(uuid,text,timestamptz,jsonb)'::regprocedure) as def");
 assert.match(def,/agent_verification[.]exact_repeat/);
 const retained=make(39,'Microsoft&#039;s OneDrive and SharePoint Team Now Codes With AI Agents');
 const multibyte=make(40,'Researchers&#x2019; tool &amp; its new &#x1F9EA; benchmark');
 const valid=[retained,multibyte];
 const rejected=[
  make(41,'Headline &#x3C;script&#x3E;'),
  make(42,'Headline &#10; another line'),
  make(43,'Headline https&#58;//other.example/'),
  make(44,'&nbsp;&#118;2.1.353')
 ];
 await review(valid);
 await review(rejected.slice(0,2));
 const {runId:rejectedRun}=await review(rejected.slice(2));
 const encodedVersion=rejected.at(-1);
 const [{proof}]=await q("select shadow_agent.source_link_capture($1,$2,public.warpcore_curator_snapshot($2)->>'evidence_hash') as proof",[rejectedRun,encodedVersion.id]);
 assert.ok(proof,'encoded version passes provenance before the render guard');
 const createdAt=new Date().toISOString();
 for(const attempted of ['\u00a0v2.1.353','v2.1.353']){
  const relay=directRelay(encodedVersion,attempted,createdAt);
  const [{admitted}]=await q('select shadow_agent.admit_source_link($1,$2,$3,$4) as admitted',[rejectedRun,encodedVersion.id,createdAt,relay]);
  assert.equal(admitted,false,'encoded whitespace cannot bypass the SQL version guard');
 }
 const posts=(await read()).filter(row=>valid.some(entry=>row.story_key===entry.id));
 assert.deepEqual(posts.map(row=>row.state),['prepared','prepared']);
 assert.deepEqual(posts.map(row=>row.record_payload.text),[
  "Microsoft's OneDrive and SharePoint Team Now Codes With AI Agents\n\n"+retained.sourceUrl,
  'Researchers’ tool & its new 🧪 benchmark\n\n'+multibyte.sourceUrl
 ]);
 for(const [i,row] of posts.entries()){
  const {byteStart,byteEnd}=row.record_payload.facets[0].index;
  assert.equal(Buffer.from(row.record_payload.text).subarray(byteStart,byteEnd).toString(),valid[i].sourceUrl);
 }
 assert.equal((await q('select text from public.warpcore_candidates where story_key=$1',[retained.id]))[0].text,retained.discoveryText);
 assert.ok(!(await read()).some(row=>rejected.some(entry=>entry.id===row.story_key)));

 await db.exec('set role anon');await assert.rejects(()=>q('select public.warpcore_shadow_paged_link_history($1,null,0)',[runId]),/permission/);
 console.log('PASS source-link selection and bounded over-limit history; exact omitted-URL dedup, full hash drift, one attempt, unchanged guarded sender');
}finally{await db.close();}
