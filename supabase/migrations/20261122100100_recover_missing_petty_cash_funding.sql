BEGIN;
-- Repair the confirmed missing transfer only. Do not debit main ledger again.
DO $$
DECLARE m public.main_ledger;
BEGIN
 SELECT * INTO m FROM public.main_ledger WHERE id='23a4a64b-c974-44c7-ac86-2f04014508c5' FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 IF m.petty_cash_entry_id IS NOT NULL THEN RETURN; END IF;
 IF m.amount<>10000 OR m.date<>'2026-11-22' OR m.transaction_type<>'expense' OR lower(trim(m.payee_payer_name))<>'petty cash' OR m.transaction_status<>'approved' THEN
  RAISE EXCEPTION 'Confirmed funding changed; review before recovery';
 END IF;
 IF EXISTS(SELECT 1 FROM public.petty_cash_ledger WHERE date=m.date AND amount=m.amount AND transaction_type='income') THEN
  RAISE EXCEPTION 'Possible existing petty cash income; review before recovery';
 END IF;
 UPDATE public.main_ledger SET amount=amount WHERE id=m.id;
 IF NOT EXISTS(SELECT 1 FROM public.main_ledger x JOIN public.petty_cash_ledger p ON p.id=x.petty_cash_entry_id WHERE x.id=m.id AND p.amount=m.amount AND p.transaction_type='income' AND p.transaction_status='approved') THEN
  RAISE EXCEPTION 'Funding recovery failed';
 END IF;
END $$;
COMMIT;
