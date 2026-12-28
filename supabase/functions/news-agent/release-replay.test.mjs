import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {approveReview,createReviewPacket} from '../_shared/curation.mjs';
import {previewRecord} from '../_shared/publishing.mjs';
import {sourceLinkDraft} from '../_shared/source-link-draft.mjs';
import {buildReviewRequest} from './evaluation.mjs';
import {githubReleaseIdentity} from './github-release-verification.mjs';
import {buildVerificationRequest,validateVerificationResult} from './verification-contract.mjs';

const captures=JSON.parse(await readFile(new URL('./release-replay-cases.json',import.meta.url)));
const sha=value=>createHash('sha256').update(value).digest('hex');
const now='2026-12-28T20:05:00Z';
const publicationDate='2026-12-27';
const config={model:'openai/gpt-oss-120b',allowedModels:['openai/gpt-oss-120b'],maxOutputTokens:8192};
const evidence=({sourceUrl,sourceType,discoveryText})=>({
 id:sourceUrl,url:sourceUrl,sourceType,visibility:'public',text:discoveryText
});
const currentBatch=entries=>({snapshotHash:sha(JSON.stringify(entries)),complete:true,entries});

// The RSS excerpts are production captures. The API envelope and clock below
// are test data for exercising the actual verification and preview code.
function releaseInput(capture,notes,entries=[]){
 const {tag,...identity}=githubReleaseIdentity(capture.sourceUrl);
 const body=JSON.stringify({html_url:capture.sourceUrl,tag_name:tag,draft:false,prerelease:false,
  published_at:publicationDate+'T13:00:00Z',body:notes});
 const storyKey=sha(capture.sourceUrl);
 return {storyKey,evidenceHash:sha(capture.discoveryText),evidence:[evidence(capture)],now,
  currentBatch:currentBatch(entries),sources:[{...identity,evidenceId:capture.sourceUrl,
   contentSha256:sha(body),fetchedAt:now,body}]};
}

test('all seven captured release candidates are blocked from the headline renderer',()=>{
 for(const capture of captures){
  assert.throws(()=>sourceLinkDraft(evidence(capture)),/requires full verification/,capture.id);
 }
});

test('full verification rejects the actual bare GAIA and Claude Code release drafts',async()=>{
 for(const id of ['agent-pkg-gaia-v0.3.14','v2.1.353']){
  const capture=captures.find(row=>row.id===id);
  const input=releaseInput(capture,capture.discoveryText.split('\n').slice(1).join('\n'));
  // Reject before trusted attribution could hide that the summary is just a version.
  await assert.rejects(validateVerificationResult({action:'approve',editorial:{summary:id}},input),
   error=>error.code==='verification_post_unpublishable');
 }
});

test('both request builders use shared release eligibility and current-run comparison',()=>{
 const [claude,,ollamaRc,ollamaStable]=captures;
 const earlierSelections=[{storyKey:sha(ollamaRc.sourceUrl),text:ollamaRc.discoveryText,url:ollamaRc.sourceUrl}];
 const discovery=buildReviewRequest([claude,ollamaStable].map(capture=>({
  ...capture,discoveryText:capture.discoveryText.slice(0,800)
 })),config,{currentBatch:currentBatch(earlierSelections),relayHeadlines:true});
 const verification=buildVerificationRequest(releaseInput(ollamaStable,ollamaStable.discoveryText,earlierSelections),config);

 for(const request of [discovery,verification]){
  assert.match(request.messages[0].content,/SOFTWARE RELEASE ELIGIBILITY/);
  assert.match(request.messages[0].content,/end-to-end workload/);
  assert.match(request.messages[0].content,/microbenchmark/);
  const input=JSON.parse(request.messages[1].content);
  assert.deepEqual(input.currentBatch.entries,earlierSelections);
  assert.equal(Object.hasOwn(input,'priorCoverage'),false);
  assert.equal(Object.hasOwn(input,'history'),false);
 }
});

test('a supported capability with a versioned title survives the verified draft preview',async()=>{
 const capture={sourceUrl:'https://github.com/lemonade-sdk/lemonade/releases/tag/v100.1.0',sourceType:'rss',
  discoveryText:'v100.1.0: Offline inference on the Example X2'};
 const summary='Offline inference now runs on the Example X2.';
 const whyItMatters='No account or network connection is required.';
 const input=releaseInput(capture,summary+' '+whyItMatters);
 assert.throws(()=>sourceLinkDraft(evidence(capture)),/requires full verification/);
 const request=buildVerificationRequest(input,config);
 const [{quoteRoles}]=JSON.parse(request.messages[1].content).sources;
 const validated=await validateVerificationResult({
  action:'approve',editorial:{political:false,summary,whyItMatters,change:'Offline inference on Example X2',evidenceIds:[capture.sourceUrl]},
  publicationDate,scopeReason:'Practical local inference.',changeReason:'Newly supported offline workflow.',
  dedupReason:'No earlier selection in this discovery run.',
  supports:{summary:quoteRoles.content[0],whyItMatters:quoteRoles.content[0],change:quoteRoles.content[0],publicationDate:quoteRoles.publicationDate[0]}
 },input);
 const packet=await createReviewPacket({storyKey:input.storyKey,evidence:input.evidence,editorial:validated.editorial});
 const draft=await approveReview(packet,{factsVerified:true,meaningfulChange:true,scopeApproved:true,contentHash:packet.contentHash});
 const preview=await previewRecord(draft,input.now);
 assert.equal(preview.mode,'dry_run');
 assert.equal(preview.publishable,false);
 assert.equal(preview.text,'Lemonade reports: '+summary+'\n\n'+whyItMatters+'\n\n'+capture.sourceUrl);
});
