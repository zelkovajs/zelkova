alter table "auth_users" add column "two_factor_enabled" boolean default false;

create table "auth_passkeys" ("id" text not null primary key, "name" text, "public_key" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "credential_id" text not null, "counter" integer not null, "device_type" text not null, "backed_up" boolean not null, "transports" text, "created_at" timestamptz, "aaguid" text);

create table "auth_two_factors" ("id" text not null primary key, "secret" text not null, "backup_codes" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "verified" boolean, "failed_verification_count" integer, "locked_until" timestamptz);

create index "auth_passkeys_user_id_idx" on "auth_passkeys" ("user_id");

create index "auth_passkeys_credential_id_idx" on "auth_passkeys" ("credential_id");

create index "auth_two_factors_secret_idx" on "auth_two_factors" ("secret");

create index "auth_two_factors_user_id_idx" on "auth_two_factors" ("user_id");
