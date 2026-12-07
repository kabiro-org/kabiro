-- Coding routines. Run before Drizzle tables, with check_function_bodies disabled.

CREATE FUNCTION kabiro.initialize_change_writer() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO kabiro.change_writer(change_id) VALUES(NEW.id);
  RETURN NEW;
END;
$$;
