// Real disposable SQL, one fabricated model call per invocation; no sender.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {deterministicTid} from '../supabase/functions/_shared/publishing.mjs';
import {sendPrepared,reconcile} from '../supabase/functions/_shared/sender.mjs';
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
   const prefix=entry.discoveryText.split('\n')[0]+'\n\n';
   const text=prefix+entry.sourceUrl;
   const record={$type:'app.bsky.feed.post',text,createdAt,facets:[{
    index:{byteStart:Buffer.byteLength(prefix),byteEnd:Buffer.byteLength(text)},
    features:[{$type:'app.bsky.richtext.facet#link',uri:entry.sourceUrl}]
   }]};
   const relay={storyKey:entry.id,record,recordKey:deterministicTid(entry.id,createdAt),
    contentHash:createHash('sha256').update(text).digest('hex')};
   const [{admitted}]=await q('select shadow_agent.admit_source_link($1,$2,$3,$4) as admitted',[releaseRun,entry.id,createdAt,relay]);
   assert.equal(admitted,false,entry.discoveryText);
  }
 }
 assert.ok(!(await read()).some(row=>releases.some(entry=>entry.id===row.story_key)),'the release fixture produces no public record');
 await db.exec('set role anon');await assert.rejects(()=>q('select public.warpcore_shadow_paged_link_history($1,null,0)',[runId]),/permission/);
 console.log('PASS source-link selection and bounded over-limit history; exact omitted-URL dedup, full hash drift, one attempt, unchanged guarded sender');
}finally{await db.close();}
