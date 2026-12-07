-- Local T10 boundary; applies after 062–064 under the trusted migration owner.
begin;
set local search_path = '';

create function public.d1_automatic_issuance(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid, p_operation text, p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_required text[] := '{}';
    v_optional text[] := '{}';
    v_key text;
    v_limit numeric := 100;
    v_after text := '0';
    v_attempt_id uuid;
begin
    -- Membership SHARE, then current pool UPDATE, both retained until commit.
    perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
    -- Keep pool -> preparation order used by the journals. Both locked reads
    -- test the binding predicates on the tuples that survive any lock wait.
    perform 1 from public.d1_preparations p
        where p.request_id = p_request_id and p.namespace = p_namespace
          and p.input ->> 'request_id' = p_request_id::text
          and p.input ->> 'authorized_by' = p_actor and p.input #>> '{payment,pool}' = p_pool
        for share;
    if not found then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;
    perform 1 from public.d1_automatic_preparations a
        where a.request_id = p_request_id and a.namespace = p_namespace
          and a.actor = p_actor and a.proof ->> 'pool' = p_pool
        for share;
    if not found then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;

    -- This allowlist describes only non-identity arguments of the 064 originals.
    case p_operation
        when 'd1_register_issuance_intent', 'd1_load_unsigned_transaction',
             'd1_load_issuance_fee_commitments', 'd1_load_signed_transaction',
             'd1_load_submission_attempt', 'd1_load_issuance_outcome',
             'd1_load_active_issuance_sequence', 'd1_load_discovery_checkpoint',
             'd1_load_discovery_state', 'd1_load_transaction_history_state',
             'd1_load_operating_credit_state' then null;
        when 'd1_reserve_issuance_sequence' then v_required := array['p_observed_account_sequence'];
        when 'd1_save_unsigned_transaction' then v_required := array['p_unsigned_xdr','p_transaction_hash'];
        when 'd1_record_issuance_fee_commitment' then v_required := array['p_issuance_fee_stroops','p_future_refund_fee_stroops'];
        when 'd1_load_initial_financial_observation' then v_required := array['p_snapshot_hash'];
        when 'd1_record_initial_financial_observation', 'd1_record_fresh_initial_financial_observation'
            then v_required := array['p_snapshot'];
        when 'd1_record_signed_transaction' then v_required := array['p_snapshot_hash','p_signed_xdr'];
        when 'd1_claim_submission_attempt' then v_required := array['p_snapshot_hash','p_attempt_id'];
        when 'd1_record_issuance_outcome' then v_required := array['p_observed_outcome'];
        when 'd1_record_discovery_page', 'd1_record_transaction_page' then v_required := array['p_page'];
        when 'd1_load_operating_credit' then v_required := array['p_operation_id'];
        when 'd1_record_operating_credit' then v_required := array['p_observation'];
        when 'd1_list_transaction_records', 'd1_list_operating_credits' then v_optional := array['p_after','p_limit'];
        else raise exception 'invalid_automatic_issuance_operation' using errcode = '22023';
    end case;
    if pg_catalog.jsonb_typeof(p_payload) is distinct from 'object' then
        raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
    end if;
    if not (p_payload ?& v_required) or p_payload - (v_required || v_optional) <> '{}'::jsonb then
        raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
    end if;
    for v_key in select pg_catalog.jsonb_object_keys(p_payload) loop
        case v_key
            when 'p_snapshot', 'p_page', 'p_observed_outcome', 'p_observation' then null; -- unchanged JSONB
            when 'p_limit' then
                if pg_catalog.jsonb_typeof(p_payload -> v_key) <> 'number' then
                    raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
                end if;
                v_limit := (p_payload ->> v_key)::numeric;
                if v_limit <> pg_catalog.trunc(v_limit) or v_limit not between -2147483648 and 2147483647 then
                    raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
                end if;
            else
                if pg_catalog.jsonb_typeof(p_payload -> v_key) <> 'string' then
                    raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
                end if;
        end case;
    end loop;
    if p_payload ? 'p_after' then v_after := p_payload ->> 'p_after'; end if;
    if p_payload ? 'p_attempt_id' then
        begin
            v_attempt_id := (p_payload ->> 'p_attempt_id')::uuid;
        exception when invalid_text_representation then
            raise exception 'invalid_automatic_issuance_arguments' using errcode = '22023';
        end;
    end if;

    case p_operation
        -- Request journals: only the bound automatic request.
        when 'd1_register_issuance_intent' then return public.d1_register_issuance_intent_automatic_core(p_request_id, p_actor);
        when 'd1_reserve_issuance_sequence' then return public.d1_reserve_issuance_sequence_automatic_core(p_request_id, p_actor, p_payload ->> 'p_observed_account_sequence');
        when 'd1_load_unsigned_transaction' then return public.d1_load_unsigned_transaction_automatic_core(p_request_id, p_actor);
        when 'd1_save_unsigned_transaction' then return public.d1_save_unsigned_transaction_automatic_core(p_request_id, p_actor, p_payload ->> 'p_unsigned_xdr', p_payload ->> 'p_transaction_hash');
        when 'd1_load_issuance_fee_commitments' then return public.d1_load_issuance_fee_commitments_automatic_core(p_request_id, p_actor);
        when 'd1_record_issuance_fee_commitment' then return public.d1_record_issuance_fee_commitment_automatic_core(p_request_id, p_actor, p_payload ->> 'p_issuance_fee_stroops', p_payload ->> 'p_future_refund_fee_stroops');
        when 'd1_load_initial_financial_observation' then return public.d1_load_initial_financial_observation_automatic_core(p_request_id, p_actor, p_payload ->> 'p_snapshot_hash');
        when 'd1_record_initial_financial_observation' then return public.d1_record_initial_financial_observation_automatic_core(p_request_id, p_actor, p_payload -> 'p_snapshot');
        when 'd1_record_fresh_initial_financial_observation' then return public.d1_record_fresh_initial_financial_observation_automatic_core(p_request_id, p_actor, p_payload -> 'p_snapshot');
        when 'd1_load_signed_transaction' then return public.d1_load_signed_transaction_automatic_core(p_request_id, p_actor);
        when 'd1_record_signed_transaction' then return public.d1_record_signed_transaction_automatic_core(p_request_id, p_actor, p_payload ->> 'p_snapshot_hash', p_payload ->> 'p_signed_xdr');
        when 'd1_load_submission_attempt' then return public.d1_load_submission_attempt_automatic_core(p_request_id, p_actor);
        when 'd1_claim_submission_attempt' then return public.d1_claim_submission_attempt_automatic_core(p_request_id, p_actor, p_payload ->> 'p_snapshot_hash', v_attempt_id);
        when 'd1_load_issuance_outcome' then return public.d1_load_issuance_outcome_automatic_core(p_request_id, p_actor);
        when 'd1_record_issuance_outcome' then return public.d1_record_issuance_outcome_automatic_core(p_request_id, p_actor, p_payload -> 'p_observed_outcome');
        -- Shared namespace accounting, not a grant over any returned request.
        when 'd1_load_active_issuance_sequence' then return public.d1_load_active_issuance_sequence_automatic_core(p_namespace, p_actor);
        when 'd1_load_discovery_checkpoint' then return public.d1_load_discovery_checkpoint_automatic_core(p_namespace, p_actor);
        when 'd1_record_discovery_page' then return public.d1_record_discovery_page_automatic_core(p_namespace, p_actor, p_payload -> 'p_page');
        when 'd1_load_discovery_state' then return public.d1_load_discovery_state_automatic_core(p_namespace, p_actor);
        when 'd1_load_operating_credit' then return public.d1_load_operating_credit_automatic_core(p_namespace, p_actor, p_payload ->> 'p_operation_id');
        when 'd1_record_operating_credit' then return public.d1_record_operating_credit_automatic_core(p_namespace, p_actor, p_payload -> 'p_observation');
        when 'd1_load_transaction_history_state' then return public.d1_load_transaction_history_state_automatic_core(p_namespace, p_actor);
        when 'd1_record_transaction_page' then return public.d1_record_transaction_page_automatic_core(p_namespace, p_actor, p_payload -> 'p_page');
        when 'd1_list_transaction_records' then return public.d1_list_transaction_records_automatic_core(p_namespace, p_actor, v_after, v_limit::integer);
        when 'd1_load_operating_credit_state' then return public.d1_load_operating_credit_state_automatic_core(p_namespace, p_actor);
        when 'd1_list_operating_credits' then return public.d1_list_operating_credits_automatic_core(p_namespace, p_actor, v_after, v_limit::integer);
    end case;
end;
$$;

alter function public.d1_automatic_issuance(text, uuid, text, uuid, text, jsonb) owner to postgres;
revoke all on function public.d1_automatic_issuance(text, uuid, text, uuid, text, jsonb)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_automatic_issuance(text, uuid, text, uuid, text, jsonb) to service_role;
-- Fail atomically on unexpected default grants or inherited application access.
do $$
begin
    if (select count(*) = 1 and bool_and(cardinality(p.proacl) = 2
            and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[]
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE'))
        from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace
          and p.proname = 'd1_automatic_issuance') is not true then
        raise exception 'unexpected_d1_automatic_issuance_acl';
    end if;
end;
$$;
comment on function public.d1_automatic_issuance(text, uuid, text, uuid, text, jsonb) is
    'Trusted backend only: authenticate the actor. Dispatches fixed 064 journals after live scope and automatic request provenance checks.';
commit;
