// Pure draft checks and formatting. Callers must bind evidence to a configured public
// publisher, an in-scope decision and the guarded publication pipeline.
const headlineTypes=new Set(['rss','official_html']);
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const bytes=new TextEncoder();

export const isGitHubReleaseTag=url=>/^https:\/\/(?:www\.)?github\.com\/[^/?#]+\/[^/?#]+\/releases\/tag\/[^/?#]+\/?(?:\?[^#]*)?$/i.test(url);

// Keep this in sync with the SQL source-link admission check. Match labels
// comprising a build or version, allowing a package name and release stage.
export const isVersionOnlyHeadline=headline=>typeof headline==='string'
 &&/^(?:[a-z][a-z0-9._ -]*[- ])?(?:[vb]\d+|\d+\.\d+)(?:\.\d+)*(?:[-+][a-z0-9._-]+)?(?: \([^)]{1,40}\)| (?:release candidate|release|beta|rc))?$/i.test(headline.trim().replace(/^Headline: /i,''));

// Captured feed titles may retain HTML references after XML parsing. Decode
// once, before checking the title and preparing the immutable transport.
// Keep the rendering rules in sync with shadow_agent.source_link_headline.
const headlineEntities={amp:'&',apos:"'",quot:'"',nbsp:'\u00a0',rsquo:'’',lsquo:'‘',rdquo:'”',ldquo:'“',ndash:'–',mdash:'—',hellip:'…',lt:'<',gt:'>'};
const headlineEntity=/&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[a-zA-Z][a-zA-Z0-9]*);/g;
function decodeHeadline(text){
 return text.replace(headlineEntity,(match,id)=>{
  if(id[0]!=='#')return Object.hasOwn(headlineEntities,id)?headlineEntities[id]:match;
  const codePoint=id[1].toLowerCase()==='x'?parseInt(id.slice(2),16):Number(id.slice(1));
  if(codePoint<1||codePoint>0x10ffff||(codePoint>=0xd800&&codePoint<=0xdfff))return match;
  return String.fromCodePoint(codePoint);
 });
}

export function sourceLinkDraft(evidence,articleExcerpt){
 if(evidence?.visibility!=='public'||!headlineTypes.has(evidence.sourceType)||typeof evidence.text!=='string'||typeof evidence.url!=='string')throw Error('Source-link requires captured public publisher evidence');
 // These collectors serialize the normalized captured headline as the first
 // line. Any optional publisher excerpt comes from the article reader.
 const decodedHeadline=decodeHeadline(evidence.text.split(/\r?\n/,1)[0].trim());
 if(!decodedHeadline.trim()||decodedHeadline.search(headlineEntity)!==-1||/[<>\u2028\u2029\p{Cc}\p{Bidi_Control}]/u.test(decodedHeadline)||/\b(?:https?:\/\/|www\.)/i.test(decodedHeadline))throw Error('Source-link headline has unsupported formatting');
 const headline=decodedHeadline.trim();
 let link;
 try{link=new URL(evidence.url);}catch{throw Error('Source-link requires a canonical HTTPS URL');}
 if(link.protocol!=='https:'||link.href!==evidence.url||link.username||link.password||link.port||link.hash)throw Error('Source-link requires a canonical HTTPS URL');
 if(isGitHubReleaseTag(link.href)||isVersionOnlyHeadline(headline))throw Error('Source-link release requires full verification');
 const fits=text=>bytes.encode(text).length<=3000&&[...segmenter.segment(text)].length<=300;
 const base=headline+'\n\n';
 const excerpt=typeof articleExcerpt==='string'&&articleExcerpt===articleExcerpt.trim()&&articleExcerpt.length>=36&&articleExcerpt.length<=180
  &&articleExcerpt.split(' ').length<=25&&!/[<>\p{Cc}\p{Bidi_Control}]/u.test(articleExcerpt)&&!/\b(?:https?:\/\/|www\.)/i.test(articleExcerpt)?articleExcerpt+'\n\n':'';
 const prefix=excerpt&&fits(base+excerpt+link.href)?base+excerpt:base;
 const text=prefix+link.href;
 const byteEnd=bytes.encode(text).length;
 if(!fits(text))throw Error('Source-link draft exceeds Bluesky limits');
 return {mode:'source_link',text,link:{uri:link.href,byteStart:bytes.encode(prefix).length,byteEnd},factsVerified:false};
}
