-- Dormant scoped automatic financial observations; legacy fresh-kind fence.
-- Not signing, claim or SDK proof; manual/B contracts unchanged.
begin;
set local search_path = '';

create table public.d1_automatic_financial_observations (
    request_id uuid primary key references public.d1_issuance_sequences(request_id),
    snapshot_hash text not null,
    receipt jsonb not null
);
alter table public.d1_automatic_financial_observations enable row level security;
revoke all on table public.d1_automatic_financial_observations from public, anon, authenticated, service_role;

-- Legacy fence via anchored source surgery (064 pattern): 029's exact body is
-- preserved byte-for-byte; only two kind fences are inserted. 028 is untouched.
do $fence$
declare
    v_signature constant text := 'public.d1_record_fresh_initial_financial_observation(uuid,text,jsonb)';
    v_body text; v_arguments text;
    v_old text[]; v_new text[];
    v_fence_top constant text := $f1$    -- Legacy fence: freshness is only for the genuine legacy kind.
    if p_snapshot is null or p_snapshot ->> 'kind' is distinct from 'd1_initial_financial_snapshot'
       or p_snapshot -> 'revision' is distinct from '1'::jsonb then
        raise exception 'invalid_initial_financial_observation' using errcode = '22023';
    end if;
$f1$;
    v_fence_saved constant text := $f2$
    -- Legacy fence: the saved body itself must be the genuine legacy kind.
    if v_saved ->> 'kind' is distinct from 'd1_initial_financial_snapshot'
       or v_saved -> 'revision' is distinct from '1'::jsonb then
        raise exception 'initial_financial_observation_conflict' using errcode = '23505';
    end if;
