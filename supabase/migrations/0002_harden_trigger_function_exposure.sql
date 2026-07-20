-- PostgREST exposes every function in the `public` schema as an RPC endpoint.
-- All three of these are trigger functions and should never be called directly,
-- so revoke EXECUTE from the API-facing roles.

revoke execute on function public.enforce_account_cap() from anon, authenticated, public;
revoke execute on function public.handle_new_user() from anon, authenticated, public;
revoke execute on function public.touch_updated_at() from anon, authenticated, public;

-- Pin search_path so the function cannot be redirected via a mutable path.
alter function public.touch_updated_at() set search_path = public;
