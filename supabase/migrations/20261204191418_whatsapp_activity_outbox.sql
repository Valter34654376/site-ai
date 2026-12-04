-- Capture new activity after a dispatcher credential is provisioned. No historical backfill.
set local lock_timeout = '5s';

create schema solar_wa_activity;
revoke all on schema solar_wa_activity from public, anon, authenticated;
grant usage on schema solar_wa_activity to anon;

create table solar_wa_activity.config (
  singleton boolean primary key default true check (singleton),
  key_hash bytea not null check (octet_length(key_hash) = 32)
);

create table solar_wa_activity.outbox (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('contract_created', 'payment_confirmed', 'booking_approved')),
  source_id uuid not null,
  payload jsonb,
  created_at timestamptz not null default now(),
  queued_at timestamptz,
  unique (kind, source_id)
);
create index solar_wa_outbox_pending on solar_wa_activity.outbox (created_at, id) where queued_at is null;

alter table solar_wa_activity.config enable row level security;
alter table solar_wa_activity.outbox enable row level security;
revoke all on solar_wa_activity.config, solar_wa_activity.outbox from public, anon, authenticated, service_role;

create function solar_wa_activity.capture()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  notice_kind text;
  details jsonb;
begin
  if not exists (select 1 from solar_wa_activity.config where singleton) then
    return new;
  end if;

  case tg_table_name
    when 'so_contracts' then
      if new.status is distinct from 'active' or (tg_op = 'UPDATE' and old.status is distinct from 'draft') then
        return new;
      end if;
      notice_kind := 'contract_created';
      details := pg_catalog.jsonb_build_object(
        'client', (select pg_catalog.left(c.name, 84) from public.so_clients c where c.id = new.client_id),
        'event', pg_catalog.left(new.event_name, 84),
        'event_date', new.event_date,
        'amount', coalesce(new.rental_value, 0) + coalesce(new.cleaning_fee, 0) + coalesce(new.additional_value, 0),
        'method', pg_catalog.left(new.payment_terms, 64)
      );
    when 'so_payments' then
      if new.reversed or new.amount is null or new.amount <= 0 then
        return new;
      end if;
      notice_kind := 'payment_confirmed';
      select pg_catalog.jsonb_build_object(
        'client', pg_catalog.left(client.name, 84),
        'event', pg_catalog.left(contract.event_name, 84),
        'event_date', contract.event_date,
        'amount', new.amount,
        'method', pg_catalog.left(new.method, 64),
        'paid_at', new.paid_at
      ) into details
      from public.so_receivables receivable
      left join public.so_contracts contract on contract.id = receivable.contract_id
      left join public.so_clients client on client.id = contract.client_id
      where receivable.id = new.receivable_id;
      details := coalesce(details, pg_catalog.jsonb_build_object('amount', new.amount, 'method', pg_catalog.left(new.method, 64), 'paid_at', new.paid_at));
    when 'so_booking_requests' then
      if new.status is distinct from 'approved' or old.status is not distinct from 'approved' then
        return new;
      end if;
      notice_kind := 'booking_approved';
      details := pg_catalog.jsonb_build_object(
        'client', pg_catalog.left(new.name, 84),
        'event', pg_catalog.left(new.event_type, 84),
        'event_date', new.event_date
      );
    else
      return new;
  end case;

  insert into solar_wa_activity.outbox (kind, source_id, payload)
  values (notice_kind, new.id, details)
  on conflict (kind, source_id) do nothing;
  return new;
end;
$fn$;
revoke all on function solar_wa_activity.capture() from public, anon, authenticated, service_role;

create trigger so_whatsapp_contract_activity
after insert or update of status on public.so_contracts
for each row execute function solar_wa_activity.capture();

create trigger so_whatsapp_payment_activity
after insert on public.so_payments
for each row execute function solar_wa_activity.capture();

create trigger so_whatsapp_booking_activity
after update of status on public.so_booking_requests
for each row execute function solar_wa_activity.capture();

-- The private dispatcher grants only bounded access with a dedicated high-entropy key.
-- Its public wrapper is security invoker and cannot bypass RLS on other data.
create function solar_wa_activity.dispatch(p_key text, p_ack uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  batch jsonb;
begin
  if p_key is null or pg_catalog.length(p_key) != 64 or p_key !~ '^[a-f0-9]{64}$'
    or not exists (
      select 1 from solar_wa_activity.config
      where singleton and key_hash = pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8'))
    )
  then
    raise exception 'Dispatcher access denied' using errcode = '42501';
  end if;

  if coalesce(pg_catalog.cardinality(p_ack), 0) > 10 then
    raise exception 'Batch exceeds dispatcher limit' using errcode = '22023';
  end if;
  if coalesce(pg_catalog.cardinality(p_ack), 0) > 0 then
    update solar_wa_activity.outbox
    set queued_at = pg_catalog.now(), payload = null
    where queued_at is null and id = any (p_ack);
    return '[]'::jsonb;
  end if;

  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', item.id, 'kind', item.kind, 'payload', item.payload)
    order by item.created_at, item.id) into batch
  from (
    select id, kind, payload, created_at
    from solar_wa_activity.outbox
    where queued_at is null
    order by created_at, id
    limit 10
  ) item;
  return coalesce(batch, '[]'::jsonb);
end;
$fn$;
revoke all on function solar_wa_activity.dispatch(text, uuid[]) from public, anon, authenticated, service_role;
grant execute on function solar_wa_activity.dispatch(text, uuid[]) to anon;

create function public.so_whatsapp_dispatch_activities(p_key text, p_ack uuid[] default '{}'::uuid[])
returns jsonb
language sql
security invoker
set search_path = ''
as $fn$
  select solar_wa_activity.dispatch(p_key, p_ack);
$fn$;
revoke all on function public.so_whatsapp_dispatch_activities(text, uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.so_whatsapp_dispatch_activities(text, uuid[]) to anon;
notify pgrst, 'reload schema';
