-- Decode retained HTML references before checking a captured headline.
-- The stored capture and the immutable publication transport stay distinct.
begin;
create function shadow_agent.source_link_headline(p_text text)
returns text language plpgsql immutable strict security invoker set search_path='' as $fn$
declare
 rendered text:='';
 parts text[];
 entity text;
 digits text;
 codepoint integer;
 pattern constant text:='&(#([xX][0-9a-fA-F]+|[0-9]+)|[a-zA-Z][a-zA-Z0-9]*);';
begin
 -- Consume text and the original entity tokens together to decode just once.
 for parts in select regexp_matches(p_text,'([^&]*)(?:'||pattern||'|(&)|$)','g') loop
  entity:=parts[2];
  rendered:=rendered||parts[1]||coalesce(parts[4],'');
  if entity is null then continue;end if;
  if left(entity,1)='#' then
   if left(parts[3],1) in ('x','X') then
    digits:=ltrim(substr(parts[3],2),'0');
    if length(digits) not between 1 and 6 then return null;end if;
    codepoint:=('x'||lpad(digits,6,'0'))::bit(24)::integer;
   else
    digits:=ltrim(parts[3],'0');
    if length(digits) not between 1 and 7 then return null;end if;
    codepoint:=digits::integer;
   end if;
   if codepoint between 1 and 31 or codepoint between 127 and 159
     or codepoint>1114111 or codepoint between 55296 and 57343 then return null;end if;
   rendered:=rendered||chr(codepoint);
  else
   entity:=case entity
    when 'amp' then '&' when 'apos' then chr(39) when 'quot' then '"'
    when 'nbsp' then chr(160) when 'rsquo' then '’' when 'lsquo' then '‘'
    when 'rdquo' then '”' when 'ldquo' then '“' when 'ndash' then '–'
    when 'mdash' then '—' when 'hellip' then '…' when 'lt' then '<' when 'gt' then '>'
   end;
   if entity is null then return null;end if;
   rendered:=rendered||entity;
  end if;
 end loop;
 if rendered ~ pattern then return null;end if;
 return rendered;
end $fn$;
revoke all on function shadow_agent.source_link_headline(text) from public,anon,authenticated,service_role;

-- Keep current-batch exact-repeat admission and all record binding checks.
do $migration$
declare
 definition text:=pg_get_functiondef('shadow_agent.admit_source_link(uuid,text,timestamptz,jsonb)'::regprocedure);
 assignment constant text:=$old$title:=public.warpcore_curator_trim(split_part(captured->>'text',chr(10),1));$old$;
 validation constant text:=$old$if title is null or title='' or title ~ '[<>[:cntrl:]]' or title ~ U&'[\061C$old$;
 version_guard constant text:=$old$ -- Recheck trusted evidence even when an older Edge worker supplies the draft.$old$;
begin
 if strpos(definition,assignment)=0 or strpos(definition,validation)=0 or strpos(definition,version_guard)=0 then
  raise exception 'Unexpected source-link admission definition';
 end if;
 definition:=replace(definition,assignment,$new$title:=shadow_agent.source_link_headline(public.warpcore_curator_trim(split_part(captured->>'text',chr(10),1)));$new$);
 definition:=replace(definition,validation,$new$if title is null or public.warpcore_curator_trim(title)='' or title ~ '[<>[:cntrl:]]' or title ~ U&'[\2028\2029\061C$new$);
 definition:=replace(definition,version_guard,$new$ title:=public.warpcore_curator_trim(title);
 -- Recheck trusted evidence even when an older Edge worker supplies the draft.$new$);
 execute definition;
end $migration$;
commit;
