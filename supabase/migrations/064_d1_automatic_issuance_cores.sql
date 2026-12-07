-- Local T8 only: owner-private issuance and evidence journals; no dispatcher.
-- Apply under the trusted migration authority with no concurrent schema DDL.
begin;
set local search_path = '';

do $migration$
declare
    v_source record;
    v_body text;
    v_old text[];
    v_new text[];
    v_pad text;
    v_tail text;
    v_names text[] := '{}';
    v_signatures text[] := '{}';
    v_arguments text[] := '{}';
    v_bodies text[] := '{}';
    v_name text;
    v_signature text;
    v_admin constant text := $gate$    perform 1 from public.admin_wallets where public_key = p_authorized_by for share;
    if not found then
$gate$;
    v_end constant text := E'    end if;\n';
    v_denied constant text := $gate$        raise exception 'unauthorized_admin_wallet' using errcode = '42501';
$gate$;
    v_assert constant text := 'perform public.d1_assert_refund_service_scope_private(p_authorized_by, v_pool.namespace, v_pool.pool);';
    v_acl constant aclitem[] := array['postgres=X/postgres']::aclitem[];
    v_service_acl constant aclitem[] := array['postgres=X/postgres','service_role=X/postgres']::aclitem[];
begin
    -- Exact post-063 UTF-8 source and metadata pins, including the reused 014
    -- validator. Case labels identify only the membership gate to transform.
    for v_source in select * from (values
        ('release_request_valid_key(text)', '11de9919c41db8594b0a49a0b693bd65b31c6cf2db06809316b11bb8f1c28304', 'p_key text', 'validator'),
        ('d1_register_issuance_intent(uuid,text)', '83d73fe8b2ebb3ee99e9d6531763b1a7cc651249f1bf04a3e5486f02763549df', 'p_request_id uuid, p_authorized_by text', 'admin'),
        ('d1_reserve_issuance_sequence(uuid,text,text)', '08d562225bb1ca154ab8e41d29299349c0dcdfae63ecd5a7cd3aa946591ce032', 'p_request_id uuid, p_authorized_by text, p_observed_account_sequence text', 'admin'),
        ('d1_load_active_issuance_sequence(uuid,text)', '09a7bf9458ed4a1945bcc1b54684f8e2cd1d07bb698c5b98d59772a69b6f6865', 'p_namespace uuid, p_authorized_by text', 'active_owner'),
        ('d1_load_unsigned_transaction(uuid,text)', 'fab013726799ad3c8f93035a1e0e898678a9b47673e99d09153b06b44ad14781', 'p_request_id uuid, p_authorized_by text', 'unsigned'),
        ('d1_save_unsigned_transaction(uuid,text,text,text)', '7754a546932cb00f9254a0a59b9ce466b7258fa720b170204587e21cfb41b6b5', 'p_request_id uuid, p_authorized_by text, p_unsigned_xdr text, p_transaction_hash text', 'admin'),
        ('d1_load_issuance_fee_commitments(uuid,text)', 'c6ad3bf36c14f2a63d801e1be32801ca0741e82db1e7f418a6eaca03562d9e0a', 'p_request_id uuid, p_authorized_by text', 'none'),
        ('d1_record_issuance_fee_commitment(uuid,text,text,text)', 'ca6e4812c973060ba070e1bb279d272c47b4a1e1695537f2afe1fd100f7fc371', 'p_request_id uuid, p_authorized_by text, p_issuance_fee_stroops text, p_future_refund_fee_stroops text', 'admin'),
        ('d1_load_initial_financial_observation(uuid,text,text)', 'd8efd72464c6b46621513f14e197691eba2883da9cd7b59c4ada51243460979d', 'p_request_id uuid, p_authorized_by text, p_snapshot_hash text', 'none'),
        ('d1_record_initial_financial_observation(uuid,text,jsonb)', 'ac469c4af3aa09d243c780a4900ac08b80d31666f4213ed3073dff7d32df79e4', 'p_request_id uuid, p_authorized_by text, p_snapshot jsonb', 'admin'),
        ('d1_record_fresh_initial_financial_observation(uuid,text,jsonb)', '22646b632cc9ee9ae5dfcd1ff41fbaa9d1fd9025c1cc0d3ddd8f3fcdcf13435b', 'p_request_id uuid, p_authorized_by text, p_snapshot jsonb', 'admin'),
        ('d1_load_signed_transaction(uuid,text)', '361dabbe5c84d3c20229dbd0a5b373894530a56e9d07c0afd094dc589fa8ab3b', 'p_request_id uuid, p_authorized_by text', 'none'),
        ('d1_record_signed_transaction(uuid,text,text,text)', '5efc4ef18dac854bca9c2a358f6b39030b9dd435b4ceff15fd2bcb8f245787a4', 'p_request_id uuid, p_authorized_by text, p_snapshot_hash text, p_signed_xdr text', 'admin'),
        ('d1_load_submission_attempt(uuid,text)', '105385d0c16cfbc158d2012943b53c1f4c401498241d20fe36299847223d4fc0', 'p_request_id uuid, p_authorized_by text', 'none'),
        ('d1_claim_submission_attempt(uuid,text,text,uuid)', '4414b36b72acfcacc87540690fc125204bed845030d5747b2a40092db0116705', 'p_request_id uuid, p_authorized_by text, p_snapshot_hash text, p_attempt_id uuid', 'admin'),
        ('d1_load_issuance_outcome(uuid,text)', '5c72a39e46f6962c2c76cc2bd35b41f5dab9f4cc11bb85b67e538b151e3e67ef', 'p_request_id uuid, p_authorized_by text', 'none'),
        ('d1_record_issuance_outcome(uuid,text,jsonb)', 'e7f7dd6fc1ae10888b42b38e57b92f7ef05d7c2b8e78ad1326c87b954584231c', 'p_request_id uuid, p_authorized_by text, p_observed_outcome jsonb', 'outcome'),
        ('d1_load_discovery_checkpoint(uuid,text)', '1d503fc9eae569e8184b61aa8c0c4319ee36d92ff2019d4a2515e6e883e61651', 'p_namespace uuid, p_authorized_by text', 'checkpoint'),
        ('d1_record_discovery_page(uuid,text,jsonb)', '50a27adf58c8a87f9308ca98f52b35791fbeb0d6a529ab37dfe65c46c5237ef5', 'p_namespace uuid, p_authorized_by text, p_page jsonb', 'none'),
        ('d1_load_discovery_state(uuid,text)', '434682ca0549af670cc80c2917886330ad09cfd7db7a7a1f71b787c11fe5c8b3', 'p_namespace uuid, p_authorized_by text', 'none'),
        ('d1_load_operating_credit(uuid,text,text)', '06e12c9c996d37aef92c03a796211fb48bfd31dfcdb91ae0a3aea80a5d840918', 'p_namespace uuid, p_authorized_by text, p_operation_id text', 'none'),
        ('d1_record_operating_credit(uuid,text,jsonb)', '9cb4c01a3d8606ccf2f2cd275dd47d7e8474ab95c5a8ba49c0fc438c81ced6f6', 'p_namespace uuid, p_authorized_by text, p_observation jsonb', 'admin'),
        ('d1_load_transaction_history_state(uuid,text)', '51326619df1e42c435f66432da787cf4de618170674ac7c6ed827cd563512004', 'p_namespace uuid, p_authorized_by text', 'none'),
        ('d1_record_transaction_page(uuid,text,jsonb)', '5fec6dbf405989ff69356c1e52c0d8b225e910c079762723d9bab62992e51305', 'p_namespace uuid, p_authorized_by text, p_page jsonb', 'none'),
        ('d1_list_transaction_records(uuid,text,text,integer)', '7cbfb2ccece425409b83948556c7cb6fcfdca75987c269df9c40627dcaf27812', 'p_namespace uuid, p_authorized_by text, p_after text DEFAULT ''0''::text, p_limit integer DEFAULT 100', 'none'),
        ('d1_load_operating_credit_state(uuid,text)', '3c5025884b3c6a02caf2f1af7abe498e22b5e7266ea52e4acb687639e6682e57', 'p_namespace uuid, p_authorized_by text', 'none'),
        ('d1_list_operating_credits(uuid,text,text,integer)', 'fc14dfb6b4957cbd96b4fd5a362f60e3b34b69fc3630c6915987190105e7fcc5', 'p_namespace uuid, p_authorized_by text, p_after text DEFAULT ''0''::text, p_limit integer DEFAULT 100', 'none')
    ) expected(signature, digest, arguments, gate) loop
        select p.prosrc into v_body from pg_catalog.pg_proc p
        join pg_catalog.pg_language l on l.oid = p.prolang
        where p.oid = pg_catalog.to_regprocedure('public.' || v_source.signature)
          and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = v_source.digest
          and pg_catalog.pg_get_function_arguments(p.oid) = v_source.arguments
          and l.lanname = 'plpgsql' and p.prokind = 'f' and p.proowner = 'postgres'::regrole
          and p.proconfig = array['search_path=""'] and p.proparallel = 'u'
          and not (p.proretset or p.proisstrict or p.proleakproof)
          and p.provariadic = 0 and p.prosupport = 0 and p.proallargtypes is null and p.proargmodes is null
          and p.probin is null and p.prosqlbody is null and p.protrftypes is null and p.procost = 100 and p.prorows = 0
          and p.pronargdefaults = case when v_source.signature like 'd1_list_%' then 2 else 0 end
          and (p.proargdefaults is null) = (p.pronargdefaults = 0)
          and case when v_source.gate = 'validator' then
                not p.prosecdef and p.prorettype = 'boolean'::regtype and p.provolatile = 'i'
                and pg_catalog.cardinality(p.proacl) = 1 and p.proacl @> v_acl
              else p.prosecdef and p.prorettype = 'jsonb'::regtype and p.provolatile = 'v'
                and pg_catalog.cardinality(p.proacl) = 2 and p.proacl @> v_service_acl end;
        if not found then
            raise exception 'unexpected_d1_issuance_core_source' using detail = v_source.signature;
        end if;
        if v_source.gate = 'validator' then continue; end if;

        v_old := '{}'; v_new := '{}';
        case v_source.gate
            when 'none' then null;
            when 'admin' then v_old := array[v_admin || v_denied || v_end]; v_new := array[''];
            when 'checkpoint' then
                v_old := array[v_admin || $gate$        -- Derive without locking; private assertion locks membership before pool.
        select * into v_pool from public.d1_pools where namespace = p_namespace;
        perform public.d1_assert_refund_service_scope_private(p_authorized_by, p_namespace, v_pool.pool);
$gate$ || v_end]; v_new := array[''];
            when 'active_owner' then
                v_old := array[v_admin || $gate$        -- Discover without locking; the assertion locks membership then pool and
        -- rechecks this binding after any wait. Even absence stays serialized.
        perform public.d1_assert_refund_service_scope_private(
            p_authorized_by, p_namespace,
            (select pool from public.d1_pools where namespace = p_namespace));
$gate$ || v_end]; v_new := array[''];
            when 'unsigned', 'outcome' then
                -- 051/055: keep the original derivation and preparation recheck.
                -- Replace 049's membership+pool assertion with its pool binding
                -- lock/check only, before the original preparation SHARE lock.
                v_pad := case v_source.gate when 'unsigned' then '        ' else '            ' end;
                v_tail := case v_source.gate when 'unsigned' then '    -- Unlocked discovery only;'
                    else '    v_lookup := public.d1_load_issuance_outcome(' end;
                v_old := array[v_admin, v_end || v_tail, v_pad || v_assert];
                v_new := array[E'    begin\n', E'    end;\n' || v_tail, pg_catalog.format($lock$%1$sperform 1 from public.d1_pools where namespace = v_pool.namespace and pool = v_pool.pool for update;
%1$sif not found then
%1$s    raise exception 'unauthorized_admin_wallet' using errcode = '42501';
%1$send if;$lock$, v_pad)];
        end case;
        for i in 1..pg_catalog.cardinality(v_old) loop
            if pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_old[i], '')) <> pg_catalog.length(v_old[i]) then
                raise exception 'unexpected_d1_issuance_core_source' using detail = v_source.signature || ' gate anchor';
            end if;
            v_body := pg_catalog.replace(v_body, v_old[i], v_new[i]);
        end loop;
        v_name := pg_catalog.split_part(v_source.signature, '(', 1);
        v_names := pg_catalog.array_append(v_names, v_name);
        v_signatures := pg_catalog.array_append(v_signatures, 'public.' || pg_catalog.replace(v_source.signature, '(', '_automatic_core('));
        v_arguments := pg_catalog.array_append(v_arguments, v_source.arguments);
        v_bodies := pg_catalog.array_append(v_bodies, v_body);
    end loop;

    -- All sources are pinned before DDL. Only explicit qualified call targets
    -- in this closed graph change; the pinned pure key validator stays shared.
    for i in 1..pg_catalog.cardinality(v_names) loop
        v_body := v_bodies[i];
        foreach v_name in array v_names loop
            v_body := pg_catalog.replace(v_body, 'public.' || v_name || '(', 'public.' || v_name || '_automatic_core(');
        end loop;
        v_signature := v_signatures[i];
        execute pg_catalog.format('create function public.%I(%s) returns jsonb language plpgsql '
            'security definer set search_path = '''' as %L', v_names[i] || '_automatic_core', v_arguments[i], v_body);
        execute 'alter function ' || v_signature || ' owner to postgres';
        execute 'revoke all on function ' || v_signature || ' from public, anon, authenticated, service_role';
        if not exists (select 1 from pg_catalog.pg_proc p where p.oid = pg_catalog.to_regprocedure(v_signature)
            and p.proowner = 'postgres'::regrole and pg_catalog.cardinality(p.proacl) = 1 and p.proacl @> v_acl
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')) then
            raise exception 'unexpected_d1_issuance_core_acl' using detail = v_signature;
        end if;
    end loop;
end;
$migration$;
commit;
