-- Separate Testnet observer; no financial admission or journal writes. Follows 062, not 067.
begin;
set local search_path = '';

create table public.d1_issuance_observer_state (
    namespace uuid primary key references public.d1_pools(namespace),
    actor text not null, pool text not null,
    first_ledger bigint not null check (first_ledger between 1 and 4294967295),
    version bigint not null default 0 check (version >= 0),
    checkpoint jsonb, coverage_complete boolean not null default false,
    cursor_closed_at bigint
);
create table public.d1_issuance_observer_events (
    operation_id text primary key check (operation_id ~ '^[1-9][0-9]{0,19}$'),
    namespace uuid not null references public.d1_issuance_observer_state(namespace),
    transaction_hash text not null, memo_hash text not null, confirmed_at bigint not null,
    incident_id text, resolution text not null check (resolution in ('resolved','unresolved','ambiguous')),
    check ((incident_id is not null) = (resolution = 'resolved'))
);
-- A Testnet transaction can have multiple operations, but not two TOIDs for the same operation index.
create unique index d1_issuance_observer_event_tx_op on public.d1_issuance_observer_events
    (transaction_hash, pg_catalog.mod(operation_id::numeric, 4096));
alter table public.d1_issuance_observer_state enable row level security;
alter table public.d1_issuance_observer_events enable row level security;
revoke all on public.d1_issuance_observer_state, public.d1_issuance_observer_events
    from public, anon, authenticated, service_role;

