-- Remainder-only explicit no-age evidence. No historical rows, hashes or grants change.
-- Preserve the effective 058 admission gates; never reinstall the original 043 body.
begin;
do $migration$
declare
    change record; target oid; body text; definition text; updated text;
    old_anchor text; new_anchor text; i integer;
    definitions text[] := '{}'; metadata jsonb := '{}'; saved record;
begin
    for change in select * from (values
        ('public.d1_revalidate_remainder_financial_snapshot_private(uuid,text,jsonb)',
         '07fc868e534fda20cd3cebf5f4ee4b77',true,
         array[
$old$    max_money constant numeric := 9223372036854775807;$old$,
$old$    for operand in select * from (values
        (f -> 'startedAt',253402300799),(f -> 'observedAt',253402300799),(f -> 'expiresAt',253402300799),
        (f -> 'maximumAgeSeconds',30),(f -> 'futureToleranceSeconds',2),(p_snapshot -> 'observedAt',253402300799),
        (p_snapshot -> 'expiresAt',253402300799),(cp -> 'through_ledger',4294967295),(cp -> 'closed_at',253402300799),$old$,
$old$    if (age >= 1 and first_ledger >= 1 and current_ledger >= first_ledger and started <= observed
        and observed <= capture_now + tolerance and observed - started <= age and capture_now - started <= age
        and observed - closed <= age and closed - observed <= tolerance and capture_now - closed < age
        and closed - capture_now <= tolerance and expires = closed + age and observed < expires$old$,
$old$    if final_now < capture_now or final_now < deadline or final_now >= expires or final_now >= (c ->> 'valid_until')::numeric
        or final_now - started > age or final_now - closed >= age or closed - final_now > tolerance then$old$
         ], array[
$new$    no_age boolean;
    max_money constant numeric := 9223372036854775807;$new$,
$new$    -- 042 requires all keys. Only the complete explicit JSON-null triple opts in.
    no_age := (f -> 'maximumAgeSeconds' = 'null'::jsonb and f -> 'expiresAt' = 'null'::jsonb
        and p_snapshot -> 'expiresAt' = 'null'::jsonb) is true;
    if not no_age then
        for operand in select * from (values
            (f -> 'maximumAgeSeconds',30),(f -> 'expiresAt',253402300799),
            (p_snapshot -> 'expiresAt',253402300799)
        ) s(body,maximum) loop
            if (pg_catalog.jsonb_typeof(operand.body) = 'number' and operand.body::text ~ '^(0|[1-9][0-9]*)$') is not true then
                raise exception 'invalid_remainder_money_number' using errcode = '22023';
            end if;
            if operand.body::text::numeric > operand.maximum then
                raise exception 'invalid_remainder_money_number' using errcode = '22023';
            end if;
        end loop;
    end if;
    for operand in select * from (values
        (f -> 'startedAt',253402300799),(f -> 'observedAt',253402300799),
        (f -> 'futureToleranceSeconds',2),(p_snapshot -> 'observedAt',253402300799),
        (cp -> 'through_ledger',4294967295),(cp -> 'closed_at',253402300799),$new$,
$new$    if (first_ledger >= 1 and current_ledger >= first_ledger and started <= observed
        and observed <= capture_now + tolerance and closed - observed <= tolerance
        and closed - capture_now <= tolerance
        and (no_age or (age >= 1 and observed - started <= age and capture_now - started <= age
            and observed - closed <= age and capture_now - closed < age
            and expires = closed + age and observed < expires))$new$,
$new$    if final_now < capture_now or final_now < deadline or final_now >= (c ->> 'valid_until')::numeric
        or closed - final_now > tolerance
        or (not no_age and (final_now >= expires or final_now - started > age or final_now - closed >= age)) then$new$
         ]),
        ('public.d1_load_remainder_submission_attempt(uuid,text)',
         '217203b2357e6bbfdf6656cd2477efea',false,
         array[
$old$        if (attempt.receipt ->> 'claimed_at')::numeric >= (attempt.receipt ->> 'expires_at')::numeric then
            raise exception 'remainder_submission_conflict' using errcode = '23505';
        end if;$old$
         ], array[
$new$        -- Explicit mode discrimination: SQL NULL comparison is not authorization.
        if (attempt.receipt -> 'expires_at' = 'null'::jsonb
            and evidence #> '{snapshot,expiresAt}' = 'null'::jsonb
            and evidence #> '{snapshot,funding,expiresAt}' = 'null'::jsonb
            and evidence #> '{snapshot,funding,maximumAgeSeconds}' = 'null'::jsonb) is true then
            -- Historical reads do not renew a transaction or compare its age with now.
            if ((attempt.receipt ->> 'claimed_at')::numeric < (journal #>> '{candidate,valid_until}')::numeric) is not true then
                raise exception 'remainder_submission_conflict' using errcode = '23505';
            end if;
        else
            if (pg_catalog.jsonb_typeof(attempt.receipt -> 'expires_at') = 'number'
                and pg_catalog.jsonb_typeof(evidence #> '{snapshot,funding,expiresAt}') = 'number'
                and pg_catalog.jsonb_typeof(evidence #> '{snapshot,funding,maximumAgeSeconds}') = 'number') is not true then
                raise exception 'remainder_submission_conflict' using errcode = '23505';
            end if;
            if (attempt.receipt ->> 'claimed_at')::numeric >= (attempt.receipt ->> 'expires_at')::numeric then
                raise exception 'remainder_submission_conflict' using errcode = '23505';
            end if;
        end if;$new$
         ])
    ) as changes(signature,digest,private,old_anchors,new_anchors) loop
        target := pg_catalog.to_regprocedure(change.signature);
        if not exists (select 1 from pg_catalog.pg_proc p where p.oid = target
            and pg_catalog.md5(p.prosrc) = change.digest and p.proowner = 'postgres'::regrole
            and p.prosecdef and p.proconfig = array['search_path=""']
            and p.prolang = (select oid from pg_catalog.pg_language where lanname = 'plpgsql')
            and case when change.private then
                pg_catalog.cardinality(p.proacl) = 1 and p.proacl @> array['postgres=X/postgres']::aclitem[]
            else pg_catalog.cardinality(p.proacl) = 2
                and p.proacl @> array['postgres=X/postgres','service_role=X/postgres']::aclitem[] end) then
            raise exception 'unexpected_d1_remainder_no_age_definition' using errcode = 'P0001';
        end if;
        select p.prosrc, pg_catalog.pg_get_functiondef(p.oid) into strict body, definition
            from pg_catalog.pg_proc p where p.oid = target;
        metadata := metadata || pg_catalog.jsonb_build_object(target::text,
            (select pg_catalog.jsonb_build_object('row',pg_catalog.to_jsonb(p)-'prosrc',
                'comment',pg_catalog.obj_description(p.oid,'pg_proc')) from pg_catalog.pg_proc p where p.oid = target));
        if pg_catalog.cardinality(change.old_anchors) <> pg_catalog.cardinality(change.new_anchors)
            or pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition,body,'')) <> pg_catalog.length(body) then
            raise exception 'unexpected_d1_remainder_no_age_definition' using errcode = 'P0001';
        end if;
        updated := body;
        for i in 1..pg_catalog.cardinality(change.old_anchors) loop
            old_anchor := change.old_anchors[i]; new_anchor := change.new_anchors[i];
            if pg_catalog.length(updated) - pg_catalog.length(pg_catalog.replace(updated,old_anchor,'')) <> pg_catalog.length(old_anchor) then
                raise exception 'unexpected_d1_remainder_no_age_definition' using errcode = 'P0001';
            end if;
            updated := pg_catalog.replace(updated,old_anchor,new_anchor);
        end loop;
        definitions := pg_catalog.array_append(definitions,pg_catalog.replace(definition,body,updated));
    end loop;
    -- Validate both source bodies before DDL. Any drift or metadata change rolls back both.
    foreach definition in array definitions loop execute definition; end loop;
    for saved in select * from pg_catalog.jsonb_each(metadata) loop
        if (select pg_catalog.jsonb_build_object('row',pg_catalog.to_jsonb(p)-'prosrc',
            'comment',pg_catalog.obj_description(p.oid,'pg_proc')) from pg_catalog.pg_proc p where p.oid = saved.key::oid)
            is distinct from saved.value then
            raise exception 'unexpected_d1_remainder_no_age_metadata' using errcode = 'P0001';
        end if;
    end loop;
end;
$migration$;
commit;
