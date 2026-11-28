import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {PGlite}=await import(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const db=new PGlite();
const schema=`
create type main_trx_type as enum('income','expense');create type main_trx_status as enum('pending','approved');
create type petty_cash_txn_type as enum('income','expense');create type petty_cash_txn_status as enum('pending','approved');
create table main_ledger_balance(id boolean primary key,ledger_balance numeric default 0,approved_balance numeric default 0);insert into main_ledger_balance values(true,0,0);
create table petty_cash_balance(id int primary key,ledger_balance numeric default 0,approved_balance numeric default 0);insert into petty_cash_balance values(1,0,0);
create table main_ledger(id uuid primary key default gen_random_uuid(),date date default current_date,amount numeric,transaction_type main_trx_type,payee_payer_name text,remarks text,transaction_status main_trx_status default 'pending',created_by text,approved_by text,attachment_path text,payment_mode text,creator_uuid uuid,created_time timestamptz default now());
create table petty_cash_ledger(id uuid primary key default gen_random_uuid(),date date default current_date,amount numeric,transaction_type petty_cash_txn_type,remarks text,transaction_status petty_cash_txn_status default 'pending',entered_by text,approved_by text,attachment_path text,creator_uuid uuid,created_time timestamptz default now(),check((transaction_status='pending' and approved_by is null)or(transaction_status='approved' and approved_by is not null)));
create function petty_cash_recalc_balances() returns void language sql as $$update petty_cash_balance set ledger_balance=coalesce((select sum(case when transaction_type='income' then amount else -amount end) from petty_cash_ledger),0),approved_balance=coalesce((select sum(case when transaction_type='income' then amount else -amount end) from petty_cash_ledger where transaction_status='approved'),0)$$;
create function mirror_main_topup_update_to_petty_cash() returns trigger language plpgsql as $$begin return new;end$$;
create trigger trg_main_topup_update_to_petty_cash after update on main_ledger for each row execute function mirror_main_topup_update_to_petty_cash();
create function main_ledger_ai() returns trigger language plpgsql as $$begin return new;end$$;
create function main_ledger_au() returns trigger language plpgsql as $$begin return new;end$$;
create trigger trg_main_ledger_ai after insert on main_ledger for each row execute function main_ledger_ai();
create trigger trg_main_ledger_au after update on main_ledger for each row execute function main_ledger_au();
`;
await db.exec(schema);
await db.exec(await readFile(new URL('../migrations/20261115060000_repair_petty_cash_balances.sql',import.meta.url),'utf8'));
for(const e of ['insert','update','delete'])await db.exec(`create trigger petty_${e} after ${e} on petty_cash_ledger for each row execute function petty_cash_after_${e}()`);
await db.exec(await readFile(new URL('../migrations/20261122100000_link_petty_cash_funding.sql',import.meta.url),'utf8'));
await db.exec(await readFile(new URL('../migrations/20261122100300_guard_historical_funding.sql',import.meta.url),'utf8'));
await db.exec(`create trigger trg_petty_cash_topup_to_main after insert on petty_cash_ledger for each row execute function mirror_petty_cash_topup_to_main();create trigger trg_petty_cash_topup_update_to_main after update on petty_cash_ledger for each row execute function mirror_petty_cash_topup_update_to_main();`);
const rows=async(sql,p=[]) => (await db.query(sql,p)).rows;
const totals=async()=>{
 for(const [t,b,id] of [['main_ledger','main_ledger_balance','true'],['petty_cash_ledger','petty_cash_balance','1']]){
 const a=(await rows(`select ledger_balance,approved_balance from ${b} where id=${id}`))[0];const e=(await rows(`select coalesce(sum(case when transaction_type='income' then amount else -amount end),0) ledger,coalesce(sum(case when transaction_status='approved' then case when transaction_type='income' then amount else -amount end else 0 end),0) approved from ${t}`))[0];assert.equal(Number(a.ledger_balance),Number(e.ledger));assert.equal(Number(a.approved_balance),Number(e.approved));}
};
const id=(await rows(`insert into main_ledger(amount,transaction_type,payee_payer_name,remarks,created_by) values(10000,'expense','Petty cash','Petty cash funding','Admin') returning id`))[0].id;
let main=(await rows('select * from main_ledger where id=$1',[id]))[0];assert.ok(main.petty_cash_entry_id);assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,1);await totals();
await db.query("update main_ledger set transaction_status='approved',approved_by='Admin' where id=$1",[id]);await totals();
await db.query('update main_ledger set amount=amount where id=$1',[id]);assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,1);
await db.query('update main_ledger set amount=12000 where id=$1',[id]);await totals();
await db.query("update petty_cash_ledger set amount=11000,transaction_status='pending',approved_by=null where id=$1",[main.petty_cash_entry_id]);await totals();
await db.query("update petty_cash_ledger set transaction_status='approved',approved_by='Owner' where id=$1",[main.petty_cash_entry_id]);await totals();
// Same date and amount must be two distinct transfers.
await db.exec("insert into main_ledger(amount,transaction_type,payee_payer_name,created_by) values(11000,'expense',' PETTY   CASH ACCOUNT ','Admin')");assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,2);await totals();
// Old versions start in petty cash; do not recurse or create duplicate rows.
await db.exec("insert into petty_cash_ledger(amount,transaction_type,remarks,entered_by) values(500,'income','Petty cash top-up','Admin')");assert.equal((await rows('select count(*) from main_ledger'))[0].count,3);assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,3);await totals();
await db.exec("insert into petty_cash_ledger(amount,transaction_type,remarks,entered_by,transaction_status,approved_by) values(600,'income','Petty Cash Top-up','Admin','approved','Owner')");await totals();
// A normal expense cannot create funding.
await db.exec("insert into main_ledger(amount,transaction_type,payee_payer_name) values(100,'expense','Supplier')");assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,4);await totals();
// Changing the receiver removes the linked income, preserving both balances.
await db.query("update main_ledger set payee_payer_name='Supplier' where id=$1",[id]);assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,3);await totals();
// Production delete uses existing recalculation trigger; verify linked-row removal separately.
const del=(await rows("select id,petty_cash_entry_id from main_ledger where amount=500"))[0];await db.query('delete from main_ledger where id=$1',[del.id]);assert.equal((await rows('select count(*) from petty_cash_ledger where id=$1',[del.petty_cash_entry_id]))[0].count,0);
// Recover a pre-existing missing transfer once, without another debit.
await db.exec(`alter table main_ledger disable trigger trg_sync_main_funding_to_petty_cash;
insert into main_ledger(id,date,amount,transaction_type,payee_payer_name,remarks,created_by,transaction_status,approved_by)
values('23a4a64b-c974-44c7-ac86-2f04014508c5','2026-11-22',10000,'expense','Petty cash','Petty cash funding','Admin','approved','Owner');
alter table main_ledger enable trigger trg_sync_main_funding_to_petty_cash;`);
const before=(await rows('select * from main_ledger_balance'))[0];
const recovery=await readFile(new URL('../migrations/20261122100100_recover_missing_petty_cash_funding.sql',import.meta.url),'utf8');
await db.exec(recovery);const recovered=(await rows("select petty_cash_entry_id from main_ledger where id='23a4a64b-c974-44c7-ac86-2f04014508c5'"))[0];assert.ok(recovered.petty_cash_entry_id);
const after=(await rows('select * from main_ledger_balance'))[0];assert.deepEqual(after,before);
const count=(await rows('select count(*) from petty_cash_ledger'))[0].count;await db.exec(recovery);assert.equal((await rows('select count(*) from petty_cash_ledger'))[0].count,count);
await db.close();console.log('Passed main/legacy funding, duplicate isolation, approvals, amount edits, receiver change and deletion checks.');

