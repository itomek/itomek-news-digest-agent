-- Preserve legacy receipt validation. Current model inputs cover one discovery run.
begin;
create function shadow_agent.current_batch_entries(p_run uuid,p_before bigint) returns jsonb
language sql stable set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('storyKey',c.candidate_id,
  'text',c.candidate->>'discoveryText','url',c.candidate->>'sourceUrl') order by c.ordinal),'[]'::jsonb)
 from shadow_agent.candidates c join shadow_agent.decisions d using(run_id,ordinal)
 where c.run_id=p_run and c.ordinal<p_before and d.decision->>'action'='verify'
$$;

create function agent_verification.lock_current_story(p_story text default null) returns void
language plpgsql set search_path='' as $$
begin
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'Verification requires READ COMMITTED';end if;
 if not pg_try_advisory_xact_lock(hashtextextended('warpcore_shared_admission_v1',0)) then
  raise exception 'Admission busy' using errcode='55P03';
 end if;
 if p_story is not null then
  perform 1 from public.warpcore_stories where story_key=p_story for update nowait;
 end if;
end $$;

create index if not exists warpcore_candidate_source_identity on public.warpcore_candidates(source_url)
where source_url is not null;
create index if not exists warpcore_candidate_native_identity on public.warpcore_candidates(native_uri)
where native_uri is not null;

