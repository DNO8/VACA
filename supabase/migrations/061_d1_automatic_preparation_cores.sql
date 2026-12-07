-- Local T2 foundation only: no service grant, admission RPC or issuance capability.
-- Apply under the trusted migration authority with no concurrent schema changes.
begin;
set local search_path = '';

do $migration$
declare
    v_source record;
    v_body text;
    v_reservation text;
    v_allocation text;
    v_preparation text;
    v_signature text;
    v_postgres_acl constant aclitem[] := array['postgres=X/postgres'::aclitem];
    v_service_acl constant aclitem[] := array['postgres=X/postgres'::aclitem, 'service_role=X/postgres'::aclitem];
    v_reserve_gate constant text := $gate$    if not exists (select 1 from public.admin_wallets a where a.public_key = p_authorized_by) then
        raise exception 'unauthorized_admin_wallet' using errcode = '42501';
    end if;
$gate$;
    v_allocate_gate constant text := $gate$    -- Share lock stabilizes current membership until transaction completion.
    perform 1 from public.admin_wallets a where a.public_key = p_authorized_by for share;
    if not found then
        raise exception 'unauthorized_admin_wallet' using errcode = '42501';
    end if;
$gate$;
    v_prepare_gate constant text := $gate$    perform 1 from public.admin_wallets where public_key = v_admin for share;
    if not found then
        raise exception 'unauthorized_admin_wallet' using errcode = '42501';
    end if;
$gate$;
begin
    -- Pin all sources before any DDL. The 023 private allocator is a source
    -- only: it still enforces admin membership and is never called by a core.
    -- The three validators are reused directly and are pinned too.
    for v_source in select * from (values
        ('release_request_valid_key(text)', '11de9919c41db8594b0a49a0b693bd65b31c6cf2db06809316b11bb8f1c28304',
         array['p_key'], 'boolean', 'i', false, v_postgres_acl, null),
        ('release_request_content(jsonb)', '1e352400d9eb4009cd9c79a4c3b9f2c7b22e509837bf947704042cffe1e595f3',
         array['p_request'], 'jsonb', 'i', false, v_postgres_acl, null),
        ('donation_payment_content(jsonb)', 'd9842b398d91aac02f1cf47952b0139d46dc81a00e34feddb70cb613ab00744e',
         array['p_payment'], 'jsonb', 'i', false, v_postgres_acl, null),
        ('reserve_release_request(uuid,text,jsonb)', 'a17698a4bcc1ea8632e071ce65074d3ea684a2502c2cabc6e856dbd0da7ffc4a',
         array['p_request_id','p_authorized_by','p_request'], 'jsonb', 'v', true, v_service_acl, v_reserve_gate),
        ('d1_allocate_donation_private(uuid,text,jsonb,text)', '87f69721b3786a4aead35b18592bf16d4b75168cd636e3dd36da254cab029034',
         array['p_request_id','p_authorized_by','p_payment','p_expected_pool'], 'jsonb', 'v', true, v_postgres_acl, v_allocate_gate),
        ('d1_prepare(jsonb)', '64b0e1d15fe404ee0a7dfa7f1366ac7e3cf9807171fd481ee2ce202fa0cf3875',
         array['p_input'], 'jsonb', 'v', true, v_service_acl, v_prepare_gate)
    ) as expected(signature, digest, args, return_type, volatility, definer, acl, admin_gate) loop
        select p.prosrc into v_body
        from pg_catalog.pg_proc p
        join pg_catalog.pg_language l on l.oid = p.prolang
        where p.oid = pg_catalog.to_regprocedure('public.' || v_source.signature)
          and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = v_source.digest
          and l.lanname = 'plpgsql' and p.prokind = 'f'
          and p.proowner = 'postgres'::regrole and p.prosecdef = v_source.definer
          and p.proconfig = array['search_path=""'] and p.proargnames = v_source.args
          and p.prorettype = pg_catalog.to_regtype(v_source.return_type) and p.provolatile::text = v_source.volatility
          and not (p.proretset or p.proisstrict or p.proleakproof) and p.proparallel = 'u'
          and p.pronargdefaults = 0 and p.provariadic = 0 and p.prosupport = 0
          and p.proallargtypes is null and p.proargmodes is null and p.proargdefaults is null
          and p.probin is null and p.prosqlbody is null and p.protrftypes is null
          and p.procost = 100 and p.prorows = 0
          and p.proacl @> v_source.acl and p.proacl <@ v_source.acl;
        if not found then
            raise exception 'unexpected_d1_automatic_core_source' using detail = v_source.signature;
        end if;
        if v_source.admin_gate is null then continue; end if;
        if pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_source.admin_gate, ''))
              <> pg_catalog.length(v_source.admin_gate) then
            raise exception 'unexpected_d1_automatic_core_source' using detail = v_source.signature || ' admin gate';
        end if;
        v_body := pg_catalog.replace(v_body, v_source.admin_gate, '');
        case v_source.signature
            when 'reserve_release_request(uuid,text,jsonb)' then v_reservation := v_body;
            when 'd1_allocate_donation_private(uuid,text,jsonb,text)' then v_allocation := v_body;
            when 'd1_prepare(jsonb)' then
                v_preparation := pg_catalog.replace(pg_catalog.replace(v_body,
                    'perform public.reserve_release_request(v_id, v_admin, v_request);',
                    'perform public.d1_reserve_release_automatic_core(v_id, v_admin, v_request);'),
                    'v_allocation := public.d1_allocate_donation_private(v_id, v_admin, v_payment, v_pool.pool);',
                    'v_allocation := public.d1_allocate_donation_automatic_core(v_id, v_admin, v_payment, v_pool.pool);');
        end case;
    end loop;

    -- Keep the input identity intact, including authorized_by. Only the three
    -- membership gates and the two internal call targets differ from the bodies above.
    execute pg_catalog.format('create function public.d1_reserve_release_automatic_core('
        'p_request_id uuid, p_authorized_by text, p_request jsonb)'
        ' returns jsonb language plpgsql security definer set search_path = '''' as %L', v_reservation);
    execute pg_catalog.format('create function public.d1_allocate_donation_automatic_core('
        'p_request_id uuid, p_authorized_by text, p_payment jsonb, p_expected_pool text)'
        ' returns jsonb language plpgsql security definer set search_path = '''' as %L', v_allocation);
    execute pg_catalog.format('create function public.d1_prepare_automatic_core(p_input jsonb)'
        ' returns jsonb language plpgsql security definer set search_path = '''' as %L', v_preparation);

    -- Revoke defaults before commit. Reject any unexpected grantee (including
    -- custom default grants) and any effective application privilege via role inheritance.
    foreach v_signature in array array['public.d1_reserve_release_automatic_core(uuid,text,jsonb)',
        'public.d1_allocate_donation_automatic_core(uuid,text,jsonb,text)', 'public.d1_prepare_automatic_core(jsonb)'] loop
        execute 'alter function ' || v_signature || ' owner to postgres';
        execute 'revoke all on function ' || v_signature || ' from public, anon, authenticated, service_role';
        if not exists (select 1 from pg_catalog.pg_proc p where p.oid = pg_catalog.to_regprocedure(v_signature)
            and p.proowner = 'postgres'::regrole and p.proacl @> v_postgres_acl and p.proacl <@ v_postgres_acl
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')) then
            raise exception 'unexpected_d1_automatic_core_acl' using detail = v_signature;
        end if;
    end loop;
end;
$migration$;
commit;
