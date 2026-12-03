-- The tables that the crm data context reads and writes, with sample rows.
-- Run it once on the database that app.crm names, for example with psql -f.
create table sales (
  id        serial primary key,
  sold_on   date not null,
  region    text not null check (region in ('kr', 'us', 'eu')),
  customer  text not null,
  amount    numeric(12, 2) not null
);

insert into sales (sold_on, region, customer, amount) values
  ('2026-10-28', 'kr', 'Acme',    40000.00),
  ('2026-11-03', 'kr', 'Acme',    70000.00),
  ('2026-11-12', 'kr', 'Hanbit',  32500.50),
  ('2026-11-19', 'kr', 'Acme',    50000.00),
  ('2026-11-21', 'kr', 'Sejong',  18000.00),
  ('2026-11-07', 'us', 'Globex',  91000.00),
  ('2026-11-15', 'eu', 'Initech', 27000.00);

-- The customers. The name is the customer of the sales table. A customer can have one
-- overdue invoice: overdue_invoice and overdue_amount are then not null.
create table customers (
  id              serial primary key,
  name            text not null unique,
  email           text not null unique,
  region          text not null check (region in ('kr', 'us', 'eu')),
  overdue_invoice text,
  overdue_amount  numeric(12, 2)
);

insert into customers (name, email, region, overdue_invoice, overdue_amount) values
  ('Acme',    'billing@acme.example',    'kr', 'INV-2026-0912', 15000.00),
  ('Hanbit',  'finance@hanbit.example',  'kr', null,            null),
  ('Sejong',  'accounts@sejong.example', 'kr', null,            null),
  ('Globex',  'ap@globex.example',       'us', null,            null),
  ('Initech', 'billing@initech.example', 'eu', null,            null);

-- The invoice reminders. The send_invoice_reminder tool adds one row for each reminder.
-- A mail job outside Zelkova sends the rows. The idempotency key of the tool call is
-- unique, so a repeat of the same call adds no second row.
create table invoice_reminders (
  id              serial primary key,
  customer_id     integer not null references customers (id),
  invoice         text not null,
  message         text not null,
  requested_by    text not null,
  idempotency_key text not null unique,
  created_at      timestamptz not null default now()
);