-- The trusted DeepSeek adapter keys dated entries by their distinct origin
-- because they link to a shared rolling page.
create function agent_verification.dated_changelog(p_uri text,p_type text,p_url text) returns boolean
language sql immutable set search_path='' as $$
 select coalesce(p_type='official_html' and p_url='https://api-docs.deepseek.com/updates/'
  and p_uri ~ '^urn:warpcore:official_html:deepseek_updates:https%3A%2F%2Fapi-docs[.]deepseek[.]com%2Fupdates%2F%23date-[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
$$;

-- Collectors canonicalize source URLs before storage. Match exact published
-- or pending identities anywhere in the ledger, outside model context.
create function agent_verification.exact_repeat(p_story text,p_evidence jsonb) returns boolean
language sql stable set search_path='' as $$
 select exists(
  select 1 from jsonb_array_elements(p_evidence) target
  join public.warpcore_candidates earlier
   on (earlier.source_url in (target->>'url',target->>'nativeUrl')
    and not agent_verification.dated_changelog(earlier.uri,earlier.source_type,earlier.source_url)
    and not agent_verification.dated_changelog(target->>'id',target->>'sourceType',target->>'url')
    or earlier.native_uri=target->>'nativeUri')
  where earlier.story_key<>p_story and (
   exists(select 1 from public.warpcore_publications p where p.story_key=earlier.story_key
    and p.state in ('prepared','sending','uncertain','manual_review','published'))
   or exists(select 1 from public.warpcore_curator_inbox i where i.story_key=earlier.story_key
    and i.state in ('pending','leased'))
  )
 )
$$;

create function shadow_agent.current_batch_hash(p_run uuid,p_before bigint,p_evidence text default null) returns text
language sql stable set search_path='' as $$
 select encode(sha256(convert_to(jsonb_build_object(
  'run',p_run,'before',p_before,'evidence',p_evidence,
  'selected',shadow_agent.current_batch_entries(p_run,p_before),
  'targets',coalesce((select jsonb_agg(c.candidate order by c.ordinal)
   from shadow_agent.candidates c where c.run_id=p_run and (p_evidence is null or c.ordinal=p_before)), '[]'::jsonb)
 )::text,'UTF8')),'hex')
$$;

create function shadow_agent.prepare_current_batch(p_run uuid,p_lease uuid,p_revision bigint,p_reviewed bigint,p_at timestamptz,p_slots integer) returns jsonb
language plpgsql set search_path='' as $$
declare entries jsonb:=shadow_agent.current_batch_entries(p_run,p_reviewed);digest text;
begin
 if octet_length(to_jsonb(entries::text)::text)>120000 then
  return jsonb_build_object('coverageMode','current-batch-v1','complete',false);
 end if;
 digest:=shadow_agent.current_batch_hash(p_run,p_reviewed);
 insert into shadow_agent.source_link_reviews as previous(run_id,revision,lease,history_hash,prepared_at,slots)
 values(p_run,p_revision+1,p_lease,digest,p_at,p_slots)
 on conflict(run_id,revision) do update set lease=excluded.lease,history_hash=excluded.history_hash,
  prepared_at=excluded.prepared_at,slots=excluded.slots where previous.attempt_id is null;
 if not found then raise exception 'Current batch already reserved';end if;
 return jsonb_build_object('coverageMode','current-batch-v1','snapshotComplete',true,'snapshotHash',digest,
  'entries',entries,'complete',true,'slots',p_slots,'preparedAt',to_char(p_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end $$;

create function shadow_agent.in_verification_cohort(p_run uuid) returns boolean
language sql stable set search_path='' as $$
 select not exists(select 1 from shadow_agent.producer_settings where singleton and policy_version='2026-12-24.1')
 or exists(select 1 from shadow_agent.runs where id=p_run and state->>'policyVersion'='2026-12-24.1')
$$;

create function agent_verification.current_receipt_hash(p_material jsonb) returns text
language sql stable set search_path='' as $$
 select shadow_agent.current_batch_hash(c.run_id,c.ordinal,p_material->>'evidenceHash')
 from shadow_agent.candidates c join shadow_agent.decisions d using(run_id,ordinal)
 join shadow_agent.runs r on r.id=c.run_id
 where c.run_id=(p_material->>'runId')::uuid and c.candidate_id=p_material->>'storyKey'
  and r.state->>'policyVersion'='2026-12-24.1' and d.decision->>'action'='verify'
$$;

create function public.warpcore_verification_batch(p_job uuid,p_lease uuid,p_evidence_hash text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j shadow_agent.verification_jobs; before_ordinal bigint; s jsonb; entries jsonb;
begin
 perform shadow_agent.verification_lock();
 select v.* into j from shadow_agent.verification_jobs v join shadow_agent.runs child on child.id=v.child_run_id
 join shadow_agent.runs parent on parent.id=v.ranking_run_id
 where v.id=p_job and v.status='pending' and not v.quarantined and parent.state->>'policyVersion'='2026-12-24.1'
  and child.lease_token=p_lease and child.lease_until>clock_timestamp();
 if not found then return null;end if;
 perform agent_verification.lock_current_story(j.story_key);
 s:=public.warpcore_curator_snapshot(j.story_key);
 if p_evidence_hash is null or s->>'evidence_hash' is distinct from p_evidence_hash then return null;end if;
 select c.ordinal into before_ordinal from shadow_agent.candidates c join shadow_agent.decisions d using(run_id,ordinal)
 where c.run_id=j.ranking_run_id and c.candidate_id=j.story_key and d.decision->>'action'='verify';
 if not found then return null;end if;
 if agent_verification.exact_repeat(j.story_key,s->'evidence') then return jsonb_build_object('exactRepeat',true);end if;
 entries:=shadow_agent.current_batch_entries(j.ranking_run_id,before_ordinal);
 if octet_length(to_jsonb(entries::text)::text)>120000 then return jsonb_build_object('complete',false);end if;
 return jsonb_build_object('complete',true,'entries',entries,
  'snapshotHash',shadow_agent.current_batch_hash(j.ranking_run_id,before_ordinal,p_evidence_hash));
end $$;

revoke all on function shadow_agent.current_batch_entries(uuid,bigint),shadow_agent.current_batch_hash(uuid,bigint,text),
 shadow_agent.prepare_current_batch(uuid,uuid,bigint,bigint,timestamptz,integer),shadow_agent.in_verification_cohort(uuid),
 agent_verification.lock_current_story(text),agent_verification.exact_repeat(text,jsonb),agent_verification.dated_changelog(text,text,text),
 agent_verification.current_receipt_hash(jsonb),public.warpcore_verification_batch(uuid,uuid,text)
 from public,anon,authenticated,service_role;
grant execute on function public.warpcore_verification_batch(uuid,uuid,text) to service_role;

-- Replace only reviewed anchors to preserve OIDs, grants, and live capacity.
create function pg_temp.replace_once(definition text,anchor text,replacement text) returns text
language plpgsql set search_path='' as $$
begin
 if length(definition)-length(replace(definition,anchor,''))<>length(anchor) then
  raise exception 'Unexpected cutover anchor: %',anchor;
 end if;
 return replace(definition,anchor,replacement);
end $$;

do $$
declare definition text; active_policy text; strict_guard text; claim_anchor text;
begin
 select policy_version into active_policy from shadow_agent.producer_settings where singleton for update;
 if active_policy is distinct from '2026-11-21.1' then raise exception 'Unexpected producer policy';end if;
 if exists(select 1 from shadow_agent.producer_settings where enabled)
  or exists(select 1 from shadow_agent.verification_settings where enabled)
  or exists(select 1 from shadow_agent.runs where lease_until>clock_timestamp() or
   state->>'storageKind'='paged-v1' and state->>'phase' in ('scan','review','reviewing')) then
  raise exception 'Pause and drain the worker before switching comparison policy';
 end if;

 definition:=pg_get_functiondef('public.warpcore_shadow_paged_link_history(uuid,uuid,bigint)'::regprocedure);
 definition:=pg_temp.replace_once(definition,$old$ perform agent_verification.lock_history();
 digest:=agent_verification.history_hash();$old$,$new$ if r.state->>'policyVersion'='2026-12-24.1' then
  perform agent_verification.lock_current_story();
 else
  perform agent_verification.lock_history();
  digest:=agent_verification.history_hash();
 end if;$new$);
 execute pg_temp.replace_once(definition,' with history as (',$new$ if r.state->>'policyVersion'='2026-12-24.1' then
  return shadow_agent.prepare_current_batch(p_run,p_lease,p_revision,(r.state->>'reviewedCount')::bigint,prepared_at,slots);
 end if;
 with history as ($new$);

 definition:=pg_get_functiondef('public.warpcore_shadow_paged_link_commit(uuid,uuid,bigint,jsonb,text,jsonb)'::regprocedure);
 definition:=pg_temp.replace_once(definition,' perform agent_verification.lock_history();',$new$ if r.state->>'policyVersion'='2026-12-24.1' then
  perform agent_verification.lock_current_story();
 else
  perform agent_verification.lock_history();
 end if;$new$);
 execute pg_temp.replace_once(definition,' fresh:=agent_verification.history_hash()=bound.history_hash;',$new$ fresh:=case when r.state->>'policyVersion'='2026-12-24.1'
  then shadow_agent.current_batch_hash(p_run,(r.state->>'reviewedCount')::bigint)
  else agent_verification.history_hash() end=bound.history_hash;$new$);

 definition:=pg_get_functiondef('shadow_agent.source_link_capture(uuid,text,text)'::regprocedure);
 execute pg_temp.replace_once(definition,$old$where prior.source_url=capture.source_url and prior.story_key<>p_story$old$,$new$where prior.source_url=capture.source_url and prior.story_key<>p_story
    and not agent_verification.dated_changelog(capture.uri,capture.source_type,capture.source_url)
    and not agent_verification.dated_changelog(prior.uri,prior.source_type,prior.source_url)$new$);

 definition:=pg_get_functiondef('shadow_agent.admit_source_link(uuid,text,timestamptz,jsonb)'::regprocedure);
 execute pg_temp.replace_once(definition,' captured:=proof->''evidence'';',$new$ captured:=proof->'evidence';
 if agent_verification.exact_repeat(p_story,jsonb_build_array(captured)) then return false;end if;$new$);

 definition:=pg_get_functiondef('public.warpcore_agent_history(text)'::regprocedure);
 execute pg_temp.replace_once(definition,' perform agent_verification.lock_history();',$new$ if exists(select 1 from shadow_agent.producer_settings where singleton and policy_version='2026-12-24.1') then
  raise exception 'Legacy history is unavailable under current comparison policy';
 end if;
 perform agent_verification.lock_history();$new$);

 definition:=pg_get_functiondef('public.warpcore_agent_issue_receipt(jsonb)'::regprocedure);
 definition:=pg_temp.replace_once(definition,' perform agent_verification.lock_history(m->>''storyKey'');',$new$ if m->>'policyVersion' is distinct from '2026-12-24.1' and exists(
  select 1 from shadow_agent.runs parent where parent.id=(m->>'runId')::uuid and parent.state->>'policyVersion'='2026-12-24.1'
 ) then raise exception 'Invalid current batch receipt policy';end if;
 if m->>'policyVersion'='2026-12-24.1' then
  perform agent_verification.lock_current_story(m->>'storyKey');
 else
  perform agent_verification.lock_history(m->>'storyKey');
 end if;$new$);
 execute pg_temp.replace_once(definition,$old$ or j->>'historyHash' is distinct from agent_verification.history_hash(m->>'storyKey')$old$,$new$ or j->>'historyHash' is distinct from (case when m->>'policyVersion'='2026-12-24.1'
  then agent_verification.current_receipt_hash(m) else agent_verification.history_hash(m->>'storyKey') end)
 or m->>'policyVersion'='2026-12-24.1' and agent_verification.exact_repeat(m->>'storyKey',s->'evidence')$new$);

 definition:=pg_get_functiondef('agent_verification.receipt_current(uuid)'::regprocedure);
 definition:=pg_temp.replace_once(definition,' perform agent_verification.lock_history(r.material->>''storyKey'');',$new$ if r.material->>'policyVersion'='2026-12-24.1' then
  perform agent_verification.lock_current_story(r.material->>'storyKey');
 else
  perform agent_verification.lock_history(r.material->>'storyKey');
 end if;$new$);
 definition:=pg_temp.replace_once(definition,$old$ return s->>'evidence_hash'=r.material->>'evidenceHash' and s->'evidence'=r.evidence$old$,$new$ return s->>'evidence_hash' is not distinct from r.material->>'evidenceHash'
 and s->'evidence' is not distinct from r.evidence$new$);
 execute pg_temp.replace_once(definition,$old$ and r.material->'judgment'->>'historyHash'=agent_verification.history_hash(r.material->>'storyKey');$old$,$new$ and case when r.material->>'policyVersion'='2026-12-24.1' then
  coalesce(r.material->'judgment'->>'historyHash'=agent_verification.current_receipt_hash(r.material),false)
  and not agent_verification.exact_repeat(r.material->>'storyKey',s->'evidence')
 else r.material->'judgment'->>'historyHash'=agent_verification.history_hash(r.material->>'storyKey') end;$new$);

 definition:=pg_get_functiondef('shadow_agent.next_verification_candidate()'::regprocedure);
 execute pg_temp.replace_once(definition,$old$ and d.decision->>'action'='verify'$old$,$new$ and d.decision->>'action'='verify'
 and shadow_agent.in_verification_cohort(r.id)$new$);

 definition:=pg_get_functiondef('public.warpcore_verification_claim()'::regprocedure);
 execute pg_temp.replace_once(definition,$old$ select * into j from shadow_agent.verification_jobs where status='pending' and not quarantined order by id limit 1;$old$,$new$ select * into j from shadow_agent.verification_jobs where status='pending' and not quarantined
 and shadow_agent.in_verification_cohort(ranking_run_id) order by id limit 1;$new$);

 if to_regclass('shadow_agent.verification_source_retry_candidates') is not null then
  definition:=pg_get_viewdef('shadow_agent.verification_source_retry_candidates'::regclass);
  execute 'create or replace view shadow_agent.verification_source_retry_candidates with(security_invoker=true) as
   select v.* from ('||rtrim(definition,E';\n ')||') v
   join shadow_agent.verification_jobs j on j.id=v.job_id
   where shadow_agent.in_verification_cohort(j.ranking_run_id)';
  definition:=pg_get_functiondef('shadow_agent.unpaid_verification_retry_available()'::regprocedure);
  execute pg_temp.replace_once(definition,'where status=''pending'' and not quarantined)',
   'where status=''pending'' and not quarantined and shadow_agent.in_verification_cohort(ranking_run_id))');
 end if;

 definition:=pg_get_functiondef('public.warpcore_shadow_select_run()'::regprocedure);
 strict_guard:='settings.policy_version is distinct from ''2026-11-21.1''';
 if position(strict_guard in definition)>0 then
  definition:=pg_temp.replace_once(definition,strict_guard,'settings.policy_version is distinct from ''2026-12-24.1''');
 else
  definition:=pg_temp.replace_once(definition,'''2026-11-21.1''))','''2026-11-21.1'',''2026-12-24.1''))');
 end if;
 definition:=pg_temp.replace_once(definition,
  'where status=''pending'' and not quarantined order by id limit 1)',
  'where status=''pending'' and not quarantined and shadow_agent.in_verification_cohort(ranking_run_id) order by id limit 1)');
 claim_anchor:='where v.status=''pending'' and not v.quarantined and r.lease_until';
 if length(definition)-length(replace(definition,claim_anchor,''))<>2*length(claim_anchor) then
  raise exception 'Unexpected pending recovery predicates';
 end if;
 definition:=replace(definition,claim_anchor,
  'where v.status=''pending'' and not v.quarantined and shadow_agent.in_verification_cohort(v.ranking_run_id) and r.lease_until');
 execute definition;
 if to_regprocedure('shadow_agent.create_validation_run(text,numeric)') is not null then
  definition:=pg_get_functiondef('shadow_agent.create_validation_run(text,numeric)'::regprocedure);
  execute replace(definition,'2026-11-21.1','2026-12-24.1');
 end if;
 update shadow_agent.producer_settings set policy_version='2026-12-24.1' where singleton;
end $$;
commit;
