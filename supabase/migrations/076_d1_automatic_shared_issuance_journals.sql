-- Forward-only cutover: new automatic writes use 028/030/031, with no
-- changes to historical 072–074 rows or to the existing journal FKs.
begin;
set local search_path = '';

-- Pure classification. Writers already hold the canonical pool/owner locks.
-- First observation owns the journal lane; preparation provenance alone does
-- not relabel a genuine legacy journal reached through the 065 dispatcher.
create function public.d1_issuance_journal_lane_private(p_request_id uuid)
returns text language sql stable set search_path = '' as $$
    with lanes as (
        select case
            when receipt @> '{"kind":"d1_initial_financial_observation","revision":1,"snapshot":{"kind":"d1_initial_financial_snapshot","revision":1}}' then 'legacy'
            when receipt @> '{"kind":"d1_automatic_financial_observation","revision":1,"snapshot":{"kind":"d1_automatic_financial_snapshot","revision":1}}' then 'automatic'
            else 'conflict' end as lane
        from public.d1_initial_financial_observations where request_id = p_request_id
        union all
        select case
            when receipt @> '{"kind":"d1_signed_transaction_journal","revision":1}' then 'legacy'
            when receipt @> '{"kind":"d1_automatic_signed_transaction_journal","revision":1}' then 'automatic'
            else 'conflict' end
        from public.d1_signed_transactions where request_id = p_request_id
        union all
        select case
            when receipt @> '{"kind":"d1_submission_attempt","revision":1}' then 'legacy'
            when receipt @> '{"kind":"d1_automatic_submission_attempt","revision":1}' then 'automatic'
            else 'conflict' end
        from public.d1_submission_attempts where request_id = p_request_id
        union all
        select case when receipt @> '{"kind":"d1_automatic_financial_observation","revision":1,"snapshot":{"kind":"d1_automatic_financial_snapshot","revision":1}}'
            then 'historical' else 'conflict' end
        from public.d1_automatic_financial_observations where request_id = p_request_id
        union all
        select case when receipt @> '{"kind":"d1_automatic_signed_transaction_journal","revision":1}'
            then 'historical' else 'conflict' end
        from public.d1_automatic_signed_transactions where request_id = p_request_id
        union all
        select case when receipt @> '{"kind":"d1_automatic_submission_attempt","revision":1}'
            then 'historical' else 'conflict' end
        from public.d1_automatic_submission_attempts where request_id = p_request_id
    )
    select case when min(lane) is distinct from max(lane) then 'conflict' else coalesce(min(lane),'empty') end
    from lanes;
$$;

create function public.d1_require_issuance_journal_lane_private(p_request_id uuid, p_expected text)
returns text language plpgsql stable set search_path = '' as $$
declare v_lane text := public.d1_issuance_journal_lane_private(p_request_id);
begin
    if v_lane = 'conflict' or (p_expected is not null and v_lane not in ('empty',p_expected)) then
        raise exception 'issuance_journal_lane_conflict' using errcode = '23505';
    end if;
    return v_lane;
end;
$$;

create function public.d1_shared_issuance_pair_private(p_request_id uuid, p_signed jsonb, p_attempt jsonb)
returns boolean language sql stable set search_path = '' as $$
    select case public.d1_issuance_journal_lane_private(p_request_id)
        when 'legacy' then p_signed @> '{"kind":"d1_signed_transaction_journal","revision":1}'
            and p_attempt @> '{"kind":"d1_submission_attempt","revision":1}'
        when 'automatic' then p_signed @> '{"kind":"d1_automatic_signed_transaction_journal","revision":1}'
            and p_attempt @> '{"kind":"d1_automatic_submission_attempt","revision":1}'
            and exists (select 1 from public.d1_initial_financial_observations
                where request_id = p_request_id and snapshot_hash = p_attempt ->> 'snapshot_hash')
        else false end is true;
$$;

