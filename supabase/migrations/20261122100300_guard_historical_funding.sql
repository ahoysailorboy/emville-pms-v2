BEGIN;
CREATE OR REPLACE FUNCTION public.sync_main_funding_to_petty_cash() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE linked uuid := NEW.petty_cash_entry_id; p public.petty_cash_ledger; note text;
BEGIN
 IF NEW.transaction_type<>'expense' OR lower(regexp_replace(trim(coalesce(NEW.payee_payer_name,'')),'\s+',' ','g')) NOT IN ('petty cash','petty cash account') THEN
  IF linked IS NOT NULL THEN
   UPDATE public.main_ledger SET petty_cash_entry_id=NULL WHERE id=NEW.id;
   DELETE FROM public.petty_cash_ledger WHERE id=linked;
  END IF;
  RETURN NEW;
 END IF;
 note := 'Main ledger funding: '||NEW.id::text||CASE WHEN coalesce(NEW.remarks,'')<>'' THEN E'\n'||NEW.remarks ELSE '' END;
 IF linked IS NULL THEN
  -- A pre-migration row may already have an unlinked historical income.
  -- Require review rather than creating another income on an approval/edit.
  IF TG_OP='UPDATE' AND EXISTS(SELECT 1 FROM public.petty_cash_ledger candidate
   WHERE candidate.transaction_type='income' AND candidate.date=NEW.date AND candidate.amount=NEW.amount) THEN
   RAISE EXCEPTION 'Unlinked funding has a possible existing petty cash income. Review and link it before editing';
  END IF;
  INSERT INTO public.petty_cash_ledger(date,amount,transaction_type,remarks,attachment_path,transaction_status,entered_by,approved_by,creator_uuid,created_time)
  VALUES(NEW.date,NEW.amount,'income',note,NEW.attachment_path,NEW.transaction_status::text::public.petty_cash_txn_status,coalesce(NEW.created_by,'Main ledger'),
  CASE WHEN NEW.transaction_status='approved' THEN coalesce(nullif(NEW.approved_by,''),NEW.created_by,'Approved in main ledger') ELSE NULL END,NEW.creator_uuid,NEW.created_time) RETURNING id INTO linked;
  UPDATE public.main_ledger SET petty_cash_entry_id=linked WHERE id=NEW.id;
 ELSE
  SELECT * INTO STRICT p FROM public.petty_cash_ledger WHERE id=linked FOR UPDATE;
  IF (p.date,p.amount,p.transaction_status::text,p.approved_by,p.attachment_path,p.remarks) IS DISTINCT FROM
     (NEW.date,NEW.amount,NEW.transaction_status::text,CASE WHEN NEW.transaction_status='approved' THEN coalesce(nullif(NEW.approved_by,''),NEW.created_by,'Approved in main ledger') ELSE NULL END,NEW.attachment_path,note) THEN
   UPDATE public.petty_cash_ledger SET date=NEW.date,amount=NEW.amount,transaction_type='income',remarks=note,attachment_path=NEW.attachment_path,
   transaction_status=NEW.transaction_status::text::public.petty_cash_txn_status,
   approved_by=CASE WHEN NEW.transaction_status='approved' THEN coalesce(nullif(NEW.approved_by,''),NEW.created_by,'Approved in main ledger') ELSE NULL END WHERE id=linked;
  END IF;
 END IF;
 RETURN NEW;
END $$;
COMMIT;
