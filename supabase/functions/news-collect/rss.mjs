import {XMLParser,XMLValidator} from 'fast-xml-parser';
// Reviewed public publisher destinations only; no arbitrary DNS names or redirects.
const MOTORSPORT_F1='https://www.motorsport.com/rss/f1/news/';
const F1_FEEDS=new Set([MOTORSPORT_F1,'https://www.the-race.com/rss/']);
const FEEDS=new Set([
 'https://developer.apple.com/news/releases/rss/',
 'https://blog.google/rss/',
 'https://docs.cloud.google.com/static/feeds/fs-release-notes.xml',
 'https://blogs.microsoft.com/feed/',
 'https://azure.microsoft.com/en-us/blog/feed/',
 'https://aws.amazon.com/about-aws/whats-new/recent/feed/',
 'https://simonwillison.net/atom/everything/',
 'https://www.interconnects.ai/feed',
 'https://cloudblog.withgoogle.com/rss/',
 'https://www.aboutamazon.com/rss/feed.rss',
'https://earendil.com/posts/feed.atom','https://openclaw.ai/rss.xml','https://blog.jetbrains.com/feed/','https://feed.infoq.com/Agents/news/','https://www.esa.int/rss/science.rss','https://spacenews.com/feed/','https://www.nasa.gov/feed/','https://developer.nvidia.com/blog/feed/','https://github.com/amd/gaia/releases.atom','https://research.google/blog/rss/',"https://www.intc.com/news-events/press-releases/rss","https://pytorch.org/blog/feed/","https://github.com/anthropics/claude-code/releases.atom","https://www.servethehome.com/feed/","https://www.techpowerup.com/rss/news","https://www.the-race.com/rss/",'https://ir.amd.com/news-events/press-releases/rss',MOTORSPORT_F1,'https://blogs.nvidia.com/feed/','https://supabase.com/rss.xml','https://firebase.blog/rss.xml','https://github.blog/feed/','https://newsroom.arm.com/feed','https://www.apple.com/newsroom/rss-feed.rss','https://www.pensburgh.com/rss/index.xml','https://www.formula1.com/en/latest/all.xml',"https://openai.com/news/rss.xml","https://blog.google/innovation-and-ai/technology/ai/rss/","https://deepmind.google/blog/rss.xml","https://mistral.ai/news/rss","https://rocm.blogs.amd.com/blog/atom.xml","https://huggingface.co/blog/feed.xml","https://github.com/lemonade-sdk/lemonade/releases.atom","https://github.com/ROCm/TheRock/releases.atom","https://github.com/ggml-org/llama.cpp/releases.atom","https://github.com/vllm-project/vllm/releases.atom","https://github.com/ollama/ollama/releases.atom","https://github.com/ml-explore/mlx/releases.atom","https://devblogs.microsoft.com/dotnet/feed/","https://devblogs.microsoft.com/visualstudio/feed/","https://newsroom.arm.com/feed","https://omarchy.org/news/rss.xml","https://milfordtownship.org/feed/","https://buckslib.org/feed/",'https://www.theverge.com/rss/index.xml','https://www.technologyreview.com/feed/']);
const array=v=>v===undefined?[]:Array.isArray(v)?v:[v];
const plain=v=>String(typeof v==='object'?v?.['#text']??'':v??'').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
function safe(raw){try{const u=new URL(raw);if(u.protocol!=='https:'||u.username||u.password||u.port||!u.hostname.includes('.')||/^\d|localhost|\.local$/.test(u.hostname)||u.hostname.startsWith('['))return null;return u.toString();}catch{return null;}}
// Lexical scan distinguishes XML markup from inert comments/CDATA/PI. Never
// remove overlapping regex regions: a comment can contain a fake CDATA opener.
function hasDeclaration(xml){
 let pos=0;
 while((pos=xml.indexOf('<',pos))!==-1){
  let end;
  if(xml.startsWith('<!--',pos)){end=xml.indexOf('-->',pos+4);if(end<0)return true;pos=end+3;}
  else if(xml.startsWith('<![CDATA[',pos)){end=xml.indexOf(']]>',pos+9);if(end<0)return true;pos=end+3;}
  else if(xml.startsWith('<?',pos)){end=xml.indexOf('?>',pos+2);if(end<0)return true;pos=end+2;}
  else {
   if(/^<!DOCTYPE|^<!ENTITY/i.test(xml.slice(pos,pos+10)))return true;
   let quote=null,closed=false;
   for(pos++;pos<xml.length;pos++){
    const ch=xml[pos];if(ch==='<')return true; // illegal in XML attributes too
    if(quote){if(ch===quote)quote=null;}
    else if(ch==='"'||ch==="'")quote=ch;
    else if(ch==='>'){pos++;closed=true;break;}
   }
   if(!closed)return true;
  }
 }
 return false;
}
// Feed URLs are trusted configuration, never taken from request bodies or items.
export function parseFeed(xml,config={},now=Date.now(),window=null,diagnostics={}){
 if(typeof xml!=='string'||new TextEncoder().encode(xml).length>1000000||hasDeclaration(xml)||XMLValidator.validate(xml)!==true)throw Error('Unsafe or invalid XML');
 const parsed=new XMLParser({ignoreAttributes:false,parseTagValue:false,processEntities:true}).parse(xml);
 if(window&&!Object.hasOwn(parsed.rss??{},'channel')&&!Object.hasOwn(parsed,'feed'))throw Error('Unrecognized feed document');
 const entries=parsed.rss?.channel?.item??parsed.feed?.entry;
 if(entries===undefined)return [];
 const out=[];
 for(const e of array(entries)){
 const link=typeof e.link==='string'?e.link:array(e.link).find(x=>!x['@_rel']||x['@_rel']==='alternate')?.['@_href'];
 const url=safe(link),published=Date.parse(e.pubDate??e.published??e.updated),title=plain(e.title);
 if(!url||!title)continue;
 if(!Number.isFinite(published)){diagnostics.malformedDates=true;continue;}
 if(published>(window?Date.parse(window.until):now+300000)||published<(window?Date.parse(window.since):now-7*86400000))continue;
 // Discovery filter only, never editorial verification or approval. Team names
 // must occur in the title; body mentions and driver-only stories are insufficient.
 if(F1_FEEDS.has(config.url)&&(!/\b(?:Haas|Cadillac|Mercedes)\b/i.test(title)||/\b(?:merchandise|merch|shirts?|t-shirts?|(?:team|baseball)\s+caps?|hoodies?|fashion|lifestyle|weddings?|girlfriends?|boyfriends?|vacations?|holidays?|shopping|discounts?)\b/i.test(title)))continue;
 const detail=plain(e.description??e.summary??e.content??e['content:encoded']);
 let headline=title;
 if(config.url==='https://developer.apple.com/news/releases/rss/'){
  const stable=/^iOS (\d+(?:\.\d+)*)(?: \([A-Za-z0-9]+\))?$/.exec(title);
  if(!stable)continue;
  headline='Apple releases iOS '+stable[1];
 }
 if(config.url==='https://docs.cloud.google.com/static/feeds/fs-release-notes.xml')headline='Firestore release notes for '+title;
 const text=[headline,detail].filter(Boolean).join('\n').slice(0,18000);
 out.push({id:plain(e.guid??e.id)||url,url,text,author:config.label||'RSS source',publishedAt:new Date(published).toISOString(),visibility:'public'});
 }
 return out;
}
const sourceError=(code,message)=>Object.assign(Error(message),{code});
const networkError=error=>sourceError(['TimeoutError','AbortError'].includes(error?.name)?'source_timeout':'source_network','Source request failed');
export async function collectRSS(config,fetcher=fetch,now=Date.now(),window=null,diagnostics={}){
 const url=safe(config?.url);if(!url||!FEEDS.has(url)||typeof config.label!=='string'||!config.label.trim())throw Error('Trusted labeled feed required');
 let r;
 try{r=await fetcher(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{Accept:'application/rss+xml, application/atom+xml, application/xml, text/xml'}});}
 catch(error){throw networkError(error);}
 if(!r.ok)throw sourceError(Number.isInteger(r.status)&&r.status>=100&&r.status<=599?`source_http_${r.status}`:'source_network','Invalid feed response');
 if(!(/(xml|rss|atom)/i.test(r.headers.get('content-type')||'')||(url==='https://mistral.ai/news/rss'&&/^text\/plain(?:;|$)/i.test(r.headers.get('content-type')||''))))throw sourceError('source_content_type','Invalid feed response');
 if(!r.body)throw sourceError('source_network','Missing source body');
 const reader=r.body.getReader(),chunks=[];let size=0;
 try{while(true){
  let result;try{result=await reader.read();}catch(error){throw networkError(error);}
  const {done,value}=result;if(done)break;size+=value.length;
  if(size>1000000)throw sourceError('source_body_limit','Feed too large');chunks.push(value);
 }}finally{await reader.cancel().catch(()=>{});}
 const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}
 try{return parseFeed(new TextDecoder().decode(bytes),config,now,window,diagnostics);}
 catch(error){throw Object.assign(error,{code:'source_parse_failed'});}
}

// A finite snapshot scan cannot certify retained, late, or re-dated history.
export async function collectRSSPage(config,fetcher=fetch,window={}){
 const since=Date.parse(window.since),until=Date.parse(window.until);
 if(!Number.isFinite(since)||!Number.isFinite(until)||since>until||window.cursor!=null)throw Error('Invalid sync window');
 const diagnostics={};
 const items=await collectRSS(config,fetcher,until,{since:new Date(0).toISOString(),until:window.until},diagnostics);
 const earliestAvailableAt=items.length?new Date(Math.min(...items.map(x=>Date.parse(x.publishedAt)))).toISOString():null;
 return {items,complete:true,cursor:null,earliestAvailableAt,coverageGap:true,gapReason:diagnostics.malformedDates?'malformed_source_dates':'finite_feed_history',fetchedCount:items.length};
}
