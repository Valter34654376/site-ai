create function public.so_save_manual_payment(
  p_receivable_id uuid, p_payment_id uuid, p_new_payment_id uuid, p_amount numeric,
  p_method text, p_reference text, p_notes text, p_paid_at timestamptz
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  receivable public.so_receivables%rowtype;
  payment_id uuid;
  paid numeric;
  new_status text;
  actor uuid;
begin
  if private.can_write() is not true then
    raise exception using errcode = '42501', message = 'Sessão sem permissão para registrar pagamentos.';
  end if;
  actor := private.session_user_id();
  if p_amount is null or p_amount::text in ('NaN', 'Infinity', '-Infinity') or
     p_amount <= 0 or p_amount <> round(p_amount, 2) or p_paid_at is null or not isfinite(p_paid_at) then
    raise exception 'Informe um valor válido e a data do pagamento.';
  end if;
  if nullif(btrim(p_method), '') is null or (p_method = 'Boleto bancário' and nullif(btrim(p_reference), '') is null) then
    raise exception 'Informe a forma recebida e a referência quando for boleto.';
  end if;

  if p_payment_id is not null then
    perform 1 from public.so_payments
    where id = p_payment_id and receivable_id = p_receivable_id and not reversed for update;
    if not found then raise exception 'Pagamento não encontrado ou já estornado.'; end if;
  elsif p_new_payment_id is null then
    raise exception 'Identificador do novo pagamento obrigatório.';
  end if;

  select * into receivable from public.so_receivables where id = p_receivable_id for update;
  if not found then raise exception 'Cobrança não encontrada.'; end if;
  if receivable.status = 'cancelled' or exists (
    select 1 from public.so_contracts where id = receivable.contract_id and status = 'cancelled'
  ) then
    raise exception 'Esta cobrança está cancelada.';
  end if;

  if p_payment_id is null and exists (
    select 1 from public.so_payments where id = p_new_payment_id and receivable_id = p_receivable_id
      and confirmed_by = actor and amount = p_amount and method = p_method and paid_at = p_paid_at
      and reference is not distinct from p_reference and notes is not distinct from p_notes and not reversed
  ) then
    return jsonb_build_object('id', p_new_payment_id, 'status', receivable.status);
  end if;

  select coalesce(sum(round(amount, 2)), 0) into paid
  from public.so_payments where receivable_id = p_receivable_id and not reversed and id is distinct from p_payment_id;
  if paid + p_amount > round(receivable.amount, 2) then
    raise exception 'O saldo mudou. Reabra a cobrança e confira o valor disponível.';
  end if;

  if p_payment_id is null then
    insert into public.so_payments (id, receivable_id, amount, method, reference, notes, paid_at, confirmed_by)
    values (p_new_payment_id, p_receivable_id, p_amount, p_method, p_reference, p_notes, p_paid_at, actor) returning id into payment_id;
  else
    update public.so_payments set amount = p_amount, method = p_method, reference = p_reference,
      notes = p_notes, paid_at = p_paid_at where id = p_payment_id returning id into payment_id;
    if not found then raise exception 'Não foi possível editar o pagamento.'; end if;
  end if;

  new_status := case when paid + p_amount >= round(receivable.amount, 2) then 'paid' else 'partial' end;
  update public.so_receivables set status = new_status where id = p_receivable_id;
  if not found then raise exception 'Não foi possível atualizar a cobrança.'; end if;
  return jsonb_build_object('id', payment_id, 'status', new_status);
end;
$$;

create function public.so_reopen_manual_receivable(
  p_receivable_id uuid, p_payment_ids uuid[], p_amount numeric, p_reason text
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  receivable public.so_receivables%rowtype;
  current_ids uuid[];
  requested_ids uuid[];
  paid numeric;
  reason text := nullif(btrim(p_reason, E' \t\n\r'), '');
begin
  if private.can_write() is not true then
    raise exception using errcode = '42501', message = 'Sessão sem permissão para estornar pagamentos.';
  end if;
  if reason is null or char_length(reason) > 300 then
    raise exception 'Informe o motivo do estorno em até 300 caracteres.';
  end if;

  -- Individual estornos also acquire payment locks before the receivable lock.
  perform id from public.so_payments where receivable_id = p_receivable_id
    and not reversed and id = any(p_payment_ids) order by id for update;
  select * into receivable from public.so_receivables where id = p_receivable_id for update;
  if not found then raise exception 'Cobrança não encontrada.'; end if;
  if receivable.status = 'cancelled' or exists (
    select 1 from public.so_contracts where id = receivable.contract_id and status = 'cancelled'
  ) then
    raise exception 'Esta cobrança está cancelada.';
  end if;

  select array_agg(id order by id), coalesce(sum(round(amount, 2)), 0) into current_ids, paid
  from public.so_payments where receivable_id = p_receivable_id and not reversed;
  if current_ids is null then return jsonb_build_object('status', 'pending', 'reversed', 0); end if;
  select array_agg(id order by id) into requested_ids from unnest(p_payment_ids) as selected(id);
  if current_ids is distinct from requested_ids or paid is distinct from p_amount then
    raise exception 'Os recebimentos mudaram. Abra a cobrança novamente para conferir.';
  end if;
  if exists (select 1 from public.so_online_transactions where payment_id = any(current_ids)) then
    raise exception 'Esta cobrança tem pagamento conciliado. Faça o estorno pela operadora.';
  end if;

  update public.so_payments set reversed = true, reversed_at = now(), reversed_by = private.session_user_id(),
    notes = concat_ws(E'\n', nullif(notes, ''), 'ESTORNO: ' || reason)
  where id = any(current_ids);
  update public.so_receivables set status = 'pending' where id = p_receivable_id;
  if not found then raise exception 'Não foi possível atualizar a cobrança.'; end if;
  return jsonb_build_object('status', 'pending', 'reversed', cardinality(current_ids));
end;
$$;

revoke all on function public.so_save_manual_payment(uuid, uuid, uuid, numeric, text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.so_reopen_manual_receivable(uuid, uuid[], numeric, text) from public, anon, authenticated;
grant execute on function public.so_save_manual_payment(uuid, uuid, uuid, numeric, text, text, text, timestamptz) to anon;
grant execute on function public.so_reopen_manual_receivable(uuid, uuid[], numeric, text) to anon;
notify pgrst, 'reload schema';
