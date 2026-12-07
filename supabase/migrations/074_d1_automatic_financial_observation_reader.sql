-- Historical automatic financial observation reader. Evidence only: confers
-- no freshness, no signing permission. Mirrors 028's loader semantics.
begin;
set local search_path = '';

create function public.d1_load_automatic_financial_observation(
    p_request_id uuid, p_actor text, p_snapshot_hash text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_lookup jsonb; v_receipt jsonb;
begin
    -- Authenticate the live actor and pool binding even for missing evidence.
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    -- Like 070: live membership is required BEFORE any evidence read; a
    -- non-enrolled actor is denied even historical provenance (fail-closed).
    perform public.d1_require_issuance_service_scope(p_actor,
        (v_lookup ->> 'namespace')::uuid, v_lookup ->> 'pool');
    if p_snapshot_hash is null or p_snapshot_hash !~ '^[0-9a-f]{64}$' then
        raise exception 'invalid_automatic_financial_observation_lookup' using errcode = '22023';
    end if;
    select receipt into v_receipt from public.d1_automatic_financial_observations
        where request_id = p_request_id and snapshot_hash = p_snapshot_hash for update;
    if v_receipt is null then
        raise exception 'd1_automatic_financial_observation_not_found' using errcode = '22023';
    end if;
    -- Historical evidence of the (possibly rotated) original actor; reading it
    -- never reauthorizes that actor for new writes or freshness.
    return pg_catalog.jsonb_build_object('kind','d1_automatic_financial_observation_lookup','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace','network','TESTNET',
        'pool',v_lookup -> 'pool','transaction_hash',v_lookup #> '{transaction,transaction_hash}',
        'snapshot_hash',p_snapshot_hash,'observation',v_receipt);
end;
$$;
revoke all on function public.d1_load_automatic_financial_observation(uuid,text,text)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_load_automatic_financial_observation(uuid,text,text) to service_role;
commit;
