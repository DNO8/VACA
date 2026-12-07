-- Owner-private normalized arithmetic only: not provenance, freshness or funding authority.
begin;
create function public.d1_assert_automatic_financial_arithmetic(
    p_principal jsonb, p_account jsonb, p_fees jsonb, p_budget jsonb
) returns void language plpgsql immutable set search_path = '' as $$
declare
    r record; v jsonb; a jsonb; b jsonb; k text; code text; issuer text;
    previous_code text; previous_issuer text; previous_request text;
    previous_operation numeric := 0; operation numeric; amount numeric;
    maximum constant numeric := 9223372036854775807;
    native_net numeric; base_fee numeric; reserve numeric; multiplier numeric;
    prior_hold numeric := 0; unissued_hold numeric; other_hold numeric;
    minimum_balance numeric; claimant_reserve numeric; transaction_fee numeric; refund_fee numeric;
    required numeric; team_cap numeric; physical_cap numeric; available numeric;
    position integer := 0; expected jsonb;
begin
    if pg_catalog.octet_length(pg_catalog.jsonb_build_array(p_principal,p_account,p_fees,p_budget)::text) > 1048576 then
        raise exception 'invalid';
    end if;
    for r in select * from (values
        (p_account,array['pool','networkPassphrase','anchor','baseFee','baseReserve','sequence','lastModifiedLedger','native','issuedBalances','account']),
        (p_account->'anchor',array['sequence','hash','closedAt']),
        (p_account->'native',array['balance','sellingLiabilities']),
        (p_account->'account',array['subentry_count','num_sponsoring','num_sponsored']),
        (p_fees,array['approvedOperatingCreditStroops','actualPoolFeesStroops','unissuedRefundOperationIds','unissuedRefundHoldStroops','priorRefundHolds','priorRefundHoldStroops','currentIssuanceFeeStroops','currentRefundHoldStroops']),
        (p_budget,array['currentMinimum','otherFutureFees','newClaimantReserve','transactionFee','newFutureRefundFee','requiredOperating','teamCap','physicalCap','availableOperating','remainingOperating'])
    ) as shapes(value,keys) loop
        if pg_catalog.jsonb_typeof(r.value) is distinct from 'object' or not (r.value ?& r.keys)
           or (select count(*) from pg_catalog.jsonb_object_keys(r.value)) <> pg_catalog.cardinality(r.keys) then
            raise exception 'invalid';
        end if;
    end loop;
    for v in select value from pg_catalog.jsonb_array_elements(pg_catalog.jsonb_build_array(
        p_principal,p_account->'issuedBalances',p_fees->'unissuedRefundOperationIds',p_fees->'priorRefundHolds')) loop
        if pg_catalog.jsonb_typeof(v) is distinct from 'array' or pg_catalog.jsonb_array_length(v) > 1000 then
            raise exception 'invalid';
        end if;
    end loop;
    if pg_catalog.jsonb_array_length(p_principal) <> pg_catalog.jsonb_array_length(p_account->'issuedBalances') + 1
       or pg_catalog.jsonb_typeof(p_account->'pool') is distinct from 'string'
       or (p_account->>'pool') !~ '^G[A-Z2-7]{55}$'
       or p_account->>'networkPassphrase' is distinct from 'Test SDF Network ; September 2015'
       or pg_catalog.jsonb_typeof(p_account#>'{anchor,hash}') is distinct from 'string'
       or (p_account#>>'{anchor,hash}') !~ '^[0-9a-f]{64}$' then raise exception 'invalid'; end if;
    for r in select * from (values
        (p_account#>'{anchor,sequence}',1::numeric,4294967295::numeric),
        (p_account#>'{anchor,closedAt}',0::numeric,9007199254740991::numeric),
        (p_account->'lastModifiedLedger',1::numeric,4294967295::numeric),
        (p_account#>'{account,subentry_count}',0::numeric,4294967295::numeric),
        (p_account#>'{account,num_sponsoring}',0::numeric,4294967295::numeric),
        (p_account#>'{account,num_sponsored}',0::numeric,4294967295::numeric)
    ) as integers(value,low,high) loop
        if pg_catalog.jsonb_typeof(r.value) is distinct from 'number' or (r.value#>>'{}') !~ '^(0|[1-9][0-9]*)$'
           or (r.value#>>'{}')::numeric not between r.low and r.high then raise exception 'invalid'; end if;
    end loop;
    if (p_account->>'lastModifiedLedger')::numeric > (p_account#>>'{anchor,sequence}')::numeric then raise exception 'invalid'; end if;
    for v in
        select value from pg_catalog.jsonb_each(p_fees) where key not in ('unissuedRefundOperationIds','priorRefundHolds')
        union all select value from pg_catalog.jsonb_each(p_budget)
        union all select value from pg_catalog.jsonb_each(p_account->'native')
        union all select value from pg_catalog.jsonb_array_elements(pg_catalog.jsonb_build_array(p_account->'baseFee',p_account->'baseReserve',p_account->'sequence'))
    loop
        if pg_catalog.jsonb_typeof(v) is distinct from 'string' or (v#>>'{}') !~ '^(0|[1-9][0-9]{0,18})$'
           or (v#>>'{}')::numeric > maximum then raise exception 'invalid'; end if;
    end loop;
    base_fee := (p_account->>'baseFee')::numeric; reserve := (p_account->>'baseReserve')::numeric;
    if base_fee = 0 or reserve = 0 then raise exception 'invalid'; end if;
    for b in select value from pg_catalog.jsonb_array_elements(p_account->'issuedBalances') loop
        if pg_catalog.jsonb_typeof(b) is distinct from 'object' or not (b ?& array['code','issuer','balance','sellingLiabilities'])
           or (select count(*) from pg_catalog.jsonb_object_keys(b)) <> 4
           or pg_catalog.jsonb_typeof(b->'code') is distinct from 'string' or (b->>'code') !~ '^[A-Za-z0-9]{1,12}$'
           or pg_catalog.jsonb_typeof(b->'issuer') is distinct from 'string' or (b->>'issuer') !~ '^G[A-Z2-7]{55}$' then
            raise exception 'invalid';
        end if;
        foreach k in array array['balance','sellingLiabilities'] loop
            if pg_catalog.jsonb_typeof(b->k) is distinct from 'string' or (b->>k) !~ '^(0|[1-9][0-9]{0,18})$'
               or (b->>k)::numeric > maximum then raise exception 'invalid'; end if;
        end loop;
    end loop;
    for v in select value from pg_catalog.jsonb_array_elements(p_principal) loop
        if pg_catalog.jsonb_typeof(v) is distinct from 'object' or not (v ?& array['asset','grossStroops','dischargedStroops','netStroops'])
           or (select count(*) from pg_catalog.jsonb_object_keys(v)) <> 4 then raise exception 'invalid'; end if;
        foreach k in array array['grossStroops','dischargedStroops','netStroops'] loop
            if pg_catalog.jsonb_typeof(v->k) is distinct from 'string' or (v->>k) !~ '^(0|[1-9][0-9]{0,18})$'
               or (v->>k)::numeric > maximum then raise exception 'invalid'; end if;
        end loop;
        if (v->>'grossStroops')::numeric - (v->>'dischargedStroops')::numeric <> (v->>'netStroops')::numeric then
            raise exception 'invalid';
        end if;
        a := v->'asset';
        if position = 0 then
            if a is distinct from '{"type":"native"}'::jsonb then raise exception 'invalid'; end if;
            native_net := (v->>'netStroops')::numeric;
        else
            if pg_catalog.jsonb_typeof(a) is distinct from 'object' or not (a ?& array['type','code','issuer'])
               or (select count(*) from pg_catalog.jsonb_object_keys(a)) <> 3 or a->>'type' is distinct from 'issued'
               or pg_catalog.jsonb_typeof(a->'code') is distinct from 'string' or (a->>'code') !~ '^[A-Za-z0-9]{1,12}$'
               or pg_catalog.jsonb_typeof(a->'issuer') is distinct from 'string' or (a->>'issuer') !~ '^G[A-Z2-7]{55}$' then
                raise exception 'invalid';
            end if;
            code := a->>'code'; issuer := a->>'issuer';
            if previous_code is not null and (code collate "C" < previous_code collate "C"
               or (code = previous_code and issuer collate "C" <= previous_issuer collate "C")) then raise exception 'invalid'; end if;
            if (select count(*) from pg_catalog.jsonb_array_elements(p_account->'issuedBalances') e
                where e->>'code' = code and e->>'issuer' = issuer) <> 1 then raise exception 'invalid'; end if;
            select e into strict b from pg_catalog.jsonb_array_elements(p_account->'issuedBalances') e
                where e->>'code' = code and e->>'issuer' = issuer;
            if (b->>'balance')::numeric - (b->>'sellingLiabilities')::numeric < (v->>'netStroops')::numeric then
                raise exception 'invalid';
            end if;
            previous_code := code; previous_issuer := issuer;
        end if;
        position := position + 1;
    end loop;
    for v in select value from pg_catalog.jsonb_array_elements(p_fees->'unissuedRefundOperationIds') loop
        if pg_catalog.jsonb_typeof(v) is distinct from 'string' or (v#>>'{}') !~ '^[1-9][0-9]{0,19}$' then raise exception 'invalid'; end if;
        operation := (v#>>'{}')::numeric;
        if operation <= previous_operation or operation > 18446744073709551615 then raise exception 'invalid'; end if;
        previous_operation := operation;
    end loop;
    for v in select value from pg_catalog.jsonb_array_elements(p_fees->'priorRefundHolds') loop
        if pg_catalog.jsonb_typeof(v) is distinct from 'object' or not (v ?& array['requestId','amountStroops'])
           or (select count(*) from pg_catalog.jsonb_object_keys(v)) <> 2
           or pg_catalog.jsonb_typeof(v->'requestId') is distinct from 'string'
           or (v->>'requestId') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
           or pg_catalog.jsonb_typeof(v->'amountStroops') is distinct from 'string'
           or (v->>'amountStroops') !~ '^[1-9][0-9]{0,18}$' then raise exception 'invalid'; end if;
        if previous_request is not null and (v->>'requestId') collate "C" <= previous_request collate "C" then raise exception 'invalid'; end if;
        amount := (v->>'amountStroops')::numeric;
        if amount > maximum then raise exception 'invalid'; end if;
        prior_hold := prior_hold + amount; previous_request := v->>'requestId';
    end loop;
    unissued_hold := pg_catalog.jsonb_array_length(p_fees->'unissuedRefundOperationIds') * base_fee;
    if unissued_hold <> (p_fees->>'unissuedRefundHoldStroops')::numeric
       or prior_hold <> (p_fees->>'priorRefundHoldStroops')::numeric then raise exception 'invalid'; end if;
    other_hold := unissued_hold + prior_hold;
    multiplier := 2 + (p_account#>>'{account,subentry_count}')::numeric + (p_account#>>'{account,num_sponsoring}')::numeric
        - (p_account#>>'{account,num_sponsored}')::numeric;
    if multiplier < 0 then raise exception 'invalid'; end if;
    minimum_balance := reserve * multiplier; claimant_reserve := 2 * reserve;
    transaction_fee := (p_fees->>'currentIssuanceFeeStroops')::numeric; refund_fee := (p_fees->>'currentRefundHoldStroops')::numeric;
    if transaction_fee < base_fee or refund_fee < 2 * base_fee then raise exception 'invalid'; end if;
    required := minimum_balance + other_hold + claimant_reserve + transaction_fee + refund_fee;
    team_cap := (p_fees->>'approvedOperatingCreditStroops')::numeric - (p_fees->>'actualPoolFeesStroops')::numeric;
    amount := (p_account#>>'{native,sellingLiabilities}')::numeric + native_net;
    if amount > maximum then raise exception 'invalid'; end if;
    physical_cap := (p_account#>>'{native,balance}')::numeric - amount;
    available := least(team_cap,physical_cap);
    foreach amount in array array[prior_hold,unissued_hold,other_hold,minimum_balance,claimant_reserve,required,team_cap,physical_cap] loop
        if amount not between 0 and maximum then raise exception 'invalid'; end if;
    end loop;
    if available < required then raise exception 'invalid'; end if;
    expected := pg_catalog.jsonb_build_object('currentMinimum',minimum_balance::text,'otherFutureFees',other_hold::text,
        'newClaimantReserve',claimant_reserve::text,'transactionFee',transaction_fee::text,'newFutureRefundFee',refund_fee::text,
        'requiredOperating',required::text,'teamCap',team_cap::text,'physicalCap',physical_cap::text,
        'availableOperating',available::text,'remainingOperating',(available-required)::text);
    if p_budget is distinct from expected then raise exception 'invalid'; end if;
exception when others then
    raise exception 'automatic_financial_snapshot_unavailable' using errcode = '22023';
end;
$$;
revoke all on function public.d1_assert_automatic_financial_arithmetic(jsonb,jsonb,jsonb,jsonb)
    from public, anon, authenticated, service_role;
commit;
