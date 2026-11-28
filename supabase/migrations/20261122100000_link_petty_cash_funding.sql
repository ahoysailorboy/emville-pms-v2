BEGIN;
LOCK TABLE public.main_ledger, public.petty_cash_ledger IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.main_ledger ADD COLUMN petty_cash_entry_id uuid UNIQUE REFERENCES public.petty_cash_ledger(id) ON DELETE RESTRICT;

-- Link only unambiguous historical pairs. Do not infer links by amount alone.
WITH candidates AS (
 SELECT m.id main_id,p.id petty_id,count(*) OVER(PARTITION BY m.id) mc,count(*) OVER(PARTITION BY p.id) pc
 FROM public.main_ledger m JOIN public.petty_cash_ledger p
 ON m.date=p.date AND m.amount=p.amount AND m.creator_uuid IS NOT DISTINCT FROM p.creator_uuid
 AND m.created_time=p.created_time
 WHERE m.transaction_type='expense' AND p.transaction_type='income'
 AND lower(trim(m.payee_payer_name)) IN ('petty cash','petty cash account')
 AND lower(trim(m.remarks))='petty cash top-up' AND lower(trim(p.remarks))='petty cash top-up'
)
UPDATE public.main_ledger m SET petty_cash_entry_id=c.petty_id FROM candidates c WHERE m.id=c.main_id AND c.mc=1 AND c.pc=1;

-- Existing balances must also stay correct when a linked amount/status changes.
CREATE OR REPLACE FUNCTION public.main_ledger_ai() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE delta numeric := CASE WHEN NEW.transaction_type='income' THEN NEW.amount ELSE -NEW.amount END;
BEGIN
 UPDATE public.main_ledger_balance SET ledger_balance=ledger_balance+delta,
 approved_balance=approved_balance+CASE WHEN NEW.transaction_status='approved' THEN delta ELSE 0 END WHERE id=true;
 RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION public.main_ledger_au() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_delta numeric := CASE WHEN OLD.transaction_type='income' THEN OLD.amount ELSE -OLD.amount END;
 new_delta numeric := CASE WHEN NEW.transaction_type='income' THEN NEW.amount ELSE -NEW.amount END;
BEGIN
 IF (OLD.amount,OLD.transaction_type,OLD.transaction_status) IS DISTINCT FROM (NEW.amount,NEW.transaction_type,NEW.transaction_status) THEN
 UPDATE public.main_ledger_balance SET ledger_balance=ledger_balance+new_delta-old_delta,
 approved_balance=approved_balance+CASE WHEN NEW.transaction_status='approved' THEN new_delta ELSE 0 END-CASE WHEN OLD.transaction_status='approved' THEN old_delta ELSE 0 END WHERE id=true;
 END IF;
 RETURN NULL;
END $$;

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
CREATE TRIGGER trg_sync_main_funding_to_petty_cash AFTER INSERT OR UPDATE OF date,amount,transaction_type,payee_payer_name,transaction_status,approved_by,remarks,attachment_path ON public.main_ledger FOR EACH ROW EXECUTE FUNCTION public.sync_main_funding_to_petty_cash();

-- Keep old app versions working: their top-up starts in petty cash instead.
CREATE OR REPLACE FUNCTION public.mirror_petty_cash_topup_to_main() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NEW.transaction_type='income' AND lower(trim(NEW.remarks))='petty cash top-up' THEN
  INSERT INTO public.main_ledger(date,amount,transaction_type,payee_payer_name,remarks,transaction_status,created_by,approved_by,attachment_path,payment_mode,creator_uuid,created_time,petty_cash_entry_id)
  VALUES(NEW.date,NEW.amount,'expense','Petty Cash Account','Petty cash top-up',NEW.transaction_status::text::public.main_trx_status,NEW.entered_by,NEW.approved_by,NEW.attachment_path,'upi',NEW.creator_uuid,NEW.created_time,NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.mirror_petty_cash_topup_update_to_main() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 UPDATE public.main_ledger SET date=NEW.date,amount=NEW.amount,transaction_status=NEW.transaction_status::text::public.main_trx_status,approved_by=NEW.approved_by,attachment_path=NEW.attachment_path
 WHERE petty_cash_entry_id=NEW.id AND (date,amount,transaction_status::text,approved_by,attachment_path) IS DISTINCT FROM
 (NEW.date,NEW.amount,NEW.transaction_status::text,NEW.approved_by,NEW.attachment_path);
 RETURN NEW;
END $$;
-- Replace the old date/amount match, which could approve unrelated top-ups.
DROP TRIGGER trg_main_topup_update_to_petty_cash ON public.main_ledger;
CREATE OR REPLACE FUNCTION public.delete_main_funding_petty_cash() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF OLD.petty_cash_entry_id IS NOT NULL THEN DELETE FROM public.petty_cash_ledger WHERE id=OLD.petty_cash_entry_id; END IF;
 RETURN OLD;
END $$;
CREATE TRIGGER trg_delete_main_funding_petty_cash AFTER DELETE ON public.main_ledger FOR EACH ROW EXECUTE FUNCTION public.delete_main_funding_petty_cash();
COMMIT;
