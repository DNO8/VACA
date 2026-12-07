-- Local automatic admission only. Requires 061/062; no live application authorized.
begin;

-- Provenance, not a second monetary ledger. A payment belongs to one automatic
-- preparation globally; the canonical tables continue to own all capacity.
create table public.d1_automatic_preparations (
    request_id uuid primary key references public.d1_preparations(request_id),
    namespace uuid not null references public.d1_pools(namespace),
    actor text not null,
    incident_id text not null,
    transaction_hash text not null,
    operation_id text not null,
    proof jsonb not null,
    unique (transaction_hash, operation_id)
);
alter table public.d1_automatic_preparations enable row level security;
revoke all on table public.d1_automatic_preparations
    from public, anon, authenticated, service_role;

create function public.d1_prepare_automatic(
    p_actor text, p_namespace uuid, p_pool text, p_incident_id text, p_proof jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_payment jsonb;
    v_confirmed bigint;
    v_previous public.d1_automatic_preparations%rowtype;
    v_input jsonb;
    v_beneficiary text;
    v_id uuid;
    v_receipt jsonb;
begin
    -- The backend authenticates this service identity and verifies the payment.
    -- Keep the exact membership and current pool locked through all mutations.
    perform public.d1_require_issuance_service_scope(p_actor, p_namespace, p_pool);
    if pg_catalog.jsonb_typeof(p_proof) is distinct from 'object' then
        raise exception 'invalid_automatic_preparation' using errcode = '22023';
    end if;
    if not (p_proof ?& array['transaction_hash','operation_id','donor','pool','asset','amount',
                             'confirmed_at','ledger','memo_hash'])
       or p_proof - array['transaction_hash','operation_id','donor','pool','asset','amount',
                          'confirmed_at','ledger','memo_hash'] <> '{}'::jsonb
       or pg_catalog.jsonb_typeof(p_proof -> 'confirmed_at') is distinct from 'number'
       or pg_catalog.jsonb_typeof(p_proof -> 'ledger') is distinct from 'number'
       or (p_proof ->> 'confirmed_at') !~ '^[1-9][0-9]{0,10}$'
       or (p_proof ->> 'ledger') !~ '^[1-9][0-9]{0,10}$' then
        raise exception 'invalid_automatic_preparation' using errcode = '22023';
    end if;
    v_payment := public.donation_payment_content(p_proof - array['confirmed_at','ledger','memo_hash']);
    if v_payment ->> 'pool' is distinct from p_pool then
        raise exception 'payment_binding_mismatch' using errcode = '22023';
    end if;
    v_confirmed := (p_proof ->> 'confirmed_at')::bigint;
    select * into v_previous from public.d1_automatic_preparations
        where transaction_hash = v_payment ->> 'transaction_hash'
          and operation_id = v_payment ->> 'operation_id';
    if found then
        if v_previous.namespace is distinct from p_namespace
           or v_previous.actor is distinct from p_actor
           or v_previous.incident_id is distinct from p_incident_id
           or v_previous.proof is distinct from p_proof then
            raise exception 'automatic_payment_conflict' using errcode = '23505';
        end if;
        -- Replay the immutable original input, never today's beneficiary or a
        -- renewed deadline. The canonical replay still checks pool/ledger binding.
        select input into v_input from public.d1_preparations
            where request_id = v_previous.request_id and namespace = p_namespace;
        if not found then
            raise exception 'automatic_preparation_missing' using errcode = '23503';
        end if;
        return public.d1_prepare_automatic_core(v_input);
    end if;
    -- Do not adopt manual or historical payments, even partially allocated ones.
    if exists (select 1 from public.donation_payments
               where transaction_hash = v_payment ->> 'transaction_hash'
                 and operation_id = v_payment ->> 'operation_id') then
        raise exception 'automatic_payment_conflict' using errcode = '23505';
    end if;
    select stellar_pubkey into v_beneficiary from public.incidents
        where incident_id = p_incident_id for share;
    if not found then
        raise exception 'incident_not_found' using errcode = '22023';
    end if;
    v_id := pg_catalog.gen_random_uuid();
    v_input := pg_catalog.jsonb_build_object(
        'request_id', v_id, 'authorized_by', p_actor, 'payment', v_payment,
        'confirmed_at', v_confirmed, 'ledger', p_proof -> 'ledger', 'memo_hash', p_proof -> 'memo_hash',
        'request', pg_catalog.jsonb_build_object(
            'version', 1, 'incident_id', p_incident_id, 'donor', v_payment ->> 'donor',
            'beneficiary', v_beneficiary, 'asset', v_payment -> 'asset', 'amount', v_payment ->> 'amount',
            'deadline', pg_catalog.to_char(pg_catalog.to_timestamp(v_confirmed + 300)
                at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
    v_receipt := public.d1_prepare_automatic_core(v_input);
    insert into public.d1_automatic_preparations
        (request_id, namespace, actor, incident_id, transaction_hash, operation_id, proof)
        values (v_id, p_namespace, p_actor, p_incident_id,
                v_payment ->> 'transaction_hash', v_payment ->> 'operation_id', p_proof);
    return v_receipt;
end;
$$;

revoke all on function public.d1_prepare_automatic(text, uuid, text, text, jsonb)
    from public, anon, authenticated, service_role;
grant execute on function public.d1_prepare_automatic(text, uuid, text, text, jsonb) to service_role;
comment on table public.d1_automatic_preparations is
    'Immutable automatic admission provenance; canonical payment and allocation tables own money. Not CB observation.';
comment on function public.d1_prepare_automatic(text, uuid, text, text, jsonb) is
    'Trusted backend only: authenticate the issuance service and verify payment before invoking. Allocates full payment; no issuance.';
commit;