create function public.d1_load_issuance_observer(p_actor text, p_namespace uuid, p_pool text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_first bigint;
    s public.d1_issuance_observer_state%rowtype;
begin
    -- 062 takes the live enrollment lock and then the current pool lock, validating after waits.
    perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'issuance_observer_isolation_required' using errcode = '25000';
    end if;
    select first_ledger into v_first from public.d1_pools where namespace = p_namespace and pool = p_pool;
    select * into s from public.d1_issuance_observer_state where namespace = p_namespace for update;
    if found then
        perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
        if (s.actor, s.pool, s.first_ledger) is distinct from (p_actor, p_pool, v_first) then
            raise exception 'issuance_observer_binding_conflict' using errcode = '23505';
        end if;
    else
        if (v_first between 1 and 4294967295) is not true then
            raise exception 'issuance_observer_binding_conflict' using errcode = '23505';
        end if;
        -- The held pool lock serializes bootstrap even when no observer row exists.
        insert into public.d1_issuance_observer_state(namespace, actor, pool, first_ledger)
            values (p_namespace, p_actor, p_pool, v_first) returning * into s;
    end if;
    return pg_catalog.jsonb_build_object('kind','d1_issuance_observer_state','revision',1,
        'actor',s.actor,'namespace',s.namespace,'pool',s.pool,'first_ledger',s.first_ledger,
        'version',s.version::text,'checkpoint',s.checkpoint,'cursor',coalesce(s.checkpoint ->> 'cursor','0'),
        'coverage_complete',s.coverage_complete);
end;
$$;

create function public.d1_commit_issuance_observer_page(
    p_actor text, p_namespace uuid, p_pool text, p_version bigint, p_page jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_state jsonb; v_checkpoint jsonb; v_old jsonb; v_records jsonb; r jsonb;
    v_from numeric; v_to numeric; v_token numeric; v_head bigint; v_closed bigint;
    v_old_head bigint; v_old_closed bigint; v_last_time bigint; v_last_ledger bigint;
    v_ledger bigint; v_time bigint; v_id text; v_hash text; v_memo text; v_complete boolean;
    v_matches bigint; v_incident text;
    v_uint constant text := '^(0|[1-9][0-9]{0,19})$';
    v_time_re constant text := '^(0|[1-9][0-9]{0,11})$';
    v_hash_re constant text := '^[0-9a-f]{64}$';
    v_fields constant text[] := array['revision','from_cursor','to_cursor','through_ledger','ledger_hash','closed_at','complete','records'];
    v_row constant text[] := array['type','paging_token','operation_id','ledger','transaction_hash','confirmed_at','memo_hash'];
begin
    v_state := public.d1_load_issuance_observer(p_actor, p_namespace, p_pool);
    v_records := p_page -> 'records';
    if (p_version >= 0 and pg_catalog.jsonb_typeof(p_page) = 'object'
        and pg_catalog.octet_length(p_page::text) <= 32768 and p_page ?& v_fields and p_page - v_fields = '{}'
        and p_page -> 'revision' = '1' and p_page ->> 'revision' = '1'
        and pg_catalog.jsonb_typeof(p_page -> 'from_cursor') = 'string' and p_page ->> 'from_cursor' ~ v_uint
        and pg_catalog.jsonb_typeof(p_page -> 'to_cursor') = 'string' and p_page ->> 'to_cursor' ~ v_uint
        and pg_catalog.jsonb_typeof(p_page -> 'through_ledger') = 'number' and p_page ->> 'through_ledger' ~ '^[1-9][0-9]{0,9}$'
        and pg_catalog.jsonb_typeof(p_page -> 'ledger_hash') = 'string' and p_page ->> 'ledger_hash' ~ v_hash_re
        and pg_catalog.jsonb_typeof(p_page -> 'closed_at') = 'number' and p_page ->> 'closed_at' ~ v_time_re
        and pg_catalog.jsonb_typeof(p_page -> 'complete') = 'boolean'
        and pg_catalog.jsonb_typeof(v_records) = 'array') is not true then
        raise exception 'invalid_issuance_observer_page' using errcode = '22023';
    end if;
    v_from := (p_page ->> 'from_cursor')::numeric; v_to := (p_page ->> 'to_cursor')::numeric;
    v_head := (p_page ->> 'through_ledger')::bigint; v_closed := (p_page ->> 'closed_at')::bigint;
    v_complete := v_records = '[]';
    if v_from > 18446744073709551615 or v_to > 18446744073709551615 or v_to < v_from
       or v_head not between (v_state ->> 'first_ledger')::bigint and 4294967295 or v_closed > 253402300799
       or pg_catalog.jsonb_array_length(v_records) > 50 or v_complete <> (p_page ->> 'complete')::boolean then
        raise exception 'invalid_issuance_observer_page' using errcode = '22023';
    end if;
    if p_version <> (v_state ->> 'version')::bigint or p_page ->> 'from_cursor' <> v_state ->> 'cursor' then
        raise exception 'issuance_observer_stale' using errcode = '40001';
    end if;
    v_old := v_state -> 'checkpoint';
    v_old_head := (v_old ->> 'through_ledger')::bigint; v_old_closed := (v_old ->> 'closed_at')::bigint;
    if v_head < v_old_head or (v_head = v_old_head and
       (v_closed <> v_old_closed or p_page -> 'ledger_hash' <> v_old -> 'ledger_hash'))
       or (v_head > v_old_head and (v_closed <= v_old_closed or p_page -> 'ledger_hash' = v_old -> 'ledger_hash')) then
        raise exception 'invalid_issuance_observer_page' using errcode = '22023';
    end if;
    select cursor_closed_at into v_last_time from public.d1_issuance_observer_state where namespace = p_namespace;
    v_token := v_from; v_last_ledger := pg_catalog.div(v_from, 4294967296);
    for r in select value from pg_catalog.jsonb_array_elements(v_records) loop
        if (pg_catalog.jsonb_typeof(r) = 'object' and r ?& v_row and r - v_row = '{}'
            and r ->> 'type' in ('incoming_payment','outgoing_payment','account_created','quarantined')
            and pg_catalog.jsonb_typeof(r -> 'paging_token') = 'string' and r ->> 'paging_token' ~ v_uint
            and r -> 'operation_id' = r -> 'paging_token'
            and pg_catalog.jsonb_typeof(r -> 'ledger') = 'number' and r ->> 'ledger' ~ '^[1-9][0-9]{0,9}$'
            and pg_catalog.jsonb_typeof(r -> 'transaction_hash') = 'string' and r ->> 'transaction_hash' ~ v_hash_re
            and pg_catalog.jsonb_typeof(r -> 'confirmed_at') = 'number' and r ->> 'confirmed_at' ~ v_time_re
            and (r -> 'memo_hash' = 'null' or (r ->> 'type' = 'incoming_payment'
                and pg_catalog.jsonb_typeof(r -> 'memo_hash') = 'string' and r ->> 'memo_hash' ~ v_hash_re))) is not true then
            raise exception 'invalid_issuance_observer_page' using errcode = '22023';
        end if;
        v_id := r ->> 'operation_id'; v_ledger := (r ->> 'ledger')::bigint; v_time := (r ->> 'confirmed_at')::bigint;
        if v_id::numeric <= v_token or v_id::numeric > v_to or pg_catalog.div(v_id::numeric, 4294967296) <> v_ledger
           or pg_catalog.mod(v_id::numeric, 4096) = 0 or pg_catalog.mod(v_id::numeric, 4294967296) < 4096
           or v_ledger > v_head or v_time > v_closed or (v_ledger = v_head and v_time <> v_closed)
           or v_time < v_last_time or (v_ledger = v_last_ledger and v_time <> v_last_time)
           or (v_ledger < v_old_head and v_time > v_old_closed) or (v_ledger = v_old_head and v_time <> v_old_closed)
           or (v_ledger > v_old_head and v_time < v_old_closed)
           or ((v_state ->> 'coverage_complete')::boolean and v_ledger <= v_old_head) then
            raise exception 'invalid_issuance_observer_page' using errcode = '22023';
        end if;
        v_token := v_id::numeric; v_last_time := v_time; v_last_ledger := v_ledger;
        v_memo := r ->> 'memo_hash'; v_hash := r ->> 'transaction_hash';
        if v_memo is null or v_ledger < (v_state ->> 'first_ledger')::bigint then continue; end if;
        select count(*), min(i.incident_id) into v_matches, v_incident from public.incidents i
            where pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('vaca.d1.donation.v1'||E'\n'||i.incident_id,'UTF8')),'hex') = v_memo;
        insert into public.d1_issuance_observer_events(operation_id, namespace, transaction_hash, memo_hash, confirmed_at, incident_id, resolution)
            values (v_id, p_namespace, v_hash, v_memo, v_time, case when v_matches = 1 then v_incident end,
                case v_matches when 0 then 'unresolved' when 1 then 'resolved' else 'ambiguous' end)
            on conflict do nothing;
        if not found and not exists (select from public.d1_issuance_observer_events e where e.operation_id = v_id
            and (e.namespace, e.transaction_hash, e.memo_hash, e.confirmed_at) = (p_namespace, v_hash, v_memo, v_time)) then
            raise exception 'issuance_observer_event_conflict' using errcode = '23505';
        end if;
    end loop;
    if v_token <> v_to then raise exception 'invalid_issuance_observer_page' using errcode = '22023'; end if;
    v_checkpoint := pg_catalog.jsonb_build_object('cursor',p_page -> 'to_cursor','through_ledger',v_head,
        'ledger_hash',p_page -> 'ledger_hash','closed_at',v_closed);
    update public.d1_issuance_observer_state set version = p_version + 1, checkpoint = v_checkpoint,
        coverage_complete = v_complete, cursor_closed_at = v_last_time where namespace = p_namespace;
    return v_state || pg_catalog.jsonb_build_object('version',(p_version + 1)::text,'cursor',p_page -> 'to_cursor',
        'checkpoint',v_checkpoint,'coverage_complete',v_complete);