-- 062 orders membership before pool, then 064 owns the preparation, sequence
-- and unsigned-journal locks. The first read is discovery only.
create function public.d1_load_scoped_automatic_unsigned_private(p_request_id uuid, p_actor text)
returns jsonb language plpgsql set search_path = '' as $$
declare v_namespace uuid; v_pool text; v_lookup jsonb;
begin
    select p.namespace, d.pool into v_namespace, v_pool from public.d1_preparations p
        join public.d1_pools d on d.namespace = p.namespace where p.request_id = p_request_id;
    perform public.d1_require_issuance_service_scope(p_actor, v_namespace, v_pool);
    v_lookup := public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
    if v_lookup ->> 'namespace' is distinct from v_namespace::text or v_lookup ->> 'pool' is distinct from v_pool then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;
    return v_lookup;
exception when insufficient_privilege or serialization_failure then
    raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
end;
$$;

revoke all on function public.d1_issuance_journal_lane_private(uuid),
    public.d1_require_issuance_journal_lane_private(uuid,text),
    public.d1_shared_issuance_pair_private(uuid,jsonb,jsonb),
    public.d1_load_scoped_automatic_unsigned_private(uuid,text)
    from public, anon, authenticated, service_role;

-- Replace precisely the effective pre-076 bodies. Keep original signatures,
-- owner, grants and function attributes (including 066/069 invoker cores).
do $cutover$
declare
    s record; v_oid oid; v_body text; v_original text; v_statement text;
    v_old text[]; v_new text[]; v_anchor text; v_table text;
    v_lane_guard constant text := $sql$
    perform public.d1_require_issuance_journal_lane_private(p_request_id, %L);$sql$;
    v_expiry constant text := $sql$
    if v_previous is not null and v_now >= (p_snapshot ->> 'expiresAt')::numeric then
        raise exception 'automatic_financial_observation_expired' using errcode = '22023';
    end if;$sql$;