// Historical matching requires unique pairs, not just equal amounts.
const history=new PGlite();await history.exec(schema);
await history.exec(`insert into main_ledger(id,date,amount,transaction_type,payee_payer_name,remarks,created_time) values('00000000-0000-0000-0000-000000000001','2026-11-01',1000,'expense','Petty Cash Account','Petty cash top-up','2026-11-01T12:00:00Z');
insert into petty_cash_ledger(id,date,amount,transaction_type,remarks,created_time) values('00000000-0000-0000-0000-000000000002','2026-11-01',1000,'income','Petty Cash Top-up','2026-11-01T12:00:00Z');
insert into main_ledger(date,amount,transaction_type,payee_payer_name,remarks,created_time) values('2026-11-02',1000,'expense','Petty Cash Account','Petty cash top-up','2026-11-02T12:00:00Z');
insert into petty_cash_ledger(date,amount,transaction_type,remarks,created_time) select '2026-11-02',1000,'income','Petty cash top-up','2026-11-02T12:00:00Z' from generate_series(1,2);`);
await history.exec(await readFile(new URL('../migrations/20261122100000_link_petty_cash_funding.sql',import.meta.url),'utf8'));
assert.equal((await history.query("select petty_cash_entry_id from main_ledger where date='2026-11-01'")).rows[0].petty_cash_entry_id,'00000000-0000-0000-0000-000000000002');
assert.equal((await history.query("select petty_cash_entry_id from main_ledger where date='2026-11-02'")).rows[0].petty_cash_entry_id,null);
assert.equal((await history.query('select count(*) from petty_cash_ledger')).rows[0].count,3);
await history.exec(await readFile(new URL('../migrations/20261122100300_guard_historical_funding.sql',import.meta.url),'utf8'));
await assert.rejects(()=>history.exec("update main_ledger set transaction_status='approved',approved_by='Admin' where date='2026-11-02'"),/possible existing petty cash income/);
assert.equal((await history.query('select count(*) from petty_cash_ledger')).rows[0].count,3);
await history.close();console.log('Passed unique historical matching and ambiguous-history preservation checks.');
