-- Planning routines. Pure functions required before Drizzle tables and indexes.

CREATE FUNCTION kabiro.research_vector(title text, body text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B');
$$;
