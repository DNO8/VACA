-- Private automatic signed transactions and one-shot claims. Mirrors 030/031
-- semantics on the automatic store; legacy paths unchanged. Not SDK/signature
-- or chain proof.
begin;
set local search_path = '';

-- Forward: the automatic observation store needs the composite unique key
-- the legacy 028 store already has, for 073's FK and replay lookups.
alter table public.d1_automatic_financial_observations
    add constraint d1_automatic_financial_observations_hash_key unique (request_id, snapshot_hash);

create table public.d1_automatic_signed_transactions (
    request_id uuid primary key references public.d1_unsigned_transactions(request_id),
    snapshot_hash text not null,
    receipt jsonb not null,
    foreign key (request_id, snapshot_hash)
        references public.d1_automatic_financial_observations(request_id, snapshot_hash)
);
alter table public.d1_automatic_signed_transactions enable row level security;
revoke all on table public.d1_automatic_signed_transactions from public, anon, authenticated, service_role;

create table public.d1_automatic_submission_attempts (
    request_id uuid primary key references public.d1_automatic_signed_transactions(request_id),
    attempt_id uuid not null unique,
    receipt jsonb not null
);
alter table public.d1_automatic_submission_attempts enable row level security;
revoke all on table public.d1_automatic_submission_attempts from public, anon, authenticated, service_role;

