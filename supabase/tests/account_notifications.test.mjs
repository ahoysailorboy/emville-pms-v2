import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');const db=new PGlite();
// Reuse the synthetic ledger schema used by the funding tests, never live data.
const fundingTest=await readFile(new URL('./petty_cash_funding.test.mjs',import.meta.url),'utf8');
const schema=fundingTest.split('const schema=`')[1].split('`;\nawait db.exec(schema);')[0];
await db.exec(schema);
await db.exec(`create role anon;create role authenticated;create role service_role;create schema vault;create schema net;
create table vault.decrypted_secrets(name text,decrypted_secret text);insert into vault.decrypted_secrets values('emville_task_notification_secret','synthetic');
create table net.requests(id bigint generated always as identity);
create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int)returns bigint language plpgsql as $$declare v bigint;begin insert into net.requests default values returning id into v;return v;end$$;
create table users(uid uuid primary key,role text,is_authorized boolean);
insert into users values('00000000-0000-0000-0000-000000000001','owner',true),('00000000-0000-0000-0000-000000000002','admin',true),('00000000-0000-0000-0000-000000000003','user',true),('00000000-0000-0000-0000-000000000004','admin',false);
create table task_notification_queue(id uuid primary key default gen_random_uuid(),recipient uuid references users(uid),title text,message text,route text,delivered_at timestamptz,next_attempt_at timestamptz default now(),created_at timestamptz default now(),attempts int default 0);
alter table task_notification_queue enable row level security;`);
await db.exec(await readFile(new URL('../migrations/20261122100000_link_petty_cash_funding.sql',import.meta.url),'utf8'));
await db.exec(`create trigger trg_petty_cash_topup_to_main after insert on petty_cash_ledger for each row execute function mirror_petty_cash_topup_to_main();create trigger trg_petty_cash_topup_update_to_main after update on petty_cash_ledger for each row execute function mirror_petty_cash_topup_update_to_main()`);
await db.exec(await readFile(new URL('../migrations/20261128100000_account_approval_notifications.sql',import.meta.url),'utf8'));
const q=async(s,p=[])=>(await db.query(s,p)).rows;
const count=async()=>Number((await q('select count(*) from task_notification_queue'))[0].count);
const worker='00000000-0000-0000-0000-000000000003';
const id=(await q("insert into main_ledger(amount,transaction_type,payee_payer_name,creator_uuid) values(100,'expense','Supplier',$1) returning id",[worker]))[0].id;
assert.equal(await count(),2);assert.deepEqual((await q('select distinct route from task_notification_queue')).map(x=>x.route),['main_accounts_pending_approvals']);
assert.equal((await q('select enqueue_account_approval($1,$2) n',['main_ledger',id]))[0].n,0);assert.equal(await count(),2);
await q("insert into petty_cash_ledger(amount,transaction_type,remarks,creator_uuid) values(200,'expense','House supplies',$1)",[worker]);assert.equal(await count(),4);
await q("insert into main_ledger(amount,transaction_type,payee_payer_name,creator_uuid) values(10000,'expense','Petty cash',$1)",[worker]);assert.equal(await count(),6);assert.equal((await q("select count(*) from task_notification_queue where ledger_table='petty_cash_ledger'"))[0].count,2);
await q("insert into petty_cash_ledger(amount,transaction_type,remarks,creator_uuid) values(500,'income','Petty cash top-up',$1)",[worker]);assert.equal(await count(),8);
// Submitter is excluded but the other approver receives the alert.
await q("insert into main_ledger(amount,transaction_type,payee_payer_name,creator_uuid) values(100,'expense','Supplier','00000000-0000-0000-0000-000000000002')");assert.equal(await count(),9);
// Approved corrections are never announced as pending approvals.
await q("insert into main_ledger(amount,transaction_type,payee_payer_name,transaction_status,approved_by) values(100,'expense','Supplier','approved','Owner')");assert.equal(await count(),9);
assert.equal((await q("select count(*) from task_notification_queue where recipient in('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004')"))[0].count,0);
await assert.rejects(()=>db.exec(`set role authenticated;select enqueue_account_approval('main_ledger','${id}');`),/permission denied/);await db.exec('reset role');
// Delivery wake failures cannot roll back a financial entry; cron can retry.
await db.exec("create or replace function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int)returns bigint language plpgsql as $$begin raise exception 'offline';end$$");
await q("insert into main_ledger(amount,transaction_type,payee_payer_name,creator_uuid) values(300,'expense','Supplier',$1)",[worker]);assert.equal(await count(),11);
await db.close();console.log('Passed expense/income recipients, roles, submitter exclusion, funding deduplication, replay safety and failed-wakeup durability.');
