-- The notes table of the `notes` data context, with two sample rows.
create table notes (
  id serial primary key,
  title text not null,
  body text not null,
  created_on date not null default current_date
);

insert into notes (title, body) values
  ('Kickoff', 'The team agreed on the scope of the first release.'),
  ('Review', 'The review found two open questions about the data model.');
