-- Dormant: no RPC or application privileges. Apply under postgres with schema DDL quiesced.
begin;
set local search_path = '';

create table public.d1_issuance_retirements (
    namespace uuid not null, request_id uuid primary key, receipt jsonb not null,
    foreign key (namespace, request_id) references public.d1_issuance_sequences(namespace, request_id)
);
create table public.d1_issuance_retirement_floors (
    namespace uuid primary key references public.d1_pools(namespace),
    consumed_sequence bigint not null check (consumed_sequence > 0)
);
alter table public.d1_issuance_retirements enable row level security;
alter table public.d1_issuance_retirement_floors enable row level security;
revoke all on public.d1_issuance_retirements, public.d1_issuance_retirement_floors
    from public, anon, authenticated, service_role;

create function public.d1_load_automatic_issuance_retirement_core(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid
) returns jsonb language plpgsql set search_path = '' as $$
declare v_receipt jsonb;
begin
    -- Same live membership -> current pool -> preparation -> provenance as 065.
    perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
    perform 1 from public.d1_preparations p
        where p.request_id = p_request_id and p.namespace = p_namespace
          and p.input ->> 'request_id' = p_request_id::text
          and p.input ->> 'authorized_by' = p_actor and p.input #>> '{payment,pool}' = p_pool for share;
    if not found then raise exception 'unauthorized_issuance_service_scope' using errcode = '42501'; end if;
    perform 1 from public.d1_automatic_preparations a
        where a.request_id = p_request_id and a.namespace = p_namespace
          and a.actor = p_actor and a.proof ->> 'pool' = p_pool for share;
    if not found then raise exception 'unauthorized_issuance_service_scope' using errcode = '42501'; end if;
    select receipt into v_receipt from public.d1_issuance_retirements where namespace = p_namespace and request_id = p_request_id;
    return v_receipt;
end;
$$;

create function public.d1_retire_automatic_issuance_sequence_core(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid, p_observation jsonb
) returns jsonb language plpgsql set search_path = '' as $$
declare
    v_receipt jsonb; v_anchor jsonb := p_observation -> 'anchor'; v_history jsonb; v_credit jsonb;
    v_binding jsonb; v_outcome jsonb; v_record jsonb; v_consumed bigint;
    v_sequence numeric; v_closed numeric; v_modified numeric; v_now numeric;
    v_fields constant text[] := array['namespace','pool','networkPassphrase','anchor','sequence','lastModifiedLedger'];
    v_head constant text[] := array['sequence','hash','closedAt'];
