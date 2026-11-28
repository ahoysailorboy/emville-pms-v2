BEGIN;
CREATE INDEX IF NOT EXISTS task_notification_queue_due_idx ON public.task_notification_queue(next_attempt_at,created_at) WHERE delivered_at IS NULL;
DO $$ BEGIN
 PERFORM cron.schedule('emville-task-notification-delivery','*/5 * * * *',$job$
  SELECT CASE WHEN EXISTS(
   SELECT 1 FROM public.task_notification_queue WHERE delivered_at IS NULL
   AND next_attempt_at<=now() AND created_at>=now()-interval '7 days'
  ) THEN net.http_post(
   url:='https://qcqalhmwawesewphvdrq.supabase.co/functions/v1/task_notifications',
   headers:=jsonb_build_object('Content-Type','application/json','x-task-secret',
    (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='emville_task_notification_secret' LIMIT 1)),
   body:='{}'::jsonb,timeout_milliseconds:=10000
  ) ELSE NULL END;
 $job$);
 -- Keep two weeks of logs; bounded hourly batches avoid a large one-off purge.
 PERFORM cron.schedule('emville-prune-cron-history','17 * * * *',$job$
  DELETE FROM cron.job_run_details WHERE runid IN (
   SELECT runid FROM cron.job_run_details WHERE end_time<now()-interval '14 days' ORDER BY runid LIMIT 10000
  );
 $job$);
END $$;
COMMIT;