begin
    for s in select * from (values
        ('d1_load_automatic_financial_observation(uuid,text,text)','0e5a31c39d544ff8723e643085ffc037cbe874d1f2a421cd1e96c13c7d7a1770','auto_obs_read'),
        ('d1_load_automatic_signed_transaction(uuid,text)','a02b91eaf718d59b50c04e71052f290dc2e860ef9783ad866e81a696beaa45d2','auto_signed_read'),
        ('d1_load_automatic_submission_attempt(uuid,text)','31ae93b9e43468da0ea93af2c8befe6e44e77218de8250cc79ca8f76a615b9d5','auto_attempt_read'),
        ('d1_record_automatic_financial_observation(uuid,text,jsonb)','f0fad8e0ce3835e4225ad7e100369faa0af3eb520068f31f10417103a7494c3a','auto_obs_write'),
        ('d1_record_fresh_automatic_financial_observation(uuid,text,jsonb)','d40b884b7a1631e5ad1c7e68bd5cc7f5069f1394abd4af847f0ef6186164d63b','auto_fresh'),
        ('d1_record_automatic_signed_transaction(uuid,text,text,text)','eb1e8e0201b7568019192afee1b77d50994befdd3c7252b0b3c89070990c7357','auto_sign'),
        ('d1_claim_automatic_submission_attempt(uuid,text,text,uuid)','c800d4878cc6028bd8cca3a3613c1af1a36e053c8486aa50296ecbcd295bfb94','auto_claim'),
        ('d1_load_initial_financial_observation(uuid,text,text)','d8efd72464c6b46621513f14e197691eba2883da9cd7b59c4ada51243460979d','shared_read'),
        ('d1_load_signed_transaction(uuid,text)','361dabbe5c84d3c20229dbd0a5b373894530a56e9d07c0afd094dc589fa8ab3b','shared_read'),
        ('d1_load_submission_attempt(uuid,text)','105385d0c16cfbc158d2012943b53c1f4c401498241d20fe36299847223d4fc0','shared_read'),
        ('d1_record_initial_financial_observation(uuid,text,jsonb)','ac469c4af3aa09d243c780a4900ac08b80d31666f4213ed3073dff7d32df79e4','legacy'),
        ('d1_record_fresh_initial_financial_observation(uuid,text,jsonb)','9b20696214f83e8cf597527d5ee3feb6707a6fea80977a77ad2ff26108980c56','legacy'),
        ('d1_record_signed_transaction(uuid,text,text,text)','5efc4ef18dac854bca9c2a358f6b39030b9dd435b4ceff15fd2bcb8f245787a4','legacy'),
        ('d1_claim_submission_attempt(uuid,text,text,uuid)','4414b36b72acfcacc87540690fc125204bed845030d5747b2a40092db0116705','legacy'),
        ('d1_record_issuance_outcome(uuid,text,jsonb)','e7f7dd6fc1ae10888b42b38e57b92f7ef05d7c2b8e78ad1326c87b954584231c','outcome'),
        ('d1_load_initial_financial_observation_automatic_core(uuid,text,text)','4598409849714a6b2f7672859b63d7a2ec7930a3b846b70cd9090643be8b764a','shared_read'),
        ('d1_load_signed_transaction_automatic_core(uuid,text)','610850194e18668e336b20223258657b5b40e6526fd2007cdb83b9f8b68661f0','shared_read'),
        ('d1_load_submission_attempt_automatic_core(uuid,text)','941498e4cb4f41020f817e36def23e323a21cbb719dd006986998ab2fa0a1fce','shared_read'),
        ('d1_record_initial_financial_observation_automatic_core(uuid,text,jsonb)','77de4cfbfba97f882eef996d1453ae3a537b639858843d14cf7a42102bf0f40a','legacy'),
        ('d1_record_fresh_initial_financial_observation_automatic_core(uuid,text,jsonb)','898eff9b5cd8588848da009918e75a138cdf765796c07f2d7e6e5461449655b8','legacy'),
        ('d1_record_signed_transaction_automatic_core(uuid,text,text,text)','b7c7432022eda3c43a09a3b162050dc8293af23556a2e7d6ab58a2f942ae8aa2','legacy'),
        ('d1_claim_submission_attempt_automatic_core(uuid,text,text,uuid)','fd8a3dad1a1c59070128e47600ad0f90b4d24f18873e78096eb5850c64f97a89','legacy'),
        ('d1_record_issuance_outcome_automatic_core(uuid,text,jsonb)','2329003a9f8a6c12da35165b8a01fac777012e0816f1a5eb6259b904b1da9288','outcome'),
        ('d1_retire_automatic_issuance_sequence_core(text,uuid,text,uuid,jsonb)','c3dff49df941392bd0f5dc6d4473456113d721e5182cecf0624a8fa102815ac2','retirement'),
        ('d1_issuance_observer_work_core(text,uuid,text,boolean,text,text,jsonb)','614aa629ef3a0b40263023075572d2973dda7a596d0eb0ab0dc49d5c437ce884','observer'),
        ('d1_load_automatic_successor_evidence(text,uuid,text,uuid)','a8964f566f39ff1921a73a89832366af74622047a6164cb5e49b1ebba12c302b','successor'),
        ('d1_capture_donor_payment(uuid,text,text,text,text)','87ee7572667c4fe96b7caefaf4dbc4fa5129532a31e66397cab5534c4e166cd2','donor')
    ) as expected(signature,digest,route) loop
        select p.oid, p.prosrc, pg_catalog.pg_get_functiondef(p.oid)
            into v_oid, v_original, v_statement from pg_catalog.pg_proc p
            where p.oid = pg_catalog.to_regprocedure('public.' || s.signature)
              and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') = s.digest
              and p.proowner = 'postgres'::regrole and p.proconfig = array['search_path=""']
              and p.prosecdef = (s.route not in ('retirement','observer'))
              and p.proacl @> array['postgres=X/postgres']::aclitem[]
              and case when s.signature like '%_automatic_core(%' or s.route in ('retirement','observer')
                  then pg_catalog.cardinality(p.proacl) = 1
                  else pg_catalog.cardinality(p.proacl) = 2 and p.proacl @> array['service_role=X/postgres']::aclitem[] end;
        if not found then
            raise exception 'unexpected_d1_shared_issuance_source' using detail = s.signature;
        end if;

        v_body := v_original;
        if s.route like 'auto_%' then
            v_body := pg_catalog.replace(v_body, 'public.d1_load_unsigned_transaction_automatic_core(',
                'public.d1_load_scoped_automatic_unsigned_private(');
        end if;
        case s.route
        when 'shared_read', 'legacy' then
            -- After the original auth + pool/owner lock, before journal replay
            -- or write; 029 checks its kind as before, 064's clone uses this too.
            v_anchor := pg_catalog.substring(v_body, E'(?m)^    v_(?:lookup|signed) := public[.]d1_[^\\n]+;');
            v_old := array[v_anchor];
            v_new := array[v_anchor || pg_catalog.format(v_lane_guard, case when s.route = 'legacy' then 'legacy' end)];
        when 'auto_obs_read', 'auto_signed_read', 'auto_attempt_read' then
            v_table := case s.route when 'auto_obs_read' then 'financial_observations'
                when 'auto_signed_read' then 'signed_transactions' else 'submission_attempts' end;
            v_anchor := pg_catalog.substring(v_body, '    select receipt into v_[a-z]+ from public[.]d1_automatic_' || v_table || '[^;]+;');
            v_old := array[v_anchor];
            v_new := array[pg_catalog.format($sql$    case public.d1_require_issuance_journal_lane_private(p_request_id, null)
    when 'historical' then
    %s
    when 'automatic' then
    %s
    else null;
    end case;$sql$, v_anchor, pg_catalog.replace(v_anchor, 'd1_automatic_' || v_table,
                (case when s.route = 'auto_obs_read' then 'd1_initial_' else 'd1_' end) || v_table))];
        when 'auto_obs_write' then
            v_old := array[
                $sql$    v_hash := pg_catalog.encode$sql$,
                $sql$    if v_previous is not null then$sql$,
                $sql$    v_now := extract(epoch from pg_catalog.clock_timestamp());$sql$,
                $sql$    if exists (select 1 from public.d1_automatic_financial_observations where request_id = p_request_id) then
        raise exception 'automatic_financial_observation_conflict' using errcode = '23505';
    end if;$sql$,
                'public.d1_automatic_financial_observations',
                '    v_fee := public.d1_load_issuance_fee_commitments_automatic_core'];
            v_new := array[
                pg_catalog.format(v_lane_guard, 'automatic') || E'\n' || v_old[1],
                '    if v_previous is not null and not p_revalidate then',
                v_old[3] || v_expiry,
                '    if v_previous is not null then return v_previous; end if;',
                'public.d1_initial_financial_observations',
                $sql$    perform 1 from public.d1_active_issuance_sequences
        where namespace = (v_lookup ->> 'namespace')::uuid and request_id = p_request_id;
    if not found then raise exception 'automatic_financial_observation_unavailable' using errcode = '22023'; end if;
$sql$ || v_old[6]];
        when 'auto_fresh' then
            v_old := array['public.d1_record_automatic_financial_observation(p_request_id, p_actor, p_snapshot)'];
            v_new := array['public.d1_validate_and_record_automatic_observation_private(p_request_id, p_actor, p_snapshot, true)'];
        when 'auto_sign' then
            v_old := array[
                '    v_signed := public.d1_load_automatic_signed_transaction(p_request_id, p_actor);',
                'public.d1_automatic_financial_observations', 'public.d1_automatic_signed_transactions',
                '    return v_receipt;'];
            v_new := array[pg_catalog.format(v_lane_guard, 'automatic') || E'\n' || v_old[1],
                'public.d1_initial_financial_observations', 'public.d1_signed_transactions',
                $sql$    if extract(epoch from pg_catalog.clock_timestamp()) >= (v_fresh ->> 'expires_at')::numeric then
        raise exception 'automatic_financial_observation_expired' using errcode = '22023';
    end if;
    return v_receipt;$sql$];
        when 'auto_claim' then
            v_old := array[
                '    v_observation jsonb; v_fresh jsonb; v_now numeric;',
                '    v_lookup := public.d1_load_automatic_submission_attempt(p_request_id, p_actor);',
                $sql$    if v_signed ->> 'snapshot_hash' is distinct from p_snapshot_hash then
        raise exception 'automatic_signed_transaction_conflict' using errcode = '23505';
    end if;$sql$,
                'public.d1_automatic_financial_observations', 'public.d1_automatic_submission_attempts',
                $sql$(v_fresh ->> 'expires_at')::numeric$sql$,
                $sql$'envelope_hash',v_signed -> 'envelope_hash',$sql$,
                $sql$    v_attempt := pg_catalog.jsonb_build_object('kind','d1_automatic_submission_attempt'$sql$];
            v_new := array[
                v_old[1] || E'\n    v_signed_expiry numeric; v_envelope text;',
                pg_catalog.format(v_lane_guard, 'automatic') || E'\n' || v_old[2],
                $sql$    select (receipt #>> '{snapshot,expiresAt}')::numeric into strict v_signed_expiry
        from public.d1_initial_financial_observations
        where request_id = p_request_id and snapshot_hash = v_signed ->> 'snapshot_hash' for update;
    if v_signed_expiry is null then
        raise exception 'automatic_signed_transaction_conflict' using errcode = '23505';
    end if;$sql$,
                'public.d1_initial_financial_observations', 'public.d1_submission_attempts',
                $sql$least(v_signed_expiry, (v_fresh ->> 'expires_at')::numeric)$sql$,
                $sql$'envelope_hash',v_envelope,$sql$,
                $sql$    v_envelope := pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(v_signed ->> 'signed_xdr','base64')),'hex');
    if v_envelope is distinct from v_signed ->> 'envelope_hash' then
        raise exception 'automatic_signed_transaction_conflict' using errcode = '23505';
    end if;
$sql$ || v_old[8]];
        when 'outcome' then
            v_old := array[$sql$    if v_signed -> 'transaction_hash' is distinct from v_attempt -> 'transaction_hash'$sql$];
            v_new := array[$sql$    if not public.d1_shared_issuance_pair_private(p_request_id, v_signed, v_attempt)
       or v_signed -> 'transaction_hash' is distinct from v_attempt -> 'transaction_hash'$sql$];
        when 'retirement' then
            v_old := array[$sql$        and u.receipt -> 'reservation' = s.receipt$sql$];
            v_new := array[$sql$        and public.d1_shared_issuance_pair_private(p_request_id, t.receipt, m.receipt)
$sql$ || v_old[1]];
        when 'observer' then
            v_old := array[$sql$        if v_attempt is not null and (v_claim @>$sql$];
            v_new := array[$sql$        v_evidence_conflict := public.d1_issuance_journal_lane_private(v_request) in ('historical','conflict');
        if v_attempt is not null and (not v_evidence_conflict
            and public.d1_shared_issuance_pair_private(v_request, v_signed, v_claim) and v_claim @>$sql$];
        when 'successor' then
            v_old := array[$sql$            and v.signed @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_signed_transaction_journal','revision',1,$sql$,
                $sql$v.attempt @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_submission_attempt','revision',1,'attempt_id',$sql$];
            v_new := array[$sql$            and public.d1_shared_issuance_pair_private(v.request_id, v.signed, v.attempt)
            and v.signed @> (v_binding || pg_catalog.jsonb_build_object($sql$,
                $sql$v.attempt @> (v_binding || pg_catalog.jsonb_build_object('attempt_id',$sql$];
        when 'donor' then
            v_old := array[
                'and (s.request_id is null or s.namespace = p_namespace) as binding_ok,',
                $sql$from public.d1_initial_financial_observations o where o.request_id = a.request_id),'[]'::jsonb),$sql$,
                $sql$from public.d1_automatic_financial_observations n where n.request_id = a.request_id),'[]'::jsonb),$sql$];
            v_new := array[
                $sql$and (s.request_id is null or s.namespace = p_namespace)
            and public.d1_issuance_journal_lane_private(a.request_id) <> 'conflict' as binding_ok,$sql$,
                $sql$from public.d1_initial_financial_observations o where o.request_id = a.request_id
                    and o.receipt ->> 'kind' = 'd1_initial_financial_observation'),'[]'::jsonb),$sql$,
                $sql$from (
                    select request_id, snapshot_hash, receipt from public.d1_automatic_financial_observations where request_id = a.request_id
                    union all
                    select request_id, snapshot_hash, receipt from public.d1_initial_financial_observations
                        where request_id = a.request_id and receipt ->> 'kind' = 'd1_automatic_financial_observation'
                ) n),'[]'::jsonb),$sql$];
        end case;

        for i in 1..pg_catalog.cardinality(v_old) loop
            if v_old[i] is null or v_new[i] is null or
                (pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body,v_old[i],'')))
                <> pg_catalog.length(v_old[i]) * (case
                    when s.route = 'auto_obs_write' and i = 5 or s.route = 'auto_claim' and i = 6 then 2 else 1 end) then
                raise exception 'unexpected_d1_shared_issuance_anchor' using detail = s.signature || ':' || i;
            end if;
            v_body := pg_catalog.replace(v_body,v_old[i],v_new[i]);
        end loop;

        if s.route = 'auto_obs_write' then
            -- Replay of a shared hash is still evidence. Freshness instead runs
            -- the same 072 validation even for an already-persisted hash.
            execute pg_catalog.format('create function public.d1_validate_and_record_automatic_observation_private'
                '(p_request_id uuid,p_actor text,p_snapshot jsonb,p_revalidate boolean) returns jsonb '
                'language plpgsql set search_path = '''' as %L', v_body);
            revoke all on function public.d1_validate_and_record_automatic_observation_private(uuid,text,jsonb,boolean)
                from public, anon, authenticated, service_role;
            v_body := $sql$
begin
    return public.d1_validate_and_record_automatic_observation_private(p_request_id, p_actor, p_snapshot, false);
end;
$sql$;
        end if;
        execute pg_catalog.replace(v_statement, v_original, v_body);
        if not exists (select 1 from pg_catalog.pg_proc p where p.oid = v_oid and p.prosrc = v_body) then
            raise exception 'unexpected_d1_shared_issuance_replacement' using detail = s.signature;
        end if;
    end loop;
end;
$cutover$;

do $acl$
begin
    if exists (select 1 from pg_catalog.pg_proc p
        where p.oid in (
            'public.d1_issuance_journal_lane_private(uuid)'::regprocedure,
            'public.d1_require_issuance_journal_lane_private(uuid,text)'::regprocedure,
            'public.d1_shared_issuance_pair_private(uuid,jsonb,jsonb)'::regprocedure,
            'public.d1_load_scoped_automatic_unsigned_private(uuid,text)'::regprocedure,
            'public.d1_validate_and_record_automatic_observation_private(uuid,text,jsonb,boolean)'::regprocedure)
          and (p.proowner <> 'postgres'::regrole or p.proacl is distinct from array['postgres=X/postgres']::aclitem[])) then
        raise exception 'unexpected_d1_shared_issuance_acl';
    end if;
end;
$acl$;
commit;
