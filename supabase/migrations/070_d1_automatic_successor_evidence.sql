-- Dormant evidence only. Apply as postgres under quiesced schema DDL.
begin;
set local search_path = '';

create function public.d1_load_automatic_successor_evidence(
    p_actor text, p_namespace uuid, p_pool text, p_request_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_input jsonb; v_history jsonb; v_checkpoint jsonb; v_anchor jsonb;
    v_first bigint; v_head bigint; v_closed bigint; v_page_count bigint; v_record_count bigint;
    v_cursor numeric; v_records bigint := 0; v_previous numeric := 0;
    v_tx public.d1_transaction_records%rowtype; v_record jsonb; v_context jsonb;
    v record; v_payment jsonb; v_request jsonb; v_operation jsonb; v_raw jsonb; v_binding jsonb;
    v_operation_id numeric; v_index integer; v_deadline bigint; v_money bigint;
    v_signed text; v_bytes bytea; v_outcome jsonb; v_inclusion jsonb; v_retirement jsonb; v_observation jsonb;
    v_sequence bigint; v_envelope text; v_outcome_hash text; v_balance text; v_fee jsonb;
    v_entries jsonb := '[]'; v_result jsonb;
    v_hash constant text := '^[0-9a-f]{64}$';
    v_uint constant text := '^(0|[1-9][0-9]{0,19})$';
    v_positive constant text := '^[1-9][0-9]{0,18}$';
    v_money_max constant numeric := 9223372036854775807;
    v_passphrase constant text := 'Test SDF Network ; September 2015';
begin
    -- Same live membership -> pool -> current preparation -> provenance as 065/067.
    -- Never authorize a historical actor as part of reading that actor's records.
    begin
        perform public.d1_require_issuance_service_scope(p_actor,p_namespace,p_pool);
        select p.input into v_input from public.d1_preparations p
            where p.namespace = p_namespace and p.request_id = p_request_id
              and p.input @> pg_catalog.jsonb_build_object('request_id',p_request_id,'authorized_by',p_actor,
                  'payment',pg_catalog.jsonb_build_object('pool',p_pool)) for share;
        if not found then raise insufficient_privilege; end if;
        perform 1 from public.d1_automatic_preparations a
            where a.namespace = p_namespace and a.request_id = p_request_id and a.actor = p_actor
              and a.incident_id = v_input #>> '{request,incident_id}'
              and a.transaction_hash = v_input #>> '{payment,transaction_hash}'
              and a.operation_id = v_input #>> '{payment,operation_id}'
              and a.proof = (v_input -> 'payment') || (v_input - array['request_id','authorized_by','payment','request'])
            for share;
        if not found then raise insufficient_privilege; end if;
    exception when insufficient_privilege or serialization_failure then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end;
    -- A retained MVCC history snapshot can predate a pool-lock wait, since
    -- ordinary history ingestion need not update the pool row it locks.
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then raise invalid_parameter_value; end if;
    v_history := public.d1_load_transaction_history_state_automatic_core(p_namespace,p_actor);
    v_checkpoint := v_history -> 'checkpoint';
    if (v_history @> pg_catalog.jsonb_build_object('namespace',p_namespace,'pool',p_pool,'network','TESTNET','coverage_complete',true)
        and pg_catalog.jsonb_typeof(v_checkpoint -> 'cursor') = 'string' and v_checkpoint ->> 'cursor' ~ v_uint
        and pg_catalog.jsonb_typeof(v_checkpoint -> 'ledger_hash') = 'string' and v_checkpoint ->> 'ledger_hash' ~ v_hash) is not true then
        raise invalid_parameter_value;
    end if;
    v_first := (v_history ->> 'first_ledger')::bigint; v_head := (v_checkpoint ->> 'through_ledger')::bigint;
    v_closed := (v_checkpoint ->> 'closed_at')::bigint; v_cursor := (v_checkpoint ->> 'cursor')::numeric;
    v_page_count := (v_history ->> 'page_count')::bigint; v_record_count := (v_history ->> 'record_count')::bigint;
    if (v_first between 1 and v_head and v_head <= 4294967295 and v_closed between 0 and 9007199254740991
        and v_page_count between 1 and 9007199254740991 and v_record_count between 0 and 1000
        and (v_record_count = 0) = (v_cursor = 0) and v_cursor <= 18446744073709551615) is not true then raise invalid_parameter_value; end if;
    v_anchor := pg_catalog.jsonb_build_object('sequence',v_head,'hash',v_checkpoint -> 'ledger_hash','closedAt',v_closed);

    -- Audit the whole 024 chain, including empty pages. These receipts establish
    -- count, cursor continuity and historical anchors; the 068 cursor is unrelated.
    if not (with pages as (
        select p.*, (p.receipt ->> 'page_count')::bigint as n,
            pg_catalog.jsonb_array_length(p.page -> 'records') as size,
            pg_catalog.jsonb_build_object('cursor',p.page -> 'to_cursor','through_ledger',p.through_ledger,
                'ledger_hash',p.ledger_hash,'closed_at',p.page -> 'closed_at') as checkpoint
        from public.d1_transaction_pages p where p.namespace = p_namespace
    ), chain as (
        select p.*, row_number() over w as ordinal,
            lag(p.page ->> 'to_cursor',1,'0') over w as previous_cursor,
            lag(p.through_ledger,1,0::bigint) over w as previous_ledger, lag(p.ledger_hash) over w as previous_hash,
            lag((p.page ->> 'closed_at')::bigint,1,0::bigint) over w as previous_close,
            sum(p.size) over (order by p.n rows unbounded preceding) as running_count
        from pages p window w as (order by p.n)
    ) select count(*) = v_page_count and coalesce(sum(size),0) = v_record_count
        and coalesce(bool_and((n = ordinal and size between 0 and 100
            and from_cursor = previous_cursor and page ->> 'from_cursor' = from_cursor
            and through_ledger between greatest(previous_ledger,v_first) and v_head and ledger_hash ~ v_hash
            and page ->> 'to_cursor' ~ v_uint and (page ->> 'to_cursor')::numeric between from_cursor::numeric and v_cursor
            and (size = 0) = (page ->> 'to_cursor' = from_cursor)
            and (page ->> 'closed_at')::bigint between previous_close and v_closed
            and (through_ledger <> previous_ledger or (ledger_hash = previous_hash and (page ->> 'closed_at')::bigint = previous_close))
            and page @> pg_catalog.jsonb_build_object('through_ledger',through_ledger,'ledger_hash',ledger_hash,'revision',1)
            and receipt @> pg_catalog.jsonb_build_object('kind','d1_transaction_page','revision',1,'network','TESTNET',
                'namespace',p_namespace,'pool',p_pool,'first_ledger',v_first,'record_count',running_count,'page_record_count',size)
            and receipt -> 'page' = page and receipt -> 'checkpoint' = checkpoint
            and (n <> v_page_count or (size = 0 and checkpoint = v_checkpoint))) is true),false) from chain) then
        raise invalid_parameter_value;
    end if;

    for v_tx in select r.* from public.d1_transaction_records r where r.namespace = p_namespace
        order by r.paging_token::numeric limit 1001 loop
        v_records := v_records + 1;
        v_record := v_tx.record; v_context := v_record #> '{context,anchor}';
        if (v_records <= v_record_count and v_tx.transaction_hash ~ v_hash and v_tx.paging_token ~ v_uint
            and v_record @> pg_catalog.jsonb_build_object('network','TESTNET','transactionHash',v_tx.transaction_hash,
                'pagingToken',v_tx.paging_token,'context',pg_catalog.jsonb_build_object('pool',p_pool,'firstLedger',v_first))
            and public.release_request_valid_key(v_record ->> 'source') and v_record -> 'feePayer' = v_record -> 'source'
            and v_record ->> 'outcome' in ('success','failed') and v_record ->> 'ledgerHash' ~ v_hash
            and v_tx.paging_token::numeric > v_previous and v_tx.paging_token::numeric <= v_cursor
            and mod(v_tx.paging_token::numeric,4096) = 0 and mod(trunc(v_tx.paging_token::numeric / 4096),1048576) > 0
            and trunc(v_tx.paging_token::numeric / 4294967296) = (v_record ->> 'ledger')::numeric
            and (v_record ->> 'ledger')::bigint between v_first and (v_context ->> 'sequence')::bigint
            and (v_record ->> 'closedAt')::bigint between 0 and (v_context ->> 'closedAt')::bigint
            and ((v_record -> 'ledger') <> (v_context -> 'sequence') or
                (v_record -> 'ledgerHash' = v_context -> 'hash' and v_record -> 'closedAt' = v_context -> 'closedAt'))
            and exists (select 1 from public.d1_transaction_pages p
                cross join lateral pg_catalog.jsonb_array_elements(p.page -> 'records') member(value)
                where p.namespace = p_namespace and p.through_ledger = (v_context ->> 'sequence')::bigint
                  and p.ledger_hash = v_context ->> 'hash' and p.page -> 'closed_at' = v_context -> 'closedAt'
                  and v_tx.paging_token::numeric > p.from_cursor::numeric and v_tx.paging_token::numeric <= (p.page ->> 'to_cursor')::numeric
                  and member.value = v_record)) is not true then raise invalid_parameter_value; end if;
        v_previous := v_tx.paging_token::numeric;
        if v_record ->> 'source' <> p_pool and v_record -> 'poolOperationSourceIndices' = '[]' then continue; end if;
        if v_record ->> 'outcome' <> 'success' then raise invalid_parameter_value; end if;

        -- Preserve the existing pre-principal, positive issued-trustline setup case.
        -- Operation type alone is not setup evidence. Join the 019 operation and 024 transaction.
        if v_record -> 'poolOperationSourceIndices' <> '[]' and not exists (
            select 1 from pg_catalog.jsonb_array_elements_text(v_record -> 'poolOperationSourceIndices') i(idx)
            where v_record -> 'operationTypes' -> i.idx::integer is distinct from '6'::jsonb
        ) then
            if exists (select 1 from pg_catalog.jsonb_array_elements_text(v_record -> 'poolOperationSourceIndices') i(idx)
                where not exists (
                    select 1 from public.d1_discovery_operations d
                    cross join lateral (select d.record -> 'operation' op) o
                    where d.namespace = p_namespace and d.transaction_hash = v_tx.transaction_hash
                      and d.operation_id = (v_previous + i.idx::integer + 1)::text and d.paging_token = d.operation_id
                      and d.record -> 'ledger' = v_record -> 'ledger' and o.op #> '{raw,transaction}' = v_record #> '{raw,transaction}'
                      and o.op @> pg_catalog.jsonb_build_object('sdk_type',6,'source',p_pool,'raw',pg_catalog.jsonb_build_object(
                          'operation',pg_catalog.jsonb_build_object('id',d.operation_id,'paging_token',d.operation_id,
                          'transaction_hash',v_tx.transaction_hash,'transaction_successful',true,'type','change_trust','type_i',6,'source_account',p_pool)))
                      and o.op #>> '{raw,operation,asset_code}' ~ '^[A-Za-z0-9]{1,12}$'
                      and o.op #>> '{raw,operation,asset_type}' = case when length(o.op #>> '{raw,operation,asset_code}') <= 4
                          then 'credit_alphanum4' else 'credit_alphanum12' end
                      and public.release_request_valid_key(o.op #>> '{raw,operation,asset_issuer}')
                      and o.op #>> '{raw,operation,limit}' ~ '^(0|[1-9][0-9]{0,11})\.[0-9]{7}$'
                      and (o.op #>> '{raw,operation,limit}')::numeric * 10000000 between 1 and v_money_max
                      and not exists (select 1 from public.d1_discovery_operations income
                          left join public.d1_operating_credit_observations credit on credit.namespace = income.namespace
                              and credit.operation_id = income.operation_id and credit.receipt #> '{observation,record}' = income.record
                          where income.namespace = p_namespace and income.operation_id::numeric < d.operation_id::numeric
                            and income.record #>> '{operation,kind}' = 'incoming_payment' and credit.operation_id is null))) then
                raise invalid_parameter_value;
            end if;
            continue;
        end if;
        if (v_record -> 'operationTypes' = '[14]' and v_record -> 'poolOperationSourceIndices' = '[0]'
            and v_record ->> 'source' = p_pool) is not true then raise invalid_parameter_value; end if;

        -- No journal reader is called with a historical principal. The pool lock
        -- serializes the canonical writers; every spending record needs one closed join.
        select p.request_id, p.input, p.receipt as prep, a.actor, a.incident_id, a.proof,
            a.transaction_hash as payment_hash, a.operation_id, d.payment, d.donation_stroops, d.allocated_stroops as total,
            l.allocated_stroops, l.allocated_at, l.authorized_by as allocator, q.request, q.state, q.authorized_by as reserver, q.reserved_at,
            i.receipt as intent, s.receipt as reservation, u.receipt as unsigned, g.receipt as signed, g.snapshot_hash as signed_snapshot,
            m.receipt as attempt, m.attempt_id, o.receipt as outcome, x.receipt as retirement, f.receipt as fee,
            op.record as operation, op.paging_token as operation_token, t.record as payment_tx
        into strict v
        from public.d1_issuance_retirements x
        join public.d1_issuance_sequences s using (namespace,request_id)
        join public.d1_submission_attempts m on m.request_id = x.request_id and m.receipt ->> 'transaction_hash' = v_tx.transaction_hash
        join public.d1_issuance_outcomes o on o.request_id = x.request_id and o.attempt_id = m.attempt_id
        join public.d1_automatic_preparations a on a.request_id = x.request_id and a.namespace = x.namespace
        join public.d1_preparations p on p.request_id = x.request_id and p.namespace = x.namespace
        join public.release_requests q on q.request_id = p.request_id
        join public.donation_allocations l on l.request_id = p.request_id
            and l.transaction_hash = a.transaction_hash and l.operation_id = a.operation_id
        join public.donation_payments d on d.transaction_hash = a.transaction_hash and d.operation_id = a.operation_id
        join public.d1_issuance_intents i on i.request_id = p.request_id
        join public.d1_unsigned_transactions u on u.request_id = p.request_id
        join public.d1_signed_transactions g on g.request_id = p.request_id
        join public.d1_issuance_fee_commitments f on f.request_id = p.request_id
        join public.d1_discovery_operations op on op.namespace = x.namespace and op.transaction_hash = a.transaction_hash and op.operation_id = a.operation_id
        join public.d1_transaction_records t on t.namespace = x.namespace and t.transaction_hash = a.transaction_hash
        where x.namespace = p_namespace and x.request_id <> p_request_id
          and not exists (select 1 from public.d1_active_issuance_sequences own where own.request_id = x.request_id);

        v_payment := public.donation_payment_content(v.payment);
        v_request := public.release_request_content(v.request);
        v_deadline := (v.input ->> 'confirmed_at')::bigint + 300;
        v_money := ((v_request ->> 'amount')::numeric * 10000000)::bigint;
        v_binding := pg_catalog.jsonb_build_object('request_id',v.request_id,'namespace',p_namespace,'pool',p_pool,'network','TESTNET');
        if (v_money > 0 and v_money = v.donation_stroops and v_money = v.total and v_money = v.allocated_stroops
            and v.state = 'reserved' and v.actor = v.reserver and v.actor = v.allocator and public.release_request_valid_key(v.actor)
            and v_payment = v.payment and v_request = v.request and v_payment @> pg_catalog.jsonb_build_object(
                'transaction_hash',v.payment_hash,'operation_id',v.operation_id,'pool',p_pool)
            and v.input @> pg_catalog.jsonb_build_object('request_id',v.request_id,'authorized_by',v.actor,'payment',v_payment,'request',v_request)
            and v.proof = v_payment || (v.input - array['request_id','authorized_by','payment','request'])
            and v_request @> pg_catalog.jsonb_build_object('asset',v_payment -> 'asset','amount',v_payment -> 'amount',
                'donor',v_payment -> 'donor','incident_id',v.incident_id,'deadline',pg_catalog.to_char(
                    pg_catalog.to_timestamp(v_deadline) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'))
            and v.input ->> 'memo_hash' = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('vaca.d1.donation.v1' || E'\n' || v.incident_id,'UTF8')),'hex')
            and v.prep @> pg_catalog.jsonb_build_object('revision',1,'state','allocated','request_id',v.request_id,'allocation',
                pg_catalog.jsonb_build_object('payment',v_payment,'allocated_amount',v_request -> 'amount','state','allocated','reservation',
                pg_catalog.jsonb_build_object('request_id',v.request_id,'authorized_by',v.actor,'request',v_request,'state','reserved')))
            and (v.prep #>> '{allocation,reservation,reserved_at}')::timestamptz = v.reserved_at
            and (v.prep #>> '{allocation,allocated_at}')::timestamptz = v.allocated_at
            and v.intent = v_binding || pg_catalog.jsonb_build_object('kind','d1_issuance_request_intent','revision',1,
                'preparation_input',v.input,'preparation',v.prep)) is not true then raise invalid_parameter_value; end if;

        v_operation_id := v.operation_id::numeric; v_index := mod(v_operation_id,4096)::integer - 1;
        v_operation := v.operation -> 'operation'; v_raw := v_operation #> '{raw,operation}';
        if (v.operation_id ~ '^[1-9][0-9]{0,19}$' and v_operation_id <= 18446744073709551615
            and v_index >= 0 and v_operation_id = (v.payment_tx ->> 'pagingToken')::numeric + v_index + 1
            and (v.payment_tx ->> 'pagingToken')::numeric < v_previous and v.operation_token = v.operation_id
            and v.operation @> pg_catalog.jsonb_build_object('operation_id',v.operation_id,'paging_token',v.operation_id,
                'ledger',v.input -> 'ledger','transaction_hash',v.payment_hash)
            and v.payment_tx @> pg_catalog.jsonb_build_object('outcome','success','ledger',v.input -> 'ledger','closedAt',v.input -> 'confirmed_at')
            and (v.payment_tx ->> 'closedAt')::bigint <= (v_record ->> 'closedAt')::bigint
            and v.payment_tx -> 'operationTypes' -> v_index = '1' and not (v.payment_tx -> 'poolOperationSourceIndices' @> pg_catalog.jsonb_build_array(v_index))
            and v_operation @> pg_catalog.jsonb_build_object('kind','incoming_payment','sdk_type',1,'asset',v_payment -> 'asset',
                'amount',v_payment -> 'amount','donor',v_payment -> 'donor','source',v_payment -> 'donor','pool',p_pool,
                'confirmed_at',v.input -> 'confirmed_at','memo',pg_catalog.jsonb_build_object('type','hash','value',v.input -> 'memo_hash'))
            and v_operation #> '{raw,transaction}' = v.payment_tx #> '{raw,transaction}'
            and v.payment_tx #>> '{raw,transaction,memo_type}' = 'hash'
            and v.payment_tx #>> '{raw,transaction,memo}' = pg_catalog.encode(pg_catalog.decode(v.input ->> 'memo_hash','hex'),'base64')
            and v_raw @> pg_catalog.jsonb_build_object('id',v.operation_id,'paging_token',v.operation_id,'transaction_hash',v.payment_hash,
                'transaction_successful',true,'type','payment','type_i',1,'source_account',v_payment -> 'donor','from',v_payment -> 'donor',
                'to',p_pool,'amount',v_payment -> 'amount','created_at',v.payment_tx #> '{raw,transaction,created_at}')
            and not (v_raw ?| array['source_account_muxed','from_muxed','to_muxed'])
            and case when v_payment #>> '{asset,type}' = 'native' then v_raw ->> 'asset_type' = 'native'
                and not (v_raw ?| array['asset_code','asset_issuer']) else v_raw -> 'asset_code' = v_payment #> '{asset,code}'
                and v_raw -> 'asset_issuer' = v_payment #> '{asset,issuer}' and v_raw ->> 'asset_type' =
                case when length(v_payment #>> '{asset,code}') <= 4 then 'credit_alphanum4' else 'credit_alphanum12' end end
            and exists (select 1 from public.d1_discovery_pages p
                cross join lateral pg_catalog.jsonb_array_elements(p.page -> 'records') member(value)
                where p.namespace = p_namespace and p.through_ledger between (v.input ->> 'ledger')::bigint and v_head
                  and v_operation_id > p.from_cursor::numeric and v_operation_id <= (p.page ->> 'to_cursor')::numeric
                  and member.value = v.operation)
            and not exists (select 1 from public.d1_operating_credit_observations c
                where c.namespace = p_namespace and c.operation_id = v.operation_id)) is not true then raise invalid_parameter_value; end if;

        v_sequence := (v.reservation ->> 'transaction_sequence')::bigint;
        v_signed := v.signed ->> 'signed_xdr'; v_outcome := v.outcome -> 'observed_outcome'; v_fee := v.fee;
        v_balance := v_outcome ->> 'claimableBalanceId';
        if (octet_length(v_signed) between 4 and 65536 and v_signed ~ '^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
            and v_sequence > 0 and v.reservation ->> 'transaction_sequence' ~ v_positive
            and v.reservation ->> 'observed_account_sequence' ~ v_uint and (v.reservation ->> 'observed_account_sequence')::numeric + 1 = v_sequence
            and v_fee ->> 'issuance_fee_stroops' ~ v_positive and v_fee ->> 'future_refund_fee_stroops' ~ v_positive
            and (v_fee ->> 'issuance_fee_stroops')::numeric + (v_fee ->> 'future_refund_fee_stroops')::numeric <= v_money_max
            and v_balance ~ '^00000000[0-9a-f]{64}$') is not true then raise invalid_parameter_value; end if;
        v_bytes := pg_catalog.decode(v_signed,'base64');
        v_envelope := pg_catalog.encode(pg_catalog.sha256(v_bytes),'hex');
        v_outcome_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_outcome::text,'UTF8')),'hex');
        if (pg_catalog.replace(pg_catalog.encode(v_bytes,'base64'),E'\n','') = v_signed
            and v.reservation @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_issuance_sequence_reservation','revision',1,
                'transaction_sequence',v_sequence::text)) and v.reservation -> 'intent' = v.intent
            and v.unsigned -> 'reservation' = v.reservation and v.signed -> 'reservation' = v.reservation
            and v.attempt -> 'reservation' = v.reservation and v_fee -> 'reservation' = v.reservation
            and v.unsigned @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_unsigned_transaction_journal','revision',1,
                'transaction_hash',v_tx.transaction_hash,'deadline',v_request -> 'deadline','transaction_sequence',v_sequence::text))
            and v.signed @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_signed_transaction_journal','revision',1,
                'transaction_hash',v_tx.transaction_hash,'envelope_hash',v_envelope,'snapshot_hash',v.signed_snapshot))
            and v.signed_snapshot ~ v_hash and v.attempt ->> 'snapshot_hash' ~ v_hash
            and v.attempt @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_submission_attempt','revision',1,'attempt_id',v.attempt_id,
                'transaction_hash',v_tx.transaction_hash,'envelope_hash',v_envelope))
            and v.outcome @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_issuance_outcome_journal','revision',1,'attempt_id',v.attempt_id,
                'transaction_hash',v_tx.transaction_hash,'envelope_hash',v_envelope,'outcome_hash',v_outcome_hash))
            and v_outcome = pg_catalog.jsonb_build_object('kind','d1_initial_issuance_outcome','revision',1,'observation',v_record,
                'outcome','success','claimableBalanceId',v_balance)
            and v_fee @> (v_binding || pg_catalog.jsonb_build_object('kind','d1_issuance_fee_commitment','revision',1,
                'deadline',v_request -> 'deadline','issuance_fee_stroops',v_record -> 'feeBidStroops',
                'future_refund_fee_stroops',v_fee ->> 'future_refund_fee_stroops'))
            and (v_record ->> 'feeChargedStroops')::numeric between 0 and (v_fee ->> 'issuance_fee_stroops')::numeric
            and v_record @> pg_catalog.jsonb_build_object('envelopeXdr',v_signed,'sequence',v_sequence::text)
            and (v_record ->> 'closedAt')::bigint < v_deadline) is not true then raise invalid_parameter_value; end if;

        v_inclusion := pg_catalog.jsonb_build_object('sequence',v_record -> 'ledger','hash',v_record -> 'ledgerHash','closedAt',v_record -> 'closedAt');
        v_observation := v.retirement -> 'observation'; v_retirement := v_observation -> 'anchor';
        if (v.retirement = v_binding || pg_catalog.jsonb_build_object('kind','d1_automatic_issuance_retirement','revision',1,
                'attempt_id',v.attempt_id,'transaction_hash',v_tx.transaction_hash,'outcome_hash',v_outcome_hash,
                'reserved_transaction_sequence',v_sequence::text,'inclusion',v_inclusion,'observation',v_observation)
            and v_observation = pg_catalog.jsonb_build_object('namespace',p_namespace,'pool',p_pool,'networkPassphrase',v_passphrase,
                'anchor',v_retirement,'sequence',v_observation ->> 'sequence','lastModifiedLedger',(v_observation ->> 'lastModifiedLedger')::bigint)
            and v_retirement = pg_catalog.jsonb_build_object('sequence',(v_retirement ->> 'sequence')::bigint,
                'hash',v_retirement ->> 'hash','closedAt',(v_retirement ->> 'closedAt')::bigint)
            and v_retirement ->> 'hash' ~ v_hash and (v_retirement ->> 'sequence')::bigint between (v_record ->> 'ledger')::bigint + 1 and v_head
            and (v_observation ->> 'lastModifiedLedger')::bigint between (v_record ->> 'ledger')::bigint and (v_retirement ->> 'sequence')::bigint
            and (v_retirement ->> 'closedAt')::bigint between (v_record ->> 'closedAt')::bigint and v_closed
            and v_observation ->> 'sequence' ~ v_positive and (v_observation ->> 'sequence')::numeric between v_sequence and v_money_max
            and ((v_retirement ->> 'sequence')::bigint <> v_head or v_retirement = v_anchor)
            and exists (select 1 from public.d1_transaction_pages p where p.namespace = p_namespace
                and p.through_ledger = (v_retirement ->> 'sequence')::bigint and p.ledger_hash = v_retirement ->> 'hash'
                and p.page -> 'closed_at' = v_retirement -> 'closedAt' and p.page -> 'records' = '[]'
                and (p.page ->> 'to_cursor')::numeric >= v_previous)
            and exists (select 1 from public.d1_discovery_pages p where p.namespace = p_namespace
                and p.through_ledger = (v_retirement ->> 'sequence')::bigint and p.ledger_hash = v_retirement ->> 'hash'
                and p.page -> 'closed_at' = v_retirement -> 'closedAt' and p.page -> 'records' = '[]')) is not true then raise invalid_parameter_value; end if;

        v_entries := v_entries || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'request_id',v.request_id,'actor',v.actor,'payment',pg_catalog.jsonb_build_object('transaction_hash',v.payment_hash,'operation_id',v.operation_id),
            'allocation',pg_catalog.jsonb_build_object('asset',v_request -> 'asset','amount_stroops',v_money::text,
                'beneficiary',v_request -> 'beneficiary','deadline',v_deadline),
            'issuance',pg_catalog.jsonb_build_object('transaction_hash',v_tx.transaction_hash,'envelope_hash',v_envelope,'sequence',v_sequence::text,
                'attempt_id',v.attempt_id,'outcome_hash',v_outcome_hash,'claimable_balance_id',v_balance),
            'inclusion',v_inclusion,'retirement',v_retirement || pg_catalog.jsonb_build_object(
                'account_sequence',v_observation -> 'sequence','last_modified_ledger',v_observation -> 'lastModifiedLedger'),
            'future_refund_fee_stroops',v_fee -> 'future_refund_fee_stroops'));
    end loop;

    if v_records <> v_record_count or v_previous <> v_cursor or pg_catalog.jsonb_array_length(v_entries) <> (
        select count(*) from public.d1_issuance_retirements r where r.namespace = p_namespace
    ) or exists (select 1 from pg_catalog.jsonb_array_elements(v_entries) e having
        count(*) <> count(distinct e #>> '{payment,operation_id}') or count(*) <> count(distinct e ->> 'request_id')
        or count(*) <> count(distinct e #>> '{issuance,attempt_id}') or count(*) <> count(distinct e #>> '{issuance,sequence}')
        or count(*) <> count(distinct e #>> '{issuance,transaction_hash}') or count(*) <> count(distinct e #>> '{issuance,claimable_balance_id}')
    ) then raise invalid_parameter_value; end if;
    select coalesce(pg_catalog.jsonb_agg(e order by (e #>> '{payment,operation_id}')::numeric),'[]') into v_entries
        from pg_catalog.jsonb_array_elements(v_entries) e;
    v_result := pg_catalog.jsonb_build_object('kind','d1_automatic_successor_evidence','revision',1,'network','TESTNET',
        'actor',p_actor,'namespace',p_namespace,'pool',p_pool,'request_id',p_request_id,'anchor',v_anchor,
        'history',pg_catalog.jsonb_build_object('first_ledger',v_first,'cursor',v_checkpoint -> 'cursor','page_count',v_page_count,'record_count',v_record_count),
        'entry_count',pg_catalog.jsonb_array_length(v_entries),'entries',v_entries);
    v_result := v_result || pg_catalog.jsonb_build_object('evidence_hash',pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_result::text,'UTF8')),'hex'));
    if pg_catalog.octet_length(pg_catalog.convert_to(v_result::text,'UTF8')) > 1048576 then raise invalid_parameter_value; end if;
    return v_result;
exception when data_exception or no_data_found or too_many_rows then
    raise exception 'automatic_successor_evidence_unavailable' using errcode = '22023';
end;
$$;

revoke all on function public.d1_load_automatic_successor_evidence(text,uuid,text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.d1_load_automatic_successor_evidence(text,uuid,text,uuid) to service_role;

do $$
begin
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = 'public.d1_load_automatic_successor_evidence(text,uuid,text,uuid)'::regprocedure
          and p.proowner = 'postgres'::regrole and cardinality(p.proacl) = 2
          and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[])
        or exists (select 1 from pg_catalog.pg_roles r where not r.rolsuper and r.rolname <> 'service_role'
            and pg_catalog.has_function_privilege(r.oid,'public.d1_load_automatic_successor_evidence(text,uuid,text,uuid)','EXECUTE')) then
        raise exception 'unexpected_d1_automatic_successor_evidence_acl';
    end if;
end;
$$;

comment on function public.d1_load_automatic_successor_evidence(text,uuid,text,uuid) is
    'Dormant service-scoped projection of canonical historical evidence; not settlement, financial authorization, or ownership transfer.';
commit;
