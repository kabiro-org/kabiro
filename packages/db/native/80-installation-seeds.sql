-- Seed the two installation singletons after tables and native guards.
-- schema_migration registration belongs to the composer and its final source digest.

INSERT INTO kabiro.installation_setting(key,state,payload)
VALUES('maintenance','disabled','{"singleton":true,"enabled":false,"requestedAt":null}'::jsonb);

INSERT INTO kabiro.installation_setting(key,state,payload)
VALUES('attachment_storage','ready',jsonb_build_object('id',gen_random_uuid()));