create function public.d1_load_automatic_signed_transaction(p_request_id uuid, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_lookup jsonb; v_transaction jsonb;
begin
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    select receipt into v_transaction from public.d1_automatic_signed_transactions
        where request_id = p_request_id for update;
    return pg_catalog.jsonb_build_object('kind','d1_automatic_signed_transaction_lookup','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace',
        'network','TESTNET','pool',v_lookup -> 'pool','transaction',v_transaction);
end;
$$;
revoke all on function public.d1_load_automatic_signed_transaction(uuid,text)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_load_automatic_signed_transaction(uuid,text) to service_role;

create function public.d1_record_automatic_signed_transaction(
    p_request_id uuid, p_actor text, p_snapshot_hash text, p_signed_xdr text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_signed jsonb; v_previous jsonb; v_lookup jsonb; v_observation jsonb;
    v_fresh jsonb; v_bytes bytea; v_receipt jsonb;
begin
    -- Live scope first: a revoked actor never reaches replay or new writes.
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    perform public.d1_require_issuance_service_scope(p_actor,
        (v_lookup ->> 'namespace')::uuid, v_lookup ->> 'pool');
    v_signed := public.d1_load_automatic_signed_transaction(p_request_id, p_actor);
    if p_snapshot_hash is null or p_snapshot_hash !~ '^[0-9a-f]{64}$'
       or p_signed_xdr is null or pg_catalog.octet_length(p_signed_xdr) not between 1 and 65536
       or p_signed_xdr !~ '^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' then
        raise exception 'invalid_signed_transaction' using errcode = '22023';
    end if;
    v_bytes := pg_catalog.decode(p_signed_xdr, 'base64');
    if pg_catalog.replace(pg_catalog.encode(v_bytes, 'base64'), E'\n', '') <> p_signed_xdr then
        raise exception 'invalid_signed_transaction' using errcode = '22023';
    end if;
    v_previous := v_signed -> 'transaction';
    if v_previous <> 'null'::jsonb then
        if v_previous ->> 'snapshot_hash' is distinct from p_snapshot_hash
           or v_previous ->> 'signed_xdr' is distinct from p_signed_xdr then
            raise exception 'automatic_signed_transaction_conflict' using errcode = '23505';
        end if;
        -- Immutable historical evidence; never new signing permission.
        return v_previous;
    end if;
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'automatic_signed_transaction_isolation_required' using errcode = '25000';
    end if;
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    if v_lookup -> 'reservation' = 'null'::jsonb then
        raise exception 'd1_issuance_sequence_not_found' using errcode = '22023';
    end if;
    if v_lookup -> 'transaction' = 'null'::jsonb then
        raise exception 'd1_unsigned_transaction_not_found' using errcode = '22023';
    end if;
    select receipt into v_observation from public.d1_automatic_financial_observations
        where request_id = p_request_id and snapshot_hash = p_snapshot_hash for update;
    if v_observation is null then
        raise exception 'd1_automatic_financial_observation_not_found' using errcode = '22023';
    end if;
    -- Freshness revalidates live state, owner, fees, history, credits and clock
    -- after all lock waits; replay alone never mints signing permission.
    v_fresh := public.d1_record_fresh_automatic_financial_observation(
        p_request_id, p_actor, v_observation -> 'snapshot');
    if v_fresh -> 'observation' is distinct from v_observation
       or v_fresh ->> 'snapshot_hash' is distinct from p_snapshot_hash then
        raise exception 'automatic_financial_observation_conflict' using errcode = '23505';
    end if;
    v_receipt := pg_catalog.jsonb_build_object('kind','d1_automatic_signed_transaction_journal','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace','network','TESTNET',
        'pool',v_lookup -> 'pool','authorized_by',p_actor,
        'transaction_hash',v_lookup #> '{transaction,transaction_hash}',
        'snapshot_hash',p_snapshot_hash,'signed_xdr',p_signed_xdr,
        'envelope_hash',pg_catalog.encode(pg_catalog.sha256(v_bytes),'hex'),
        'reservation',v_lookup -> 'reservation');
    insert into public.d1_automatic_signed_transactions values (p_request_id, p_snapshot_hash, v_receipt);
    return v_receipt;
end;
$$;
revoke all on function public.d1_record_automatic_signed_transaction(uuid,text,text,text)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_record_automatic_signed_transaction(uuid,text,text,text) to service_role;

create function public.d1_load_automatic_submission_attempt(p_request_id uuid, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_lookup jsonb; v_attempt jsonb;
begin
    v_lookup := public.d1_load_automatic_signed_transaction(p_request_id, p_actor);
    select receipt into v_attempt from public.d1_automatic_submission_attempts
        where request_id = p_request_id for update;
    return pg_catalog.jsonb_build_object('kind','d1_automatic_submission_attempt_lookup','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace',
        'network','TESTNET','pool',v_lookup -> 'pool','attempt',v_attempt);
end;
$$;
revoke all on function public.d1_load_automatic_submission_attempt(uuid,text)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_load_automatic_submission_attempt(uuid,text) to service_role;

create function public.d1_claim_automatic_submission_attempt(
    p_request_id uuid, p_actor text, p_snapshot_hash text, p_attempt_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_lookup jsonb; v_attempt jsonb; v_unsigned jsonb; v_signed jsonb;
    v_observation jsonb; v_fresh jsonb; v_now numeric;
begin
    -- Live scope first: revoked actors never reach replay or new claims.
    v_unsigned := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    perform public.d1_require_issuance_service_scope(p_actor,
        (v_unsigned ->> 'namespace')::uuid, v_unsigned ->> 'pool');
    v_lookup := public.d1_load_automatic_submission_attempt(p_request_id, p_actor);
    v_attempt := v_lookup -> 'attempt';
    if v_attempt <> 'null'::jsonb then
        -- Never rearm: any later call acknowledges only the original row.
        return pg_catalog.jsonb_build_object('kind','d1_automatic_submission_claim','revision',1,
            'claimed',false,'attempt',v_attempt);
    end if;
    if p_snapshot_hash is null or p_snapshot_hash !~ '^[0-9a-f]{64}$' or p_attempt_id is null then
        raise exception 'invalid_submission_attempt' using errcode = '22023';
    end if;
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'automatic_submission_attempt_isolation_required' using errcode = '25000';
    end if;
    v_signed := public.d1_load_automatic_signed_transaction(p_request_id, p_actor) -> 'transaction';
    if v_signed = 'null'::jsonb then
        raise exception 'd1_automatic_signed_transaction_not_found' using errcode = '22023';
    end if;
    if v_signed ->> 'snapshot_hash' is distinct from p_snapshot_hash then
        raise exception 'automatic_signed_transaction_conflict' using errcode = '23505';
    end if;
    v_unsigned := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    if v_signed -> 'request_id' is distinct from v_lookup -> 'request_id'
       or v_signed -> 'namespace' is distinct from v_lookup -> 'namespace'
       or v_signed -> 'network' is distinct from v_lookup -> 'network'
       or v_signed -> 'pool' is distinct from v_lookup -> 'pool'
       or v_signed -> 'transaction_hash' is distinct from v_unsigned #> '{transaction,transaction_hash}'
       or v_signed -> 'reservation' is distinct from v_unsigned -> 'reservation' then
        raise exception 'automatic_financial_observation_conflict' using errcode = '23505';
    end if;
    select receipt into v_observation from public.d1_automatic_financial_observations
        where request_id = p_request_id and snapshot_hash = p_snapshot_hash for update;
    if v_observation is null then
        raise exception 'd1_automatic_financial_observation_not_found' using errcode = '22023';
    end if;
    -- Snapshot B may differ from signed A; freshness binds B to the same
    -- unsigned owner, fees, history and credits, rechecking clock after waits.
    v_fresh := public.d1_record_fresh_automatic_financial_observation(
        p_request_id, p_actor, v_observation -> 'snapshot');
    if v_fresh -> 'observation' is distinct from v_observation
       or v_fresh ->> 'snapshot_hash' is distinct from p_snapshot_hash then
        raise exception 'automatic_financial_observation_conflict' using errcode = '23505';
    end if;
    v_now := extract(epoch from pg_catalog.clock_timestamp());
    if v_now >= (v_fresh ->> 'expires_at')::numeric then
        raise exception 'automatic_financial_observation_expired' using errcode = '22023';
    end if;
    v_attempt := pg_catalog.jsonb_build_object('kind','d1_automatic_submission_attempt','revision',1,
        'request_id',p_request_id,'namespace',v_lookup -> 'namespace','network','TESTNET',
        'pool',v_lookup -> 'pool','authorized_by',p_actor,
        'transaction_hash',v_signed -> 'transaction_hash','envelope_hash',v_signed -> 'envelope_hash',
        'snapshot_hash',p_snapshot_hash,'attempt_id',p_attempt_id,
        'claimed_at',pg_catalog.floor(v_now)::bigint,'reservation',v_unsigned -> 'reservation');
    insert into public.d1_automatic_submission_attempts values (p_request_id, p_attempt_id, v_attempt)
        on conflict (attempt_id) do nothing;
    if not found then
        raise exception 'automatic_submission_attempt_conflict' using errcode = '23505';
    end if;
    if extract(epoch from pg_catalog.clock_timestamp()) >= (v_fresh ->> 'expires_at')::numeric then
        raise exception 'automatic_financial_observation_expired' using errcode = '22023';
    end if;
    return pg_catalog.jsonb_build_object('kind','d1_automatic_submission_claim','revision',1,
        'claimed',true,'attempt',v_attempt);
end;
$$;
revoke all on function public.d1_claim_automatic_submission_attempt(uuid,text,text,uuid)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_claim_automatic_submission_attempt(uuid,text,text,uuid) to service_role;

comment on table public.d1_automatic_signed_transactions is
    'Automatic opaque signed bytes with envelope SHA256. Not signature/XDR validation or fresh execution permission.';
comment on table public.d1_automatic_submission_attempts is
    'Automatic one-shot claim; unknown acknowledgement retains ownership. No retry/reset/release permission.';
commit;
