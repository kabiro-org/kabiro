-- Install after the Drizzle-owned auth and kabiro schemas, before routines and tables.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA kabiro;
