-- Forward additive extension of 054's donor payment snapshot: select the 072
-- automatic observations beside (never inside) the legacy array. The legacy
-- member stays exactly as 054 produced it; the automatic member is present
-- (possibly empty) — the dual-kind digest's per-request kind fence owns the
-- fail-closed semantics.
begin;
set local search_path = '';

-- 064-style anchored source surgery on 054's body: byte-preserve everything
-- except inserting the automatic member right after the legacy observations
-- member. The lateral aggregation references a.request_id directly; no extra
-- join is required.
do $extend$
declare
    v_signature constant text := 'public.d1_capture_donor_payment(uuid,text,text,text,text)';
    v_body text;
    v_arguments text;
    v_anchor text;
    v_insert text;
begin
    select p.prosrc, pg_catalog.pg_get_function_arguments(p.oid) into v_body, v_arguments
        from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure(v_signature);
    if v_body is null then
        raise exception 'unexpected_d1_donor_snapshot_source' using detail = 'missing ' || v_signature;
    end if;
    -- Anchor: the exact end of the legacy observations member.
    v_anchor := $a$                from public.d1_initial_financial_observations o where o.request_id = a.request_id),'[]'::jsonb),
$a$;
    -- Insert: the automatic member in the same lateral-aggregation shape.
    v_insert := $a$            'd1_automatic_financial_observations',coalesce((select pg_catalog.jsonb_agg(
                pg_catalog.to_jsonb(n) || pg_catalog.jsonb_build_object('receipt',n.receipt::text) order by n.snapshot_hash collate pg_catalog."C")
                from public.d1_automatic_financial_observations n where n.request_id = a.request_id),'[]'::jsonb),
$a$;
    if pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_anchor, ''))
       <> pg_catalog.length(v_anchor) then
        raise exception 'unexpected_d1_donor_snapshot_source' using detail = 'anchor not found';
    end if;
    v_body := pg_catalog.replace(v_body, v_anchor, v_anchor || v_insert);
    execute pg_catalog.format('create or replace function public.d1_capture_donor_payment(%s) returns jsonb language plpgsql '
        || 'security definer set search_path = '''' as %L', v_arguments, v_body);
    if not exists (select 1 from pg_catalog.pg_proc p
        where p.oid = pg_catalog.to_regprocedure(v_signature)
        and p.prosrc = v_body
        and position('d1_automatic_financial_observations' in p.prosrc) > 0
        and position('d1_automatic_financial_observations' in p.prosrc)
            < position('d1_signed_transactions' in p.prosrc)) then
        raise exception 'unexpected_d1_donor_snapshot_source' using detail = 'replacement mismatch';
    end if;
end;
$extend$;
commit;
