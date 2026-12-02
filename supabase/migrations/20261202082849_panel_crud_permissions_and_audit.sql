-- Painel: a sessão de aplicação chega por x-solar-session sob o papel anon.
alter policy so_legacy_events_insert on public.so_legacy_events
  with check ((select private.can_write()));
alter policy so_legacy_notes_insert on public.so_legacy_notes
  with check ((select private.can_write()));

create policy so_legacy_events_update on public.so_legacy_events
  for update to anon
  using ((select private.can_write())) with check ((select private.can_write()));
create policy so_legacy_notes_update on public.so_legacy_notes
  for update to anon
  using ((select private.can_write())) with check ((select private.can_write()));
create policy so_legacy_notes_delete on public.so_legacy_notes
  for delete to anon using ((select private.is_admin()));

grant delete on public.so_booking_requests to anon;
create policy so_booking_requests_local_delete on public.so_booking_requests
  for delete to anon using ((select private.is_admin()));

revoke update, delete, truncate on public.so_audit from public, anon, authenticated, service_role;
alter policy so_audit_local_insert on public.so_audit
  with check ((select private.can_write()) and actor_id = (select private.session_user_id()));

-- A gravação do histórico é confirmada na mesma transação da alteração.
create function private.so_audit_panel_change()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  actor uuid := private.session_user_id();
  entity_name text := tg_argv[0];
  action_name text;
  snapshot jsonb;
  previous jsonb;
  fields jsonb;
begin
  -- Solicitações do site e integrações executadas sem sessão têm fluxos próprios.
  if actor is null then return null; end if;

  snapshot := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  previous := case when tg_op = 'UPDATE' then to_jsonb(old) else '{}'::jsonb end;
  action_name := case tg_op when 'INSERT' then 'create' when 'DELETE' then 'delete' else 'update' end;

  if tg_op = 'UPDATE' then
    select jsonb_agg(key order by key) into fields
    from jsonb_each(snapshot) as item(key, value)
    where key <> 'updated_at' and value is distinct from (previous -> key);
    if fields is null then return null; end if;
  end if;

  if entity_name = 'payment' and tg_op = 'INSERT' then
    action_name := 'confirm_payment';
  elsif entity_name = 'payment' and previous ->> 'reversed' = 'false' and snapshot ->> 'reversed' = 'true' then
    action_name := 'reverse_payment';
  elsif entity_name = 'booking_request' and tg_op = 'UPDATE' and previous ->> 'status' is distinct from snapshot ->> 'status' then
    action_name := case snapshot ->> 'status' when 'approved' then 'approve' when 'rejected' then 'reject' when 'converted' then 'convert' else 'update' end;
  elsif entity_name = 'nfse' and tg_op = 'UPDATE' and previous ->> 'status' <> 'issued' and snapshot ->> 'status' = 'issued' then
    action_name := 'issue';
  end if;

  insert into public.so_audit (action, entity, entity_id, actor_id, details)
  values (action_name, entity_name, snapshot ->> 'id', actor, jsonb_strip_nulls(jsonb_build_object(
    'changed_fields', fields,
    'label', coalesce(snapshot -> 'name', snapshot -> 'event_name', snapshot -> 'description'),
    'status', snapshot -> 'status',
    'date', coalesce(snapshot -> 'event_date', snapshot -> 'due_date', snapshot -> 'expense_date', snapshot -> 'competence_date'),
    'amount', snapshot -> 'amount',
    'contract_id', snapshot -> 'contract_id',
    'receivable_id', snapshot -> 'receivable_id',
    'reason', case when action_name = 'reverse_payment' then
      substring(snapshot ->> 'notes' from '(?:^|\n)ESTORNO: ([^\n]*)$')
    end
  )));
  return null;
end;
$$;

revoke execute on function private.so_audit_panel_change() from public, anon, authenticated, service_role;

create trigger so_audit_panel_change after insert or update or delete on public.so_clients
  for each row execute function private.so_audit_panel_change('client');
create trigger so_audit_panel_change after insert or update or delete on public.so_contracts
  for each row execute function private.so_audit_panel_change('contract');
create trigger so_audit_panel_change after insert or update or delete on public.so_receivables
  for each row execute function private.so_audit_panel_change('receivable');
create trigger so_audit_panel_change after insert or update or delete on public.so_payments
  for each row execute function private.so_audit_panel_change('payment');
create trigger so_audit_panel_change after insert or update or delete on public.so_expenses
  for each row execute function private.so_audit_panel_change('expense');
create trigger so_audit_panel_change after insert or update or delete on public.so_nfse
  for each row execute function private.so_audit_panel_change('nfse');
create trigger so_audit_panel_change after insert or update or delete on public.so_booking_requests
  for each row execute function private.so_audit_panel_change('booking_request');
create trigger so_audit_panel_change after insert or update or delete on public.so_legacy_events
  for each row execute function private.so_audit_panel_change('legacy_event');
create trigger so_audit_panel_change after insert or update or delete on public.so_legacy_notes
  for each row execute function private.so_audit_panel_change('legacy_note');

create function public.so_delete_client(p_client_id uuid, p_cascade_contracts boolean default false)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  linked_contracts bigint;
begin
  if not private.is_admin() then
    raise exception using errcode = '42501', message = 'A exclusão de clientes exige perfil de administrador.';
  end if;

  perform 1 from public.so_clients where id = p_client_id for update;
  if not found then raise exception 'Cliente não encontrado.'; end if;

  select count(*) into linked_contracts from public.so_contracts where client_id = p_client_id;
  if linked_contracts > 0 and p_cascade_contracts is not true then
    raise exception 'Este cliente possui % contrato(s) vinculado(s).', linked_contracts;
  end if;

  delete from public.so_contracts where client_id = p_client_id;
  delete from public.so_clients where id = p_client_id;
end;
$$;

revoke execute on function public.so_delete_client(uuid, boolean) from public, authenticated, service_role;
grant execute on function public.so_delete_client(uuid, boolean) to anon;
