-- The table of sales that the crm data context reads, with sample rows.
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