$f2$;
begin
    select p.prosrc, pg_catalog.pg_get_function_arguments(p.oid) into v_body, v_arguments
        from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure(v_signature);
    if v_body is null then
        raise exception 'unexpected_d1_initial_fresh_source' using detail = 'missing ' || v_signature;
    end if;
    v_old := array[E'    -- Same serialization boundary as018/028; do not change their historical APIs.',
        E'    v_saved := v_observation -> ''snapshot'';'];
    v_new := array[v_fence_top || E'\n' || v_old[1],
        v_old[2] || E'\n' || v_fence_saved];
    for i in 1..2 loop
        if pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_old[i], ''))
           <> pg_catalog.length(v_old[i]) then
            raise exception 'unexpected_d1_initial_fresh_source' using detail = 'anchor ' || i;
        end if;
        v_body := pg_catalog.replace(v_body, v_old[i], v_new[i]);
    end loop;
    execute pg_catalog.format('create or replace function public.d1_record_fresh_initial_financial_observation(%s) '
        || 'returns jsonb language plpgsql security definer set search_path = '''' as %L', v_arguments, v_body);
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure(v_signature)
        and p.prosrc = v_body) then
        raise exception 'unexpected_d1_initial_fresh_source' using detail = 'replacement mismatch';
    end if;
end;
$fence$;

-- Dormant automatic persistence: scoped, live-bound, replay-stable.
create function public.d1_record_automatic_financial_observation(
    p_request_id uuid, p_actor text, p_snapshot jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_lookup jsonb; v_fee jsonb; v_history jsonb; v_credit jsonb; v_evidence jsonb; v_input jsonb;
    v_hash text; v_previous jsonb; v_receipt jsonb; v_deadline timestamptz; v_now numeric;
    v_keys constant text[] := array['kind','revision','namespace','network','pool','requestId','actor','anchor',
        'observedAt','expiresAt','preparation','unsigned','feeInventory','historyState','creditState','creation',
        'account','successorEvidence','principalByAsset','fees','budget'];
begin
    if p_snapshot is null or pg_catalog.jsonb_typeof(p_snapshot) <> 'object'
       or p_snapshot ->> 'kind' is distinct from 'd1_automatic_financial_snapshot'
       or p_snapshot -> 'revision' is distinct from '1'::jsonb
       or pg_catalog.octet_length(p_snapshot::text) > 1048576
       or not (p_snapshot ?& v_keys) or (select count(*) from pg_catalog.jsonb_object_keys(p_snapshot)) <> 21 then
        raise exception 'automatic_financial_observation_unavailable' using errcode = '22023';
    end if;
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'automatic_financial_observation_isolation_required' using errcode = '25000';
    end if;
    v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_snapshot::text,'UTF8')),'hex');
    select receipt into v_previous from public.d1_automatic_financial_observations
        where request_id = p_request_id and snapshot_hash = v_hash for update;
    if v_previous is not null then
        return v_previous; -- Replay is evidence, never refreshed signing permission.
    end if;
    begin
        perform public.d1_require_issuance_service_scope(p_actor,
            (v_lookup ->> 'namespace')::uuid, v_lookup ->> 'pool');
        select p.input into v_input from public.d1_preparations p
            where p.request_id = p_request_id and p.input @> pg_catalog.jsonb_build_object(
                'request_id',p_request_id,'authorized_by',p_actor) for share;
        if not found then raise insufficient_privilege; end if;
    exception when insufficient_privilege or serialization_failure then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end;
    v_fee := public.d1_load_issuance_fee_commitments_automatic_core(p_request_id, p_actor);
    v_history := public.d1_load_transaction_history_state_automatic_core((v_lookup ->> 'namespace')::uuid, p_actor);
    v_credit := public.d1_load_operating_credit_state_automatic_core((v_lookup ->> 'namespace')::uuid, p_actor);
    v_evidence := public.d1_load_automatic_successor_evidence(p_actor, (v_lookup ->> 'namespace')::uuid,
        v_lookup ->> 'pool', p_request_id);
    select (input #>> '{request,deadline}')::timestamptz into strict v_deadline
        from public.d1_preparations where request_id = p_request_id;
    v_now := extract(epoch from pg_catalog.clock_timestamp());
    if (p_snapshot -> 'namespace') is distinct from (v_lookup -> 'namespace')
       or p_snapshot -> 'network' is distinct from '"TESTNET"'::jsonb
       or (p_snapshot -> 'pool') is distinct from (v_lookup -> 'pool')
       or (p_snapshot ->> 'requestId') is distinct from p_request_id::text
       or (p_snapshot ->> 'actor') is distinct from p_actor
       or (p_snapshot ->> 'actor') !~ '^G[A-Z2-7]{55}$'
       or pg_catalog.jsonb_typeof(p_snapshot -> 'observedAt') is distinct from 'number'
       or pg_catalog.jsonb_typeof(p_snapshot -> 'expiresAt') is distinct from 'number'
       or (p_snapshot ->> 'observedAt') !~ '^(0|[1-9][0-9]{0,15})$'
       or (p_snapshot ->> 'expiresAt') !~ '^(0|[1-9][0-9]{0,15})$'
       or (p_snapshot #>> '{anchor,closedAt}') is null
       or pg_catalog.jsonb_typeof(p_snapshot #> '{anchor,closedAt}') is distinct from 'number'
       or pg_catalog.jsonb_typeof(p_snapshot #> '{anchor,sequence}') is distinct from 'number'
       or pg_catalog.jsonb_typeof(p_snapshot -> 'creation') is distinct from 'object'
       or not ((p_snapshot -> 'creation') ?& array['kind','revision','namespace','network','pool','firstLedger','anchor','creation'])
       or (select count(*) from pg_catalog.jsonb_object_keys(p_snapshot -> 'creation')) <> 8
       or (p_snapshot -> 'creation' ->> 'kind') is distinct from 'd1_pool_creation_evidence'
       or (p_snapshot -> 'creation' -> 'revision') is distinct from '1'::jsonb
       or (p_snapshot -> 'creation' ->> 'namespace') is distinct from (p_snapshot ->> 'namespace')
       or (p_snapshot -> 'creation' ->> 'network') is distinct from 'TESTNET'
       or (p_snapshot -> 'creation' ->> 'pool') is distinct from (p_snapshot ->> 'pool')
       or (p_snapshot -> 'creation' -> 'firstLedger') is distinct from (v_history -> 'first_ledger')
       or (p_snapshot -> 'creation' -> 'anchor') is distinct from (p_snapshot -> 'anchor')
       or pg_catalog.jsonb_typeof(p_snapshot #> '{creation,creation}') is distinct from 'object'
       or (select count(*) from pg_catalog.jsonb_object_keys(p_snapshot #> '{creation,creation}')) <> 7
       or not ((p_snapshot #> '{creation,creation}') ?& array['transactionHash','operationId','operationIndex','ledger','closedAt','funder','startingBalanceStroops'])
       or (p_snapshot #>> '{creation,creation,transactionHash}') !~ '^[0-9a-f]{64}$'
       or (p_snapshot #>> '{creation,creation,operationId}') !~ '^[1-9][0-9]{0,19}$'
       or pg_catalog.jsonb_typeof(p_snapshot #> '{creation,creation,operationIndex}') is distinct from 'number'
       or (p_snapshot #>> '{creation,creation,ledger}') !~ '^(0|[1-9][0-9]{0,9})$'
       or (p_snapshot #>> '{creation,creation,ledger}')::numeric <> (p_snapshot -> 'creation' ->> 'firstLedger')::numeric
       or (p_snapshot #>> '{creation,creation,closedAt}') !~ '^(0|[1-9][0-9]{0,15})$'
       or (p_snapshot #>> '{creation,creation,funder}') !~ '^G[A-Z2-7]{55}$'
       or (p_snapshot #>> '{creation,creation,startingBalanceStroops}') !~ '^[1-9][0-9]{0,18}$'
       or p_snapshot -> 'preparation' is distinct from (v_lookup #> '{reservation,intent,preparation_input}')
       or (p_snapshot #>> '{unsigned,transactionHash}') is distinct from (v_lookup #>> '{transaction,transaction_hash}')
       or p_snapshot #> '{unsigned,reservation}' is distinct from (v_lookup -> 'reservation')
       or p_snapshot -> 'feeInventory' is distinct from (v_fee -> 'commitments')
       or p_snapshot -> 'historyState' is distinct from v_history
       or p_snapshot -> 'creditState' is distinct from v_credit
       or (v_history -> 'coverage_complete') is distinct from 'true'::jsonb
       or (v_history -> 'income_state') is distinct from (v_credit -> 'discovery_state')
       or (p_snapshot #>> '{successorEvidence,revision}') is distinct from '1'
       or (p_snapshot #>> '{successorEvidence,evidenceHash}') is distinct from (v_evidence ->> 'evidence_hash')
       or (p_snapshot #>> '{successorEvidence,entryCount}') is distinct from (v_evidence ->> 'entry_count')
       or p_snapshot -> 'anchor' is distinct from (v_evidence -> 'anchor')
       or (v_evidence -> 'history') is distinct from
           pg_catalog.jsonb_build_object('first_ledger',(v_history -> 'first_ledger'),
               'cursor',(v_history #> '{checkpoint,cursor}'),
               'page_count',(v_history -> 'page_count'),'record_count',(v_history -> 'record_count'))
       or (p_snapshot ->> 'observedAt')::numeric > v_now + 2
       or (p_snapshot ->> 'observedAt')::numeric + 2 < (p_snapshot #>> '{anchor,closedAt}')::numeric
       or (p_snapshot ->> 'expiresAt')::numeric <= (p_snapshot ->> 'observedAt')::numeric
       or (p_snapshot ->> 'expiresAt')::numeric > least((p_snapshot #>> '{anchor,closedAt}')::numeric + 30,
           extract(epoch from v_deadline))
       or v_now >= (p_snapshot ->> 'expiresAt')::numeric
       or v_now >= extract(epoch from v_deadline)
       or (p_snapshot #>> '{account,sequence}') is distinct from (v_lookup #>> '{reservation,observed_account_sequence}')
       or (p_snapshot #>> '{account,lastModifiedLedger}')::numeric > (p_snapshot #>> '{anchor,sequence}')::numeric then
        raise exception 'automatic_financial_observation_unavailable' using errcode = '22023';
    end if;
    perform public.d1_assert_automatic_financial_arithmetic(p_snapshot -> 'principalByAsset',
        p_snapshot -> 'account', p_snapshot -> 'fees', p_snapshot -> 'budget');
    if exists (select 1 from public.d1_automatic_financial_observations where request_id = p_request_id) then
        raise exception 'automatic_financial_observation_conflict' using errcode = '23505';
    end if;
    v_receipt := pg_catalog.jsonb_build_object('kind','d1_automatic_financial_observation','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace','network','TESTNET','pool',v_lookup -> 'pool',
        'transaction_hash',v_lookup #>> '{transaction,transaction_hash}','authorized_by',p_actor,
        'snapshot_hash',v_hash,'snapshot',p_snapshot);
    insert into public.d1_automatic_financial_observations values (p_request_id, v_hash, v_receipt);
    return v_receipt;
end;
$$;
revoke all on function public.d1_record_automatic_financial_observation(uuid,text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.d1_record_automatic_financial_observation(uuid,text,jsonb) to service_role;

-- Automatic freshness: every call revalidates, never blesses replay alone.
create function public.d1_record_fresh_automatic_financial_observation(
    p_request_id uuid, p_actor text, p_snapshot jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_lookup jsonb; v_observation jsonb; v_saved jsonb; v_now numeric;
begin
    if p_snapshot is null or p_snapshot ->> 'kind' is distinct from 'd1_automatic_financial_snapshot'
       or p_snapshot -> 'revision' is distinct from '1'::jsonb then
        raise exception 'automatic_financial_observation_unavailable' using errcode = '22023';
    end if;
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    v_observation := public.d1_record_automatic_financial_observation(p_request_id, p_actor, p_snapshot);
    v_saved := v_observation -> 'snapshot';
    -- Live scope recheck even for exact stored-hash replay: a revoked actor
    -- must never obtain freshness from historical evidence.
    perform public.d1_require_issuance_service_scope(p_actor,
        (v_lookup ->> 'namespace')::uuid, v_lookup ->> 'pool');
    v_now := extract(epoch from pg_catalog.clock_timestamp());
    if v_saved ->> 'kind' is distinct from 'd1_automatic_financial_snapshot'
       or v_now >= (v_saved ->> 'expiresAt')::numeric
       or (v_saved ->> 'observedAt')::numeric > v_now + 2 then
        raise exception 'automatic_financial_observation_expired' using errcode = '22023';
    end if;
    return pg_catalog.jsonb_build_object('kind','d1_fresh_automatic_financial_observation','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace','network','TESTNET','pool',v_lookup -> 'pool',
        'authorized_by',p_actor,'transaction_hash',v_observation -> 'transaction_hash',
        'snapshot_hash',v_observation -> 'snapshot_hash','validated_at',pg_catalog.floor(v_now)::bigint,
        'expires_at',v_saved -> 'expiresAt','observation',v_observation);
end;
$$;
revoke all on function public.d1_record_fresh_automatic_financial_observation(uuid,text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.d1_record_fresh_automatic_financial_observation(uuid,text,jsonb) to service_role;
commit;
