create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;

select cron.unschedule(jobid)
from cron.job
where jobname = 'one-shelf-price-checker';

select cron.schedule(
  'one-shelf-price-checker',
  '*/5 * * * *',
  $job$
    select net.http_post(
      url := 'https://ksggsjabydxvcgsxooyw.supabase.co/functions/v1/price-checker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-worker-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'oneshelf_worker_secret'
          order by created_at desc
          limit 1
        )
      ),
      body := '{}'::jsonb
    );
  $job$
);
