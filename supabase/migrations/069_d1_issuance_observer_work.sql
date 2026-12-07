-- Scheduling only. The 031 claim and 033/066 owner remain the financial fences.
begin;
set local search_path = '';

create table public.d1_issuance_observer_work (
    operation_id text primary key references public.d1_issuance_observer_events(operation_id),
    incident_id text,
    version bigint not null check (version > 0),
    due_at timestamptz,
    disposition text not null check (disposition in ('ready','unresolved','ambiguous','manual_review','expired_unprepared','complete')),
    last_phase text,
    cb_seen boolean not null,
    check (cb_seen = coalesce(last_phase = 'cb_observed',false)),
    check ((due_at is not null) = (disposition in ('ready','unresolved','ambiguous')))
);
create index d1_issuance_observer_event_scope_due on public.d1_issuance_observer_events (namespace, confirmed_at, operation_id);
create index d1_issuance_observer_work_due on public.d1_issuance_observer_work (due_at, operation_id) where due_at is not null;
alter table public.d1_issuance_observer_work enable row level security;
revoke all on public.d1_issuance_observer_work from public, anon, authenticated, service_role;

create function public.d1_issuance_observer_work_core(
    p_actor text, p_namespace uuid, p_pool text, p_record boolean, p_operation_id text, p_version text, p_report jsonb
) returns jsonb language plpgsql set search_path = '' as $$
declare
    v_base constant jsonb := '{"kind":"d1_issuance_observer_work","revision":1,"work":null}';
    v_phases constant text[] := array['discovery_pending','history_pending','submission_unknown','attempt_pending',
        'submission_acknowledged','issuance_failed','included_unobserved','cb_observed'];
    e public.d1_issuance_observer_events%rowtype;
    w public.d1_issuance_observer_work%rowtype;
    v_state jsonb; v_now timestamptz; v_deadline timestamptz; v_ledger bigint; v_operation text;
    v_incident text; v_match text; v_count bigint; v_disposition text := 'ready';
    v_owner uuid; v_request uuid; v_attempt uuid; v_outcome_attempt uuid; v_outcome text; v_retired boolean := false;
    v_binding jsonb; v_claim jsonb; v_result jsonb; v_retirement jsonb; v_reservation jsonb; v_signed jsonb; v_record jsonb;
    v_phase text; v_cb_seen boolean; v_evidence_conflict boolean := false;
