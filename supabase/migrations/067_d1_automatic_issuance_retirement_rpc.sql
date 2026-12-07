-- Apply as postgres with schema DDL quiesced. Trusted backend only.
begin;
set local search_path = '';

do $migration$
declare
    v_source record;
begin
    for v_source in select * from (values
        ('d1_load_automatic_issuance_retirement_core(text,uuid,text,uuid)',
         '03208a36c3c2f80739a3831bd6fabf7d112e114c18e006d36eec78e83435bd30', array[]::text[]),
        ('d1_retire_automatic_issuance_sequence_core(text,uuid,text,uuid,jsonb)',
         'c3dff49df941392bd0f5dc6d4473456113d721e5182cecf0624a8fa102815ac2', array['p_observation'])
    ) as expected(signature, digest, tail) loop
        perform from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure('public.' || v_source.signature)
          and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') = v_source.digest
          and p.proargnames = array['p_actor','p_namespace','p_pool','p_request_id'] || v_source.tail
          and p.proowner = 'postgres'::regrole and p.prorettype = 'jsonb'::regtype and not p.prosecdef
          and p.prolang = (select oid from pg_catalog.pg_language where lanname = 'plpgsql')
          and p.prokind = 'f' and p.provolatile = 'v' and p.proparallel = 'u' and p.proconfig = array['search_path=""']
          and not (p.proretset or p.proisstrict or p.proleakproof)
          and p.pronargdefaults = 0 and p.proargdefaults is null and p.provariadic = 0 and p.prosupport = 0
          and p.proallargtypes is null and p.proargmodes is null and p.probin is null and p.prosqlbody is null
          and p.protrftypes is null and p.procost = 100 and p.prorows = 0;
        if not found then raise exception 'unexpected_d1_retirement_core_source' using detail = v_source.signature; end if;
    end loop;

    -- Supabase/application default EXECUTE grants are revoked below; anything
    -- outside that known set must abort, not silently widen the trust boundary.
    if current_user <> 'postgres' or exists (
        select from pg_catalog.pg_default_acl d cross join lateral pg_catalog.aclexplode(d.defaclacl) a
        where d.defaclrole = 'postgres'::regrole and d.defaclnamespace in (0, 'public'::regnamespace)
          and d.defaclobjtype = 'f' and a.grantee <> d.defaclrole
          and (a.is_grantable or a.grantee not in (0, 'anon'::regrole, 'authenticated'::regrole, 'service_role'::regrole))
    ) or exists (
        select from pg_catalog.pg_roles r where not r.rolsuper and r.rolname <> 'postgres'
          and (pg_catalog.pg_has_role(r.oid,'postgres'::regrole,'USAGE') or
            (r.rolname <> 'service_role' and pg_catalog.pg_has_role(r.oid,'service_role'::regrole,'USAGE')))
    ) or exists (
        select from pg_catalog.pg_proc p where p.oid in (
            'public.d1_load_automatic_issuance_retirement_core(text,uuid,text,uuid)'::regprocedure,
            'public.d1_retire_automatic_issuance_sequence_core(text,uuid,text,uuid,jsonb)'::regprocedure,
            'public.d1_require_issuance_successor_core(uuid,uuid,bigint)'::regprocedure)
          and p.proacl is distinct from array['postgres=X/postgres']::aclitem[]
    ) or exists (
        select from pg_catalog.pg_class c where c.oid in ('public.d1_issuance_retirements'::regclass,'public.d1_issuance_retirement_floors'::regclass)
          and (c.relowner <> 'postgres'::regrole or not c.relrowsecurity or
               c.relacl is distinct from pg_catalog.acldefault('r',c.relowner))
    ) then raise exception 'unexpected_d1_retirement_rpc_acl'; end if;
end;
$migration$;

create function public.d1_load_automatic_issuance_retirement(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid
) returns jsonb language sql security definer set search_path = '' as $$
    select public.d1_load_automatic_issuance_retirement_core($1,$2,$3,$4);
$$;

create function public.d1_retire_automatic_issuance_sequence(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid, p_observation jsonb
) returns jsonb language sql security definer set search_path = '' as $$
    select public.d1_retire_automatic_issuance_sequence_core($1,$2,$3,$4,$5);
$$;

revoke all on function public.d1_load_automatic_issuance_retirement(text,uuid,text,uuid),
    public.d1_retire_automatic_issuance_sequence(text,uuid,text,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.d1_load_automatic_issuance_retirement(text,uuid,text,uuid),
    public.d1_retire_automatic_issuance_sequence(text,uuid,text,uuid,jsonb) to service_role;

do $$
begin
    if (select count(*) = 2 and bool_and(p.proowner = 'postgres'::regrole and cardinality(p.proacl) = 2
            and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[])
        from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
          'd1_load_automatic_issuance_retirement','d1_retire_automatic_issuance_sequence')) is not true then
        raise exception 'unexpected_d1_retirement_rpc_acl';
    end if;
end;
$$;
commit;
