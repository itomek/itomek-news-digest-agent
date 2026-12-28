import {fetchCapturedEvidence} from './source-verification.mjs';
import {isApprovedPrimarySourceUrl} from './primary-source-policy.mjs';
const fail=()=>{throw Error('GitHub release evidence rejected');};
export const GITHUB_RELEASE_CAPTURE_KIND='github-release-v1';
const releaseStage=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/tag\/(v?\d+\.\d+\.\d+)(-rc\.?\d+)?$/;
const llamaCommitBuild=/^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/tag\/b\d+$/;

function capturedChange(text,tag){
 if(typeof text!=='string')return;
 const newline=text.indexOf('\n');
 if(newline<0)return;
 const body=text.slice(newline+1).trim().replace(/\s+/g,' ');
 if(!body)return;
 const headline=text.slice(0,newline).trim();
 const title=headline===tag?'':headline.startsWith(tag+': ')?headline.slice(tag.length+2):headline;
 return title+'\n'+body;
}

// Use only validated release captures and decisions from this discovery run.
export function releaseEditorialDeferral(source,evidence,currentBatch){
 if(!currentBatch||source.captureKind!==GITHUB_RELEASE_CAPTURE_KIND)return;
 if(llamaCommitBuild.test(source.url)){
  const release=JSON.parse(source.body);
  // llama.cpp's release-publish workflow posts master CI artifacts as
  // prereleases titled by commit count. Explicit project releases use vX.Y.Z.
  if(release.prerelease&&release.author?.login==='github-actions[bot]')return 'rolling_ci_build';
 }
 if(evidence.url!==source.url)return;
 const release=releaseStage.exec(source.url);
 if(!release)return;
 const change=capturedChange(evidence.text,release[2]+(release[3]??''));
 if(!change)return;
 for(const entry of currentBatch.entries){
  const earlier=releaseStage.exec(entry.url);
  if(!earlier||earlier[1].toLowerCase()!==release[1].toLowerCase()||earlier[2]!==release[2]||Boolean(earlier[3])===Boolean(release[3]))continue;
  // Discovery stores up to 800 characters. Matching a possibly truncated
  // excerpt would risk losing a material change outside the visible prefix.
  if(Array.from(entry.text).length<800&&capturedChange(entry.text,earlier[2]+(earlier[3]??''))===change)return 'same_batch_release_repeat';
 }
}
// PostgreSQL decodes JSON escapes when casting the raw API capture to jsonb.
// Check decoded keys and values as well as the unchanged raw body.
function validateDecodedJson(value,depth=0){
 if(depth>40)fail();
 if(typeof value==='string'){if(/\u0000|[\uD800-\uDFFF]/u.test(value))fail();return;}
 if(value&&typeof value==='object')for(const [key,child] of Object.entries(value)){validateDecodedJson(key,depth+1);validateDecodedJson(child,depth+1);}
}

export function githubReleaseIdentity(url){
 if(!isApprovedPrimarySourceUrl(url))fail();
 const match=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/tag\/([A-Za-z0-9._+~-]+)$/.exec(url);
 if(!match)fail();
 return {url,captureKind:GITHUB_RELEASE_CAPTURE_KIND,fetchedUrl:'https://api.github.com/repos/'+match[1]+'/releases/tags/'+match[2],tag:match[2]};
}
export function validateGithubReleaseCapture(source,evidence,now=new Date().toISOString()){
 const identity=githubReleaseIdentity(source?.url);
 if(typeof evidence?.sourceType!=='string'||evidence.sourceType==='bluesky'||evidence?.visibility!=='public'||source.evidenceId!==evidence.id||![evidence.url,...(evidence.sourceLinks??[])].includes(identity.url)||source.captureKind!==identity.captureKind||source.fetchedUrl!==identity.fetchedUrl||typeof source.body!=='string'||new TextEncoder().encode(source.body).length>100000)fail();
 let data;try{data=JSON.parse(source.body);}catch{fail();}
 validateDecodedJson(data);
 if(!data||typeof data!=='object'||Array.isArray(data)||data.html_url!==identity.url||data.tag_name!==identity.tag||data.draft!==false||typeof data.prerelease!=='boolean'||typeof data.body!=='string'||typeof data.published_at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(data.published_at))fail();
 const date=Date.parse(data.published_at),time=Date.parse(now);
 if(!Number.isFinite(date)||!Number.isFinite(time)||date>time+300000||date<time-7*86400000||new Date(date).toISOString().slice(0,10)!==data.published_at.slice(0,10))fail();
 return {publicationDate:new Date(date).toISOString().slice(0,10),prerelease:data.prerelease};
}
export async function fetchGithubReleaseEvidence({url,evidence,fetcher,maxBytes=100000,timeoutMs=10000,now=()=>new Date().toISOString()}={}){
 const {tag,...identity}=githubReleaseIdentity(url);
 if(evidence?.visibility!=='public'||typeof evidence.sourceType!=='string'||evidence.sourceType==='bluesky'||typeof evidence.id!=='string'||![evidence.url,...(evidence.sourceLinks??[])].includes(url))fail();
 const fetched=await fetchCapturedEvidence({url:identity.fetchedUrl,evidence:{id:evidence?.id,url:identity.fetchedUrl,sourceType:'github-public-release-lookup',visibility:'public',sourceLinks:[]},config:{enabled:true,allowedHosts:['api.github.com'],maxBytes,timeoutMs:Math.min(timeoutMs,10000)},fetcher});
 if(fetched.contentType!=='application/json')fail();
 const source={evidenceId:evidence?.id,...identity,contentSha256:fetched.contentSha256,fetchedAt:fetched.fetchedAt,body:fetched.body};
 validateGithubReleaseCapture(source,evidence,now());return Object.freeze(source);
}
