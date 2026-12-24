import test from 'node:test';
import assert from 'node:assert/strict';
import {CURRENT_BATCH_POLICY_VERSION,projectCurrentBatch} from './current-batch.mjs';
import {buildReviewRequest} from './evaluation.mjs';
import {requestProfileForModel} from './model-profiles.mjs';
import {serializeReviewBody} from './openrouter.mjs';

const model='openai/gpt-oss-120b';
const cfg={model,allowedModels:[model],maxOutputTokens:4096,requestProfile:requestProfileForModel(model,'2026-11-17.6')};
const earlier={storyKey:'a'.repeat(64),text:'The processor gains new offline inference support.',url:'https://publisher.example/new-processor'};
const candidate={id:'b'.repeat(64),sourceUrl:'https://publisher.example/follow-up',sourceType:'rss',sourceCreatedAt:'2026-12-24T12:00:00.000Z',discoveryText:'A substantial new capability with relevant evidence.'};
const batch={snapshotHash:'c'.repeat(64),complete:true,entries:[earlier]};

test('discovery wire context matches the frozen current batch in both routing modes',()=>{
 for(const relayHeadlines of [true,false]){
  const request=buildReviewRequest([candidate],cfg,{currentBatch:batch,relayHeadlines});
  const serialized=JSON.parse(serializeReviewBody(request,{onePassHeadlines:relayHeadlines,currentBatchOnly:true}));
  const input=JSON.parse(serialized.messages[1].content);
  assert.equal(input.policyVersion,CURRENT_BATCH_POLICY_VERSION);
  assert.deepEqual(input.currentBatch,batch);
  assert.doesNotMatch(serialized.messages[0].content,/Read all published|Compare against priorCoverage/);
  assert.equal(Object.hasOwn(serialized.provider,'max_price'),!relayHeadlines);
  input.currentBatch.entries[0].unrelatedPastArticle='must not reach the provider';
  request.messages[1].content=JSON.stringify(input);
  assert.throws(()=>serializeReviewBody(request,{onePassHeadlines:relayHeadlines,currentBatchOnly:true}),e=>e.code==='unsupported_request');
 }
 const archivedRequest=buildReviewRequest([candidate],cfg);
 assert.throws(()=>serializeReviewBody(archivedRequest,{currentBatchOnly:true}),e=>e.code==='unsupported_request');
});

test('current batch entry and escaped byte bounds never silently truncate',()=>{
 assert.throws(()=>projectCurrentBatch({...batch,complete:false}),/Incomplete/);
 assert.throws(()=>projectCurrentBatch({...batch,entries:[earlier,earlier]}),/Invalid/);
 const entries=Array.from({length:120},(_,i)=>({...earlier,storyKey:i.toString(16).padStart(64,'0'),text:'🦷"'.repeat(400)}));
 assert.throws(()=>projectCurrentBatch({...batch,entries}),/exceeds request budget/);
});
