// One frozen discovery run. Include every selected predecessor or defer.
export const CURRENT_BATCH_POLICY_VERSION='2026-12-24.1';
export const CURRENT_BATCH_WIRE_BYTES=120000;
const sha=/^[a-f0-9]{64}$/;
const bytes=new TextEncoder();

export function projectCurrentBatch(batch){
 if(!batch||!sha.test(batch.snapshotHash??'')||batch.complete!==true||!Array.isArray(batch.entries))throw Error('Incomplete current batch context');
 const ids=new Set();
 const entries=batch.entries.map(item=>{
  if(!item||!sha.test(item.storyKey??'')||ids.has(item.storyKey)||typeof item.text!=='string'||!item.text.trim()||item.text.length>1600||typeof item.url!=='string'||item.url.length>2048)throw Error('Invalid current batch entry');
  let url;try{url=new URL(item.url);}catch{throw Error('Invalid current batch URL');}
  if(url.protocol!=='https:'||url.href!==item.url||url.username||url.password||url.port)throw Error('Invalid current batch URL');
  ids.add(item.storyKey);
  return {storyKey:item.storyKey,text:item.text,url:item.url};
 });
 if(bytes.encode(JSON.stringify(JSON.stringify(entries))).byteLength>CURRENT_BATCH_WIRE_BYTES)throw Error('Current batch context exceeds request budget');
 return {snapshotHash:batch.snapshotHash,complete:true,entries};
}
