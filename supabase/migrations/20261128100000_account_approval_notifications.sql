BEGIN;
ALTER TABLE public.task_notification_queue
 ADD COLUMN ledger_table text CHECK(ledger_table IN('main_ledger','petty_cash_ledger')),
 ADD COLUMN ledger_entry_id uuid,
 ADD COLUMN last_error text,
 ADD COLUMN provider_notification_id text;
CREATE UNIQUE INDEX account_notification_once_idx ON public.task_notification_queue(ledger_table,ledger_entry_id,recipient) WHERE ledger_entry_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.wake_task_notification_delivery()
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,net,vault AS $$
DECLARE request_id bigint;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.task_notification_queue WHERE delivered_at IS NULL AND next_attempt_at<=now() AND created_at>=now()-interval '7 days') THEN RETURN NULL; END IF;
 SELECT net.http_post(
  url:='https://qcqalhmwawesewphvdrq.supabase.co/functions/v1/task_notifications',
  headers:=jsonb_build_object('Content-Type','application/json','x-task-secret',
   (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='emville_task_notification_secret' LIMIT 1)),
  body:='{}'::jsonb,timeout_milliseconds:=10000
 ) INTO request_id;
 RETURN request_id;
END $$;
REVOKE ALL ON FUNCTION public.wake_task_notification_delivery() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wake_task_notification_delivery() TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_account_approval(p_table text,p_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE entry jsonb; inserted integer; funding_id uuid;
BEGIN
 IF p_table='main_ledger' THEN SELECT to_jsonb(l) INTO entry FROM public.main_ledger l WHERE id=p_id;
 ELSIF p_table='petty_cash_ledger' THEN SELECT to_jsonb(l) INTO entry FROM public.petty_cash_ledger l WHERE id=p_id;
 ELSE RAISE EXCEPTION 'Unsupported approval ledger'; END IF;
 IF entry IS NULL OR entry->>'transaction_status'<>'pending' OR entry->>'approved_by' IS NOT NULL THEN RETURN 0; END IF;
 -- A funding transfer has one approval event, on its main-ledger expense.
 IF p_table='petty_cash_ledger' AND entry->>'transaction_type'='income' THEN
  IF EXISTS(SELECT 1 FROM public.main_ledger WHERE petty_cash_entry_id=p_id) THEN RETURN 0; END IF;
  funding_id:=substring(entry->>'remarks' from '^Main ledger funding: ([0-9a-f-]{36})')::uuid;
  IF funding_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.main_ledger WHERE id=funding_id AND transaction_type='expense' AND amount=(entry->>'amount')::numeric AND date=(entry->>'date')::date) THEN RETURN 0; END IF;
 END IF;
 INSERT INTO public.task_notification_queue(recipient,title,message,route,ledger_table,ledger_entry_id)
 SELECT u.uid,
  CASE WHEN p_table='main_ledger' THEN 'Main ledger: ' ELSE 'Petty cash: ' END||CASE WHEN entry->>'transaction_type'='expense' THEN 'new expense' ELSE 'new income' END,
  'INR '||to_char((entry->>'amount')::numeric,'FM999999999990.00')||' is awaiting approval.',
  CASE WHEN p_table='main_ledger' THEN 'main_accounts_pending_approvals' ELSE 'petty_cash_pending_approvals' END,
  p_table,p_id
 FROM public.users u WHERE u.is_authorized AND u.role::text IN('owner','admin') AND u.uid IS DISTINCT FROM (entry->>'creator_uuid')::uuid
 ON CONFLICT(ledger_table,ledger_entry_id,recipient) WHERE ledger_entry_id IS NOT NULL DO NOTHING;
 GET DIAGNOSTICS inserted=ROW_COUNT;
 IF inserted>0 THEN
  BEGIN PERFORM public.wake_task_notification_delivery(); EXCEPTION WHEN OTHERS THEN NULL; END;
 END IF;
 RETURN inserted;
END $$;
REVOKE ALL ON FUNCTION public.enqueue_account_approval(text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_account_approval(text,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.queue_new_account_approval()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 PERFORM public.enqueue_account_approval(TG_TABLE_NAME,NEW.id);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.queue_new_account_approval() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER trg_queue_account_approval AFTER INSERT ON public.main_ledger FOR EACH ROW EXECUTE FUNCTION public.queue_new_account_approval();
CREATE TRIGGER trg_queue_account_approval AFTER INSERT ON public.petty_cash_ledger FOR EACH ROW EXECUTE FUNCTION public.queue_new_account_approval();
-- The old hooks used an external segment and had no durable retry record.
DROP TRIGGER IF EXISTS "Main_Ledger_Hook" ON public.main_ledger;
DROP TRIGGER IF EXISTS "Petty_Cash_Ledger_Hook" ON public.petty_cash_ledger;
COMMIT;