end;
$$;

revoke all on function public.d1_load_issuance_observer(text,uuid,text),
    public.d1_commit_issuance_observer_page(text,uuid,text,bigint,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.d1_load_issuance_observer(text,uuid,text),
    public.d1_commit_issuance_observer_page(text,uuid,text,bigint,jsonb) to service_role;
-- Audit effective ACLs as well as direct grants (including unexpected default ACLs). No rows survive failure.
do $$
begin
    if current_user <> 'postgres' or exists (
        select from pg_catalog.pg_roles r where r.rolname in ('anon','authenticated','service_role')
          and (r.rolsuper or pg_catalog.pg_has_role(r.oid,'postgres'::regrole,'MEMBER')
            or (r.rolname <> 'service_role' and pg_catalog.pg_has_role(r.oid,'service_role'::regrole,'MEMBER')))
    ) or (select count(*) = 2 and bool_and(p.proowner = 'postgres'::regrole and cardinality(p.proacl) = 2
            and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[]
            and not exists (select from pg_catalog.pg_roles r where not r.rolsuper and r.rolname <> 'service_role'
                and pg_catalog.has_function_privilege(r.oid,p.oid,'EXECUTE')))
        from pg_catalog.pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.proname in ('d1_load_issuance_observer','d1_commit_issuance_observer_page')
    ) is not true or exists (
        select from pg_catalog.pg_class c
        where c.oid in ('public.d1_issuance_observer_state'::regclass,'public.d1_issuance_observer_events'::regclass)
          and (not c.relrowsecurity or exists (select from pg_catalog.aclexplode(c.relacl) a where a.grantee <> c.relowner)
            -- Built-in global grants are intrinsic to those two roles, not app grants.
            -- Reject any non-superuser inheriting those powers as well as explicit ACL drift.
            or exists (select from pg_catalog.pg_roles r where not r.rolsuper and r.oid <> c.relowner
                and ((r.rolname <> 'pg_read_all_data' and pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT'))
                  or (r.rolname <> 'pg_write_all_data' and pg_catalog.has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE')))))
    ) then raise exception 'unexpected_issuance_observer_acl'; end if;
end;
$$;
commit;
