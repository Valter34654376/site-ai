set local lock_timeout = '5s';

alter table public.so_contracts add column cancellation_reason text
  check (cancellation_reason is null or char_length(btrim(cancellation_reason)) between 1 and 300);
alter table public.so_booking_requests add column cancellation_reason text
  check (cancellation_reason is null or char_length(btrim(cancellation_reason)) between 1 and 300);

alter table solar_wa_activity.outbox drop constraint outbox_kind_check,
  add constraint outbox_kind_check check (kind in (
    'contract_created', 'payment_confirmed', 'booking_approved',
    'contract_cancelled', 'booking_cancelled', 'booking_rejected', 'payment_reversed'
  ));

create unique index solar_wa_single_notice_per_source on solar_wa_activity.outbox (kind, source_id)
  where kind in ('contract_created', 'payment_confirmed', 'booking_approved', 'payment_reversed');
alter table solar_wa_activity.outbox drop constraint outbox_kind_source_id_key;

create or replace function solar_wa_activity.capture()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  notice_kind text;
  details jsonb;
  reason text;
  reason_prefix text;
begin
  case tg_table_name
    when 'so_contracts' then
      if tg_op = 'UPDATE' and old.status is distinct from 'cancelled' and new.status = 'cancelled' then
        notice_kind := 'contract_cancelled';
        reason := nullif(pg_catalog.btrim(new.cancellation_reason, E' \t\n\r'), '');
        if reason is null then
          raise exception 'Informe o motivo do cancelamento do contrato.' using errcode = '23514';
        end if;
      elsif new.status = 'active' and (tg_op = 'INSERT' or old.status = 'draft') then
        notice_kind := 'contract_created';
      else
        return new;
      end if;
      details := pg_catalog.jsonb_build_object(
        'client', (select pg_catalog.left(c.name, 84) from public.so_clients c where c.id = new.client_id),
        'event', pg_catalog.left(new.event_name, 84),
        'event_date', new.event_date,
        'amount', coalesce(new.rental_value, 0) + coalesce(new.cleaning_fee, 0) + coalesce(new.additional_value, 0),
        'method', pg_catalog.left(new.payment_terms, 64)
      );
    when 'so_payments' then
      if tg_op = 'UPDATE' then
        if old.reversed is true or new.reversed is not true then
          return new;
        end if;
        notice_kind := 'payment_reversed';
        reason_prefix := pg_catalog.concat_ws(E'\n', nullif(old.notes, ''), 'ESTORNO: ');
        if pg_catalog.starts_with(new.notes, reason_prefix) then
          reason := nullif(pg_catalog.btrim(pg_catalog.substr(new.notes, pg_catalog.length(reason_prefix) + 1)), '');
        elsif new.notes = pg_catalog.concat_ws(E'\n', old.notes, 'Estorno confirmado pela operadora.') then
          reason := 'Estorno confirmado pela operadora.';
        end if;
      elsif new.reversed or new.amount is null or new.amount <= 0 then
        return new;
      else
        notice_kind := 'payment_confirmed';
      end if;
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
      if new.status is not distinct from old.status then
        return new;
      end if;
      if new.status = 'approved' then
        notice_kind := 'booking_approved';
      elsif new.status = 'rejected' then
        notice_kind := case when old.status = 'approved' then 'booking_cancelled' else 'booking_rejected' end;
        reason := nullif(pg_catalog.btrim(new.cancellation_reason, E' \t\n\r'), '');
        if reason is null then
          raise exception 'Informe o motivo do cancelamento ou da recusa.' using errcode = '23514';
        end if;
      else
        return new;
      end if;
      details := pg_catalog.jsonb_build_object(
        'client', pg_catalog.left(new.name, 84),
        'event', pg_catalog.left(new.event_type, 84),
        'event_date', new.event_date
      );
    else
      return new;
  end case;

  if not exists (select 1 from solar_wa_activity.config where singleton) then
    return new;
  end if;

  if reason is not null then
    details := details || pg_catalog.jsonb_build_object('reason', pg_catalog.left(reason, 300));
  end if;

  insert into solar_wa_activity.outbox (kind, source_id, payload)
  values (notice_kind, new.id, details)
  on conflict do nothing;
  return new;
end;
$fn$;

create trigger so_whatsapp_payment_reversal_activity
after update of reversed on public.so_payments
for each row
when (old.reversed is distinct from new.reversed and new.reversed is true)
execute function solar_wa_activity.capture();

notify pgrst, 'reload schema';
