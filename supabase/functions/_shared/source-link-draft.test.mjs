import test from 'node:test';
import assert from 'node:assert/strict';
import * as renderer from './source-link-draft.mjs';
const source={visibility:'public',sourceType:'rss',url:'https://publisher.example/updates/release',text:'Example Publisher announces a new processor\nEarlier rumors said it might ship in spring.'};
test('link-only draft renders the captured headline and original link, with no extra claims', ()=>{
 const draft=renderer.sourceLinkDraft(source);
 assert.equal(draft.mode,'source_link');
 assert.equal(draft.text,'Example Publisher announces a new processor\n\n'+source.url);
 assert.deepEqual(draft.link,{uri:source.url,byteStart:new TextEncoder().encode('Example Publisher announces a new processor\n\n').length,byteEnd:new TextEncoder().encode(draft.text).length});
 assert.equal(draft.factsVerified,false);
});
test('link-only draft rejects sources without a known collector headline format', ()=>{
 for(const s of [{...source,visibility:'private'},{...source,sourceType:'bluesky'},{...source,sourceType:'hn'},{...source,sourceType:'newsletter'},{...source,text:''},{...source,text:'<script>Not a headline</script>'}])assert.throws(()=>renderer.sourceLinkDraft(s),/Source-link/);
});
test('link-only draft preserves Unicode link offsets and refuses to cut a headline', ()=>{
 const row={...source,sourceType:'official_html',text:'Example: café researchers 🧪 announce a result'};
 const result=renderer.sourceLinkDraft(row);
 assert.equal(new TextDecoder().decode(new TextEncoder().encode(result.text).slice(result.link.byteStart,result.link.byteEnd)),row.url);
 assert.throws(()=>renderer.sourceLinkDraft({...row,text:'x'.repeat(300)}),/Source-link/);
});
test('link-only draft cannot substitute a different destination or embed a second link', ()=>{
 for(const row of [{...source,url:'http://publisher.example/'},{...source,url:'https://login:password@publisher.example/'},{...source,url:'https://publisher.example/releases#fragment'},{...source,text:'Headline https://unrelated.example/'},{...source,text:'Headline\u202E reordered'}])assert.throws(()=>renderer.sourceLinkDraft(row),/Source-link/);
});

test('the configured RSS parser supplies a headline without fetching the linked article', async ()=>{
 const {parseFeed}=await import('../news-collect/rss.mjs');
 const now=Date.parse('2026-11-23T15:00:00Z');
 const xml='<rss><channel><item><title>Example Publisher ships a new tool</title><link>'+source.url+'</link><pubDate>Mon, 23 Nov 2026 14:00:00 GMT</pubDate><description><![CDATA[<p>Unneeded full-page evidence for this format.</p>]]></description></item></channel></rss>';
 const [capture]=parseFeed(xml,{url:'https://publisher.example/feed',label:'Example Publisher'},now);
 const draft=renderer.sourceLinkDraft({...capture,sourceType:'rss'});
 assert.equal(draft.text,'Example Publisher ships a new tool\n\n'+source.url);
});

test('optional publisher excerpt is inserted without moving or changing the destination', ()=>{
 const detail='The new processor ships in Europe next month.';
 const draft=renderer.sourceLinkDraft(source,detail);
 assert.equal(draft.text,'Example Publisher announces a new processor\n\n'+detail+'\n\n'+source.url);
 assert.equal(new TextDecoder().decode(new TextEncoder().encode(draft.text).slice(draft.link.byteStart,draft.link.byteEnd)),source.url);
});

test('malformed or over-budget optional excerpt still renders the title and original link', ()=>{
 const baseline=renderer.sourceLinkDraft(source);
 for(const detail of ['Visit https://other.example/ now.', 'Hidden\u202E content', 'Two\nlines.', '<p>markup</p>', 'x'.repeat(181), 'x '.repeat(26)])
  assert.deepEqual(renderer.sourceLinkDraft(source,detail),baseline);
 const long={...source,text:'x'.repeat(215)};
 assert.deepEqual(renderer.sourceLinkDraft(long,'The new processor ships in stores across the US next month.'),renderer.sourceLinkDraft(long));
});

test('raw GitHub tag links require verification even with a descriptive title',()=>{
 const tag='https://github.com/example/tool/releases/tag/v3.1.4';
 const evidence={...source,url:tag,text:'v3.1.4 brings offline inference to a new device'};
 assert.throws(()=>renderer.sourceLinkDraft(evidence),/requires full verification/);
 assert.throws(()=>renderer.sourceLinkDraft({...evidence,url:tag+'/?source=rss'}),/requires full verification/);
 assert.equal(renderer.sourceLinkDraft({...evidence,url:source.url}).text,evidence.text+'\n\n'+source.url);
});
test('publisher version and package labels are insufficient even when a snippet is available',()=>{
 for(const text of ['Version 0.3.14','agent-pkg-gaia-v0.3.14','v2.1.353','Headline: v2.1.353','v0.40.25-rc0','Build b12535','Claude Code v2.1.353','v1.2.3 (release candidate)']){
  assert.throws(()=>renderer.sourceLinkDraft({...source,text},'A release note from the publisher.'),/requires full verification/);
 }
});

test('ordinary numbered headlines keep their exact publisher text',()=>{
 for(const text of ['Apollo 11','Route 66','CUDA 13 adds support for new hardware']){
  assert.equal(renderer.sourceLinkDraft({...source,text}).text,text+'\n\n'+source.url);
 }
});

test('link-only draft decodes retained publisher entities before computing transport offsets',()=>{
 const examples=[
  ["Microsoft&#039;s OneDrive and SharePoint Team Now Codes With AI Agents","Microsoft's OneDrive and SharePoint Team Now Codes With AI Agents"],
  ["PlayStation&#039;s New Privacy Policy Lets Sony Train AI on Player Data","PlayStation's New Privacy Policy Lets Sony Train AI on Player Data"],
  ["(PR) HyperAccel to Showcase Samsung 4 nm LPU &#039;Bertha 500&#039; at CES 2027","(PR) HyperAccel to Showcase Samsung 4 nm LPU 'Bertha 500' at CES 2027"],
  ["Researchers&#x2019; results sound promising &amp; include a new &#x1F9EA; benchmark","Researchers’ results sound promising & include a new 🧪 benchmark"],
 ];
 for(const [text,headline] of examples){
  const draft=renderer.sourceLinkDraft({...source,text});
  assert.equal(draft.text,headline+'\n\n'+source.url);
  assert.equal(draft.link.byteStart,Buffer.byteLength(headline+'\n\n'));
 }
 for(const text of ['Headline &#x3C;script&#x3E;', 'Headline &#10; another line', 'Headline https&#58;//other.example/','&nbsp;&#118;2.1.353']){
  assert.throws(()=>renderer.sourceLinkDraft({...source,text}));
 }
});