begin
    -- 068 uses 062's membership -> exact pool lock, then READ COMMITTED and the pinned state.
    v_state := public.d1_load_issuance_observer(p_actor, p_namespace, p_pool);
    if p_record then
        v_phase := p_report ->> 'phase';
        if (p_operation_id ~ '^[1-9][0-9]{0,19}$' and p_version ~ '^[1-9][0-9]{0,18}$'
            and pg_catalog.jsonb_typeof(p_report) = 'object' and pg_catalog.octet_length(p_report::text) <= 180
            and p_report ?& array['phase','request_id'] and p_report - array['phase','request_id'] = '{}'
            and pg_catalog.jsonb_typeof(p_report -> 'phase') = 'string'
            and ((v_phase in ('retry','pre_admission_expired') and p_report -> 'request_id' = 'null')
              or (v_phase = any(v_phases) and pg_catalog.jsonb_typeof(p_report -> 'request_id') = 'string'
                and p_report ->> 'request_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))) is not true then
            raise exception 'invalid_issuance_observer_progress' using errcode = '22023';
        end if;
        if p_version::numeric > 9223372036854775807 or p_operation_id::numeric > 18446744073709551615 then
            raise exception 'invalid_issuance_observer_progress' using errcode = '22023';
        end if;
    end if;
    -- Canonical journal writers serialize under this pool lock, including absence of an owner.
    select request_id into v_owner from public.d1_active_issuance_sequences where namespace = p_namespace;
    if p_record then
        v_operation := p_operation_id;
    elsif v_owner is not null then
        select q.operation_id into v_operation from public.d1_automatic_preparations a
            join public.d1_issuance_observer_events q using (transaction_hash, operation_id)
            where a.request_id = v_owner and a.namespace = p_namespace and a.actor = p_actor and q.namespace = p_namespace;
    else
        v_now := pg_catalog.clock_timestamp();
        -- Compare only the first untracked event and the first materialized retry.
        select operation_id into v_operation from (
            (select q.operation_id, pg_catalog.to_timestamp(q.confirmed_at) as due_at from public.d1_issuance_observer_events q
                where q.namespace = p_namespace and q.confirmed_at <= extract(epoch from v_now)
                  and not exists (select from public.d1_issuance_observer_work x where x.operation_id = q.operation_id)
                order by q.confirmed_at, q.operation_id limit 1)
            union all
            (select x.operation_id, x.due_at from public.d1_issuance_observer_work x
                join public.d1_issuance_observer_events q using (operation_id)
                where q.namespace = p_namespace and x.due_at <= v_now order by x.due_at, x.operation_id limit 1)
        ) heads order by due_at, operation_id limit 1;
    end if;
    select * into e from public.d1_issuance_observer_events
        where namespace = p_namespace and operation_id = v_operation for share;
    if not found then
        if p_record then raise exception 'unauthorized_issuance_service_scope' using errcode = '42501'; end if;
        return v_base || pg_catalog.jsonb_build_object('status',case when v_owner is null then 'idle' else 'held' end);
    end if;
    select * into w from public.d1_issuance_observer_work where operation_id = v_operation for update;
    perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
    if p_record and (w.version::text is distinct from p_version or w.due_at is null) then
        raise exception 'issuance_observer_work_stale' using errcode = '40001';
    end if;
    v_ledger := pg_catalog.div(e.operation_id::numeric, 4294967296)::bigint;
    v_deadline := pg_catalog.to_timestamp(e.confirmed_at + 300);
    v_incident := coalesce(e.incident_id, w.incident_id);

    -- Before consulting today's incident or deadline, recover only the exact immutable admission.
    select a.request_id, a.incident_id into v_request, v_match
        from public.d1_automatic_preparations a join public.d1_preparations p using (request_id, namespace)
        where a.transaction_hash = e.transaction_hash and a.operation_id = e.operation_id
          and a.namespace = p_namespace and a.actor = p_actor
          and (v_incident is null or a.incident_id = v_incident)
          and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('vaca.d1.donation.v1'||E'\n'||a.incident_id,'UTF8')),'hex') = e.memo_hash
          and a.proof @> pg_catalog.jsonb_build_object('transaction_hash',e.transaction_hash,'operation_id',e.operation_id,
              'pool',p_pool,'memo_hash',e.memo_hash,'confirmed_at',e.confirmed_at,'ledger',v_ledger)
          and p.input @> pg_catalog.jsonb_build_object('request_id',a.request_id,'authorized_by',p_actor,
              'confirmed_at',e.confirmed_at,'ledger',v_ledger,'memo_hash',e.memo_hash)
          and p.input -> 'payment' = a.proof - array['confirmed_at','ledger','memo_hash']
          and p.input -> 'request' @> pg_catalog.jsonb_build_object('incident_id',a.incident_id,'amount',a.proof -> 'amount',
              'donor',a.proof -> 'donor','asset',a.proof -> 'asset','deadline',
              pg_catalog.to_char(v_deadline at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'))
          and p.receipt @> pg_catalog.jsonb_build_object('revision',1,'state','allocated','request_id',a.request_id,
              'allocation',pg_catalog.jsonb_build_object('state','allocated','payment',p.input -> 'payment',
                  'allocated_amount',a.proof -> 'amount','reservation',pg_catalog.jsonb_build_object('state','reserved',
                      'request_id',a.request_id,'authorized_by',p_actor,'request',p.input -> 'request')));
    if not p_record and v_owner is not null and v_owner is distinct from v_request then
        return v_base || '{"status":"held"}'::jsonb;
    end if;
    if v_ledger < (v_state ->> 'first_ledger')::bigint then
        raise exception 'issuance_observer_binding_conflict' using errcode = '23505';
    end if;
    if v_request is not null then
        v_incident := v_match;
    elsif exists (select from public.d1_automatic_preparations where transaction_hash = e.transaction_hash and operation_id = e.operation_id)
       or exists (select from public.donation_payments where transaction_hash = e.transaction_hash and operation_id = e.operation_id) then
        v_disposition := 'manual_review'; -- Never expose an unmatched journal or adopt existing money.
    else
        select count(*), min(incident_id) into v_count, v_match from (
            select i.incident_id from public.incidents i where (v_incident is null or i.incident_id = v_incident)
              and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('vaca.d1.donation.v1'||E'\n'||i.incident_id,'UTF8')),'hex') = e.memo_hash
            limit 2
        ) candidates;
        if v_count = 1 then v_incident := coalesce(v_incident, v_match);
        else v_disposition := case when v_count = 0 then 'unresolved' else 'ambiguous' end;
        end if;
    end if;

    if v_request is not null then
        v_binding := pg_catalog.jsonb_build_object('request_id',v_request,'namespace',p_namespace,'pool',p_pool,'network','TESTNET');
        select m.attempt_id, o.attempt_id, m.receipt, o.receipt, rt.receipt, s.receipt, t.receipt, r.record
        into v_attempt, v_outcome_attempt, v_claim, v_result, v_retirement, v_reservation, v_signed, v_record
        from public.d1_preparations p
        left join public.d1_issuance_sequences s using (namespace, request_id)
        left join public.d1_signed_transactions t using (request_id)
        left join public.d1_submission_attempts m using (request_id)
        left join public.d1_issuance_outcomes o on o.request_id = p.request_id
        left join public.d1_issuance_retirements rt on rt.request_id = p.request_id and rt.namespace = p.namespace
        left join public.d1_transaction_records r on r.namespace = p.namespace and r.transaction_hash = m.receipt ->> 'transaction_hash'
        where p.request_id = v_request;
        if v_attempt is not null and (v_claim @> (v_binding || pg_catalog.jsonb_build_object('attempt_id',v_attempt))
            and v_reservation @> v_binding and v_signed @> v_binding
            and v_claim -> 'reservation' = v_reservation and v_signed -> 'reservation' = v_reservation
            and v_claim -> 'transaction_hash' = v_signed -> 'transaction_hash'
            and v_claim -> 'envelope_hash' = v_signed -> 'envelope_hash') is not true then
            v_attempt := null; v_evidence_conflict := true;
        end if;
        if v_result is not null then
            if (v_outcome_attempt = v_attempt and v_result @> v_binding and v_result -> 'attempt_id' = v_claim -> 'attempt_id'
                and v_result -> 'transaction_hash' = v_claim -> 'transaction_hash' and v_result -> 'envelope_hash' = v_claim -> 'envelope_hash'
                and v_result ->> 'outcome_hash' = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((v_result -> 'observed_outcome')::text,'UTF8')),'hex')
                and v_result #> '{observed_outcome,observation}' = v_record
                and v_result #> '{observed_outcome,outcome}' = v_record -> 'outcome'
                and v_record -> 'transactionHash' = v_claim -> 'transaction_hash' and v_record ->> 'network' = 'TESTNET'
                and v_record #>> '{context,pool}' = p_pool and v_record ->> 'source' = p_pool and v_record ->> 'feePayer' = p_pool
                and v_record -> 'sequence' = v_reservation -> 'transaction_sequence' and v_record -> 'envelopeXdr' = v_signed -> 'signed_xdr'
                and v_record -> 'operationTypes' = '[14]' and v_record -> 'poolOperationSourceIndices' = '[0]'
                and (case v_record ->> 'outcome'
                    when 'success' then pg_catalog.jsonb_typeof(v_result #> '{observed_outcome,claimableBalanceId}') = 'string'
                        and v_result #>> '{observed_outcome,claimableBalanceId}' ~ '^00000000[0-9a-f]{64}$'
                    when 'failed' then v_result #> '{observed_outcome,claimableBalanceId}' = 'null' end)) is true then
                v_outcome := v_record ->> 'outcome';
            else v_evidence_conflict := true;
            end if;
        end if;
        if v_retirement is not null then
            v_retired := (v_outcome = 'success' and v_owner is distinct from v_request
                and v_retirement @> (v_binding || '{"kind":"d1_automatic_issuance_retirement","revision":1}'::jsonb)
                and v_retirement -> 'attempt_id' = v_result -> 'attempt_id'
                and v_retirement -> 'transaction_hash' = v_result -> 'transaction_hash'
                and v_retirement -> 'outcome_hash' = v_result -> 'outcome_hash'
                and v_retirement -> 'reserved_transaction_sequence' = v_reservation -> 'transaction_sequence'
                and v_retirement -> 'inclusion' = pg_catalog.jsonb_build_object('sequence',v_record -> 'ledger',
                    'hash',v_record -> 'ledgerHash','closedAt',v_record -> 'closedAt')) is true;
            v_evidence_conflict := v_evidence_conflict or not v_retired;
        end if;
    end if;
    v_now := pg_catalog.clock_timestamp(); -- Recheck eligibility and expiry after all waits.
    if not p_record and (case when w.version is null then pg_catalog.to_timestamp(e.confirmed_at) else w.due_at end <= v_now) is not true then
        return v_base || pg_catalog.jsonb_build_object('status',case when v_owner is null then 'idle' else 'held' end);
    end if;
    if p_record and (case
        when v_phase = 'retry' then true
        when v_phase = 'pre_admission_expired' then v_request is null and v_disposition <> 'manual_review' and v_deadline <= v_now
        when p_report ->> 'request_id' is distinct from v_request::text or v_evidence_conflict then false
        when v_phase in ('submission_acknowledged','attempt_pending') then v_attempt is not null
        when v_phase = 'issuance_failed' then v_outcome = 'failed'
        when v_phase in ('included_unobserved','cb_observed') then v_outcome = 'success'
        else true end) is not true then
        raise exception 'invalid_issuance_observer_progress' using errcode = '22023';
    end if;
    v_cb_seen := coalesce(w.cb_seen,false) or coalesce(v_phase = 'cb_observed',false);
    v_disposition := case
        when v_evidence_conflict or v_outcome = 'failed' then 'manual_review'
        when v_cb_seen and v_retired then 'complete'
        when v_phase = 'pre_admission_expired' or (v_disposition = 'ready' and v_request is null and v_deadline <= v_now) then 'expired_unprepared'
        else v_disposition end;
    -- Keep the strongest accepted phase; canonical inclusion/failure outranks acknowledgement.
    v_phase := case when v_cb_seen then 'cb_observed' when v_outcome = 'failed' then 'issuance_failed'
        when v_outcome = 'success' then 'included_unobserved' else v_phases[greatest(
            pg_catalog.array_position(v_phases,w.last_phase), pg_catalog.array_position(v_phases,v_phase),
            case when v_attempt is not null then 4 end)] end;
    insert into public.d1_issuance_observer_work as x (operation_id,incident_id,version,due_at,disposition,last_phase,cb_seen)
        values (e.operation_id,v_incident,coalesce(w.version,0) + 1,
            case when v_disposition in ('ready','unresolved','ambiguous') then v_now + interval '30 seconds' end,
            v_disposition,v_phase,v_cb_seen)
        on conflict (operation_id) do update set incident_id = coalesce(x.incident_id,excluded.incident_id),
            version = excluded.version, due_at = excluded.due_at, disposition = excluded.disposition,
            last_phase = excluded.last_phase, cb_seen = x.cb_seen or excluded.cb_seen
        returning * into w;
    return v_base || pg_catalog.jsonb_build_object('status',case when p_record then 'recorded' else 'selected' end,
        'work',pg_catalog.jsonb_build_object('operation_id',e.operation_id,'transaction_hash',e.transaction_hash,
            'memo_hash',e.memo_hash,'confirmed_at',e.confirmed_at,'ledger',v_ledger,'incident_id',w.incident_id,
            'version',w.version::text,'due_at',w.due_at,'disposition',w.disposition,'last_phase',w.last_phase,
            'request_id',v_request,'attempt_id',v_attempt,'outcome',v_outcome,'retired',v_retired,'cb_seen',w.cb_seen));
end;
$$;

create function public.d1_select_issuance_observer_work(p_actor text,p_namespace uuid,p_pool text)
returns jsonb language sql security definer set search_path = '' as $$
    select public.d1_issuance_observer_work_core(p_actor,p_namespace,p_pool,false,null,null,null);
$$;
create function public.d1_record_issuance_observer_progress(
    p_actor text,p_namespace uuid,p_pool text,p_operation_id text,p_version text,p_report jsonb
) returns jsonb language sql security definer set search_path = '' as $$
    select public.d1_issuance_observer_work_core(p_actor,p_namespace,p_pool,true,p_operation_id,p_version,p_report);
$$;
revoke all on function public.d1_issuance_observer_work_core(text,uuid,text,boolean,text,text,jsonb),
    public.d1_select_issuance_observer_work(text,uuid,text), public.d1_record_issuance_observer_progress(text,uuid,text,text,text,jsonb)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_select_issuance_observer_work(text,uuid,text),
    public.d1_record_issuance_observer_progress(text,uuid,text,text,text,jsonb) to service_role;

do $$
begin
    if current_user <> 'postgres' or exists (
        select from pg_catalog.pg_roles r where r.rolname <> 'postgres' and (
            (r.rolsuper and r.rolname in ('anon','authenticated','service_role')) or (not r.rolsuper and (
                pg_catalog.pg_has_role(r.oid,'postgres'::regrole,'MEMBER')
                or (r.rolname <> 'service_role' and pg_catalog.pg_has_role(r.oid,'service_role'::regrole,'MEMBER'))
                or (r.rolname <> 'pg_read_all_data' and pg_catalog.pg_has_role(r.oid,'pg_read_all_data'::regrole,'MEMBER'))
                or (r.rolname <> 'pg_write_all_data' and pg_catalog.pg_has_role(r.oid,'pg_write_all_data'::regrole,'MEMBER')))))
    ) or (select count(*) = 3 and bool_and(p.proowner = 'postgres'::regrole
        and case when p.proname = 'd1_issuance_observer_work_core' then p.proacl = array['postgres=X/postgres']::aclitem[]
            else cardinality(p.proacl) = 2 and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[] end
        and not exists (select from pg_catalog.pg_roles r where not r.rolsuper
            and (r.rolname <> 'service_role' or p.proname = 'd1_issuance_observer_work_core')
            and pg_catalog.has_function_privilege(r.oid,p.oid,'EXECUTE')))
        from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in
          ('d1_issuance_observer_work_core','d1_select_issuance_observer_work','d1_record_issuance_observer_progress')) is not true
    or exists (select from pg_catalog.pg_class c where c.oid = 'public.d1_issuance_observer_work'::regclass
        and (c.relowner <> 'postgres'::regrole or not c.relrowsecurity
            or exists (select from pg_catalog.aclexplode(c.relacl) a where a.grantee <> c.relowner)
            or exists (select from pg_catalog.pg_roles r where not r.rolsuper
                and ((r.rolname <> 'pg_read_all_data' and pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT'))
                    or (r.rolname <> 'pg_write_all_data' and pg_catalog.has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE'))))))
    then raise exception 'unexpected_issuance_observer_work_acl'; end if;
end;
$$;
commit;
