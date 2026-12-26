-- The selector filters the feed by source time, then checks decisions and
-- unresolved attempts by candidate ID across runs, without a leading run ID.
begin;
create index warpcore_candidates_source_created_at on public.warpcore_candidates(source_created_at);
create index candidates_candidate_id on shadow_agent.candidates(candidate_id);
commit;
