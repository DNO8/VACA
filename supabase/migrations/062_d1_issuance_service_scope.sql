-- Empty-by-default automatic CB capability. No actor provisioning, route or ledger changes.
-- Requires the existing pool registry, admin directory and release-request key validator.
begin;

create table public.d1_issuance_service_scopes (
    actor text not null check (public.release_request_valid_key(actor)),
    namespace uuid not null references public.d1_pools(namespace),
    pool text not null check (public.release_request_valid_key(pool)),
    primary key (actor, namespace, pool),
    check (actor <> pool)
);
alter table public.d1_issuance_service_scopes enable row level security;
revoke all on table public.d1_issuance_service_scopes from public, anon, authenticated, service_role;

create function public.d1_enroll_issuance_service_scope(p_actor text, p_namespace uuid, p_pool text)
returns text language plpgsql security invoker set search_path = '' as $$
begin
    if p_actor is null or not public.release_request_valid_key(p_actor)
       or p_namespace is null or p_pool is null or not public.release_request_valid_key(p_pool)
       or p_actor = p_pool then
        raise exception 'invalid_issuance_service_scope' using errcode = '22023';
    end if;
    -- Serialize exact management even when the member does not exist. Frame and
    -- domain-separate the tuple; a hash collision only causes extra waiting.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        pg_catalog.jsonb_build_array('d1.issuance.scope', p_actor, p_namespace, p_pool)::text, 0));
    -- Existing membership precedes the pool lock, as in admission. Lock the
    -- pool before inserting an absent row to avoid upgrading an FK key-share
    -- lock while an unrelated enrollment is doing the same on this pool.
    perform 1 from public.d1_issuance_service_scopes
        where actor = p_actor and namespace = p_namespace and pool = p_pool for update;
    perform 1 from public.d1_pools where namespace = p_namespace and pool = p_pool for update;
    if not found
       or exists (select 1 from public.admin_wallets where public_key = p_actor)
       or exists (select 1 from public.d1_pools where pool = p_actor) then
        raise exception 'invalid_issuance_service_scope' using errcode = '22023';
    end if;
    insert into public.d1_issuance_service_scopes (actor, namespace, pool)
        values (p_actor, p_namespace, p_pool) on conflict (actor, namespace, pool) do nothing;
    return 'enrolled';
end;
$$;

create function public.d1_revoke_issuance_service_scope(p_actor text, p_namespace uuid, p_pool text)
returns text language plpgsql security invoker set search_path = '' as $$
begin
    if p_actor is null or not public.release_request_valid_key(p_actor)
       or p_namespace is null or p_pool is null or not public.release_request_valid_key(p_pool) then
        raise exception 'invalid_issuance_service_scope' using errcode = '22023';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        pg_catalog.jsonb_build_array('d1.issuance.scope', p_actor, p_namespace, p_pool)::text, 0));
    -- No current pool or actor check: an operator can remove stale exact rows.
    -- DELETE waits for transactions already holding a membership FOR SHARE.
    delete from public.d1_issuance_service_scopes
        where actor = p_actor and namespace = p_namespace and pool = p_pool;
    return 'revoked';
end;
$$;

create function public.d1_require_issuance_service_scope(p_actor text, p_namespace uuid, p_pool text)
returns void language plpgsql security definer set search_path = '' as $$
begin
    if p_actor is null or not public.release_request_valid_key(p_actor)
       or p_namespace is null or p_pool is null or not public.release_request_valid_key(p_pool)
       or p_actor = p_pool then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;
    perform 1 from public.d1_issuance_service_scopes
        where actor = p_actor and namespace = p_namespace and pool = p_pool for share;
    if not found then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;
    -- Recheck the binding while locking the current pool row. No refund/admin
    -- bypass, and no admin identity is returned to or used by the caller.
    perform 1 from public.d1_pools where namespace = p_namespace and pool = p_pool for update;
    if not found
       or exists (select 1 from public.admin_wallets where public_key = p_actor)
       or exists (select 1 from public.d1_pools where pool = p_actor) then
        raise exception 'unauthorized_issuance_service_scope' using errcode = '42501';
    end if;
end;
$$;

revoke all on function public.d1_enroll_issuance_service_scope(text, uuid, text),
    public.d1_revoke_issuance_service_scope(text, uuid, text),
    public.d1_require_issuance_service_scope(text, uuid, text)
    from public, anon, authenticated, service_role;
comment on table public.d1_issuance_service_scopes is
    'Empty-by-default automatic CB authority only. Separate from refund scopes and admin membership.';
comment on function public.d1_require_issuance_service_scope(text, uuid, text) is
    'Private assertion of an authenticated actor and exact scope. Call before pool or ledger work in the same transaction.';

commit;