begin
    v_receipt := public.d1_load_automatic_issuance_retirement_core(p_actor, p_namespace, p_pool, p_request_id);
    if v_receipt is not null then
        if v_receipt -> 'observation' is distinct from p_observation then
            raise exception 'issuance_retirement_conflict' using errcode = '23505';
        end if;
        return v_receipt; -- Immutable replay does not inspect or change a successor.
    end if;
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'issuance_retirement_isolation_required' using errcode = '25000';
    end if;
    if (pg_catalog.jsonb_typeof(p_observation) = 'object' and p_observation ?& v_fields and p_observation - v_fields = '{}'
        and p_observation @> pg_catalog.jsonb_build_object('namespace',p_namespace,'pool',p_pool,'networkPassphrase','Test SDF Network ; September 2015')
        and pg_catalog.jsonb_typeof(v_anchor) = 'object' and v_anchor ?& v_head and v_anchor - v_head = '{}'
        and pg_catalog.jsonb_typeof(v_anchor -> 'hash') = 'string' and v_anchor ->> 'hash' ~ '^[0-9a-f]{64}$'
        and pg_catalog.jsonb_typeof(v_anchor -> 'sequence') = 'number' and pg_catalog.jsonb_typeof(v_anchor -> 'closedAt') = 'number'
        and pg_catalog.jsonb_typeof(p_observation -> 'lastModifiedLedger') = 'number'
        and pg_catalog.jsonb_typeof(p_observation -> 'sequence') = 'string' and p_observation ->> 'sequence' ~ '^(0|[1-9][0-9]{0,18})$') is not true then
        raise exception 'invalid_issuance_retirement_observation' using errcode = '22023';
    end if;
    v_sequence := (v_anchor ->> 'sequence')::numeric; v_closed := (v_anchor ->> 'closedAt')::numeric;
    v_modified := (p_observation ->> 'lastModifiedLedger')::numeric;
    if v_sequence not between 1 and 4294967295 or v_sequence <> pg_catalog.trunc(v_sequence)
       or v_closed not between 0 and 253402300799 or v_closed <> pg_catalog.trunc(v_closed)
       or v_modified not between 1 and 4294967295 or v_modified <> pg_catalog.trunc(v_modified)
       or (p_observation ->> 'sequence')::numeric > 9223372036854775807 then
        raise exception 'invalid_issuance_retirement_observation' using errcode = '22023';
    end if;

    -- 030/031/032 identity is the exact reservation, bytes, attempt and included
    -- transaction, not equality of journal writers. SQL evidence is opaque.
    v_binding := pg_catalog.jsonb_build_object('request_id',p_request_id,'namespace',p_namespace,'pool',p_pool,'network','TESTNET');
    select (s.receipt ->> 'transaction_sequence')::bigint, o.receipt, r.record into v_consumed, v_outcome, v_record
      from public.d1_active_issuance_sequences a
      join public.d1_issuance_sequences s using (namespace, request_id)
      join public.d1_unsigned_transactions u using (request_id)
      join public.d1_signed_transactions t using (request_id)
      join public.d1_submission_attempts m using (request_id)
      join public.d1_issuance_outcomes o using (request_id, attempt_id)
      join public.d1_transaction_records r on r.namespace = a.namespace and r.transaction_hash = m.receipt ->> 'transaction_hash'
      where a.namespace = p_namespace and a.request_id = p_request_id
        and s.receipt @> v_binding and u.receipt @> v_binding and t.receipt @> v_binding and m.receipt @> v_binding and o.receipt @> v_binding
        and u.receipt -> 'reservation' = s.receipt and t.receipt -> 'reservation' = s.receipt and m.receipt -> 'reservation' = s.receipt
        and m.receipt ->> 'attempt_id' = m.attempt_id::text and o.receipt ->> 'attempt_id' = m.attempt_id::text
        and t.receipt -> 'transaction_hash' = u.receipt -> 'transaction_hash' and m.receipt -> 'transaction_hash' = t.receipt -> 'transaction_hash'
        and o.receipt -> 'transaction_hash' = m.receipt -> 'transaction_hash' and r.record ->> 'transactionHash' = r.transaction_hash
        and t.receipt -> 'envelope_hash' = m.receipt -> 'envelope_hash' and o.receipt -> 'envelope_hash' = m.receipt -> 'envelope_hash'
        and o.receipt #>> '{observed_outcome,claimableBalanceId}' ~ '^00000000[0-9a-f]{64}$'
        and o.receipt #> '{observed_outcome,claimableBalanceId}' = pg_catalog.to_jsonb(o.receipt #>> '{observed_outcome,claimableBalanceId}')
        and o.receipt #>> '{observed_outcome,outcome}' = 'success' and r.record ->> 'outcome' = 'success'
        and o.receipt #> '{observed_outcome,observation}' = r.record
        and o.receipt ->> 'outcome_hash' = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((o.receipt -> 'observed_outcome')::text,'UTF8')),'hex')
        and r.record ->> 'network' = 'TESTNET' and r.record #>> '{context,pool}' = p_pool
        and r.record ->> 'source' = p_pool and r.record ->> 'feePayer' = p_pool and r.record -> 'sequence' = s.receipt -> 'transaction_sequence'
        and r.record -> 'envelopeXdr' = t.receipt -> 'signed_xdr' and r.record -> 'operationTypes' = '[14]'::jsonb
        and r.record -> 'poolOperationSourceIndices' = '[0]'::jsonb
      for update of a, s, u, t, m, o for share of r;
    if not found or (case when pg_catalog.octet_length(v_record ->> 'envelopeXdr') between 1 and 65536
        and (v_record ->> 'envelopeXdr') ~ '^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
        then pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(v_record ->> 'envelopeXdr','base64')),'hex') end)
        is distinct from v_outcome ->> 'envelope_hash' then
        raise exception 'issuance_retirement_evidence_conflict' using errcode = '23505';
    end if;

    v_history := public.d1_load_transaction_history_state_automatic_core(p_namespace, p_actor);
    v_credit := public.d1_load_operating_credit_state_automatic_core(p_namespace, p_actor);
    if v_history -> 'coverage_complete' is distinct from 'true'::jsonb
       or v_history -> 'income_state' is distinct from v_credit -> 'discovery_state'
       or v_anchor is distinct from pg_catalog.jsonb_build_object('sequence',v_history #> '{checkpoint,through_ledger}',
          'hash',v_history #> '{checkpoint,ledger_hash}','closedAt',v_history #> '{checkpoint,closed_at}')
       or (v_sequence > (v_record ->> 'ledger')::numeric and v_closed >= (v_record ->> 'closedAt')::numeric
          and v_modified between (v_record ->> 'ledger')::numeric and v_sequence
          and (p_observation ->> 'sequence')::numeric >= v_consumed) is not true then
        raise exception 'issuance_retirement_evidence_conflict' using errcode = '23505';
    end if;
    v_now := extract(epoch from pg_catalog.clock_timestamp());
    if v_now >= v_closed + 30 or v_closed > v_now + 2 then
        raise exception 'issuance_retirement_observation_stale' using errcode = '22023';
    end if;
    v_receipt := v_binding || pg_catalog.jsonb_build_object('kind','d1_automatic_issuance_retirement','revision',1,
        'attempt_id',v_outcome -> 'attempt_id','transaction_hash',v_outcome -> 'transaction_hash','outcome_hash',v_outcome -> 'outcome_hash',
        'reserved_transaction_sequence',v_consumed::text,'observation',p_observation,
        'inclusion',pg_catalog.jsonb_build_object('sequence',v_record -> 'ledger','hash',v_record -> 'ledgerHash','closedAt',v_record -> 'closedAt'));
    insert into public.d1_issuance_retirements values (p_namespace,p_request_id,v_receipt);
    insert into public.d1_issuance_retirement_floors as floor values (p_namespace,v_consumed)
        on conflict (namespace) do update set consumed_sequence = greatest(floor.consumed_sequence, excluded.consumed_sequence);
    -- Invalidate pre-retirement MVCC snapshots at the existing pool lock. A
    -- REPEATABLE READ successor must not miss the first (formerly absent) floor.
    update public.d1_pools set first_ledger = first_ledger where namespace = p_namespace;
    delete from public.d1_active_issuance_sequences where namespace = p_namespace and request_id = p_request_id;
    if not found then raise exception 'issuance_retirement_evidence_conflict' using errcode = '23505'; end if;
    return v_receipt;
end;
$$;

-- Invoked only on the new-owner branch with the original pool lock still held.
create function public.d1_require_issuance_successor_core(p_namespace uuid, p_request_id uuid, p_observed bigint)
returns void language plpgsql set search_path = '' as $$
begin
    if exists (select from public.d1_issuance_retirements where namespace = p_namespace and request_id = p_request_id) then
        raise exception 'issuance_retirement_conflict' using errcode = '23505';
    end if;
    if exists (select from public.d1_issuance_retirement_floors where namespace = p_namespace and consumed_sequence > p_observed) then
        raise exception 'issuance_sequence_below_retirement_floor' using errcode = '55000';
    end if;
end;
$$;

revoke all on function public.d1_load_automatic_issuance_retirement_core(text,uuid,text,uuid),
    public.d1_retire_automatic_issuance_sequence_core(text,uuid,text,uuid,jsonb),
    public.d1_require_issuance_successor_core(uuid,uuid,bigint) from public, anon, authenticated, service_role;

do $migration$
declare
    v_definition text; v_body text; v_source record;
    v_old constant text := $old$    -- Pool serialization protects absence. The composite FK binds owner to history.
    select s.* into v_previous from public.d1_active_issuance_sequences a
        join public.d1_issuance_sequences s
          on s.namespace = a.namespace and s.request_id = a.request_id
        where a.namespace = v_pool.namespace for update of a, s;
    if found and v_previous.request_id = p_request_id then$old$;
    v_history constant text := $new$    -- Historical replay never creates or replaces an active owner.
    select s.* into v_previous from public.d1_issuance_sequences s
        where s.namespace = v_pool.namespace and s.request_id = p_request_id for update;
    if found then$new$;
    v_busy constant text := pg_catalog.split_part(v_old, '    if found and v_previous.request_id', 1);
begin
    if current_user <> 'postgres' or exists (
        select from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role')
          and pg_catalog.pg_has_role(oid,'postgres'::regrole,'USAGE')
    ) or exists (
        select from pg_catalog.pg_proc p, lateral pg_catalog.aclexplode(p.proacl) a
        where p.oid in ('public.d1_load_automatic_issuance_retirement_core(text,uuid,text,uuid)'::regprocedure,
            'public.d1_retire_automatic_issuance_sequence_core(text,uuid,text,uuid,jsonb)'::regprocedure,
            'public.d1_require_issuance_successor_core(uuid,uuid,bigint)'::regprocedure) and a.grantee <> p.proowner
    ) or exists (
        select from pg_catalog.pg_class c, lateral pg_catalog.aclexplode(c.relacl) a
        where c.oid in ('public.d1_issuance_retirements'::regclass,'public.d1_issuance_retirement_floors'::regclass) and a.grantee <> c.relowner
    ) then raise exception 'unexpected_d1_retirement_acl'; end if;

    for v_source in select * from (values
        ('d1_reserve_issuance_sequence(uuid,text,text)','08d562225bb1ca154ab8e41d29299349c0dcdfae63ecd5a7cd3aa946591ce032',array['postgres=X/postgres','service_role=X/postgres']::aclitem[]),
        ('d1_reserve_issuance_sequence_automatic_core(uuid,text,text)','5ce359c3a18ff1caf34f5841e4c6ba5ffa8c794703ac89e542c8d5dee5eb61df',array['postgres=X/postgres']::aclitem[])
    ) as expected(signature,digest,acl) loop
        select p.prosrc, pg_catalog.pg_get_functiondef(p.oid) into v_body, v_definition from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure('public.' || v_source.signature)
          and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') = v_source.digest
          and p.proargnames = array['p_request_id','p_authorized_by','p_observed_account_sequence']
          and p.proowner = 'postgres'::regrole and p.prorettype = 'jsonb'::regtype and p.prosecdef
          and p.prolang = (select oid from pg_catalog.pg_language where lanname = 'plpgsql')
          and p.prokind = 'f' and p.provolatile = 'v' and p.proparallel = 'u' and p.proconfig = array['search_path=""']
          and not (p.proretset or p.proisstrict or p.proleakproof)
          and p.pronargdefaults = 0 and p.proargdefaults is null and p.provariadic = 0 and p.prosupport = 0
          and p.proallargtypes is null and p.proargmodes is null and p.probin is null and p.prosqlbody is null
          and p.protrftypes is null and p.procost = 100 and p.prorows = 0
          and pg_catalog.cardinality(p.proacl) = pg_catalog.cardinality(v_source.acl) and p.proacl @> v_source.acl;
        if not found then raise exception 'unexpected_d1_retirement_reservation_source' using detail = v_source.signature; end if;
        execute pg_catalog.replace(v_definition, v_body, pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(v_body, v_old, v_history),
            '    -- Preserve FOUND', v_busy || '    -- Preserve FOUND'), '    v_receipt :=',
            E'    perform public.d1_require_issuance_successor_core(v_pool.namespace, p_request_id, v_observed);\n    v_receipt :='));
    end loop;
end;
$migration$;

comment on table public.d1_active_issuance_sequences is 'Exclusive namespace owner. No TTL or public release; 066 permits owner-private successful automatic retirement only.';
commit;
