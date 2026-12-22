-- audit_log_append_only.sql version: 3
--
-- audit_log append-only template (idempotent; safe to run repeatedly).
--
-- Raise the version above whenever a statement below changes: it is how
-- `npm run db:add-audit-log-migration` tells an outdated copy in a consumer's
-- migrations from the current file. (Copies without the line are version 1.)
--
-- Applied by every deploy that finds something missing (npm run
-- db:post-migrate), and after `prisma db push` for test databases (npm run
-- db:apply-audit-log-sql). `npm run db:add-audit-log-migration` adds this file
-- to a consumer's own Prisma migrations; the generator ships no migrations.
-- See docs/knowledge/audit-log-append-only.md.
--
-- Run it as the table owner, in one transaction (a migration and
-- the npm scripts all do). It does three things:
--   1. Defines audit_log_create_month_partition(), the maintenance function
--      the retention procedure and the digest job use to add monthly
--      partitions, and audit_log_revoke_partition_writes(), which it calls.
--   2. Converts audit_log to a table range-partitioned on created_at (the
--      primary key is (id, created_at), declared in prisma/schema.prisma). A
--      table that already has rows keeps all of them: each month present gets
--      its own partition before the rows are copied back, and the SELECT and
--      INSERT grants of other roles are carried over. On a table that is
--      already partitioned, rows that ended up in the default partition are
--      moved to monthly partitions.
--   3. Installs a row trigger on audit_log and audit_log_digest that rejects
--      every UPDATE and DELETE.
-- TRUNCATE is not blocked by a row trigger; it is closed off for the
-- application role by privilege (see audit_log_app_role.sql) and covered for
-- the owner by the digest chain.

-- 1. Maintenance functions.
--
-- No role but the owner needs more than SELECT and INSERT on audit_log, its
-- partitions and audit_log_digest. ALTER DEFAULT PRIVILEGES gives every new
-- table, partitions included, its own grants, and a broad GRANT ... ON ALL
-- TABLES covers these tables too; this takes everything except SELECT and
-- INSERT away again, from every role but the owner. SELECT stays on the
-- partitions because a read-only backup role dumps each one by name.
CREATE OR REPLACE FUNCTION audit_log_revoke_partition_writes()
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT DISTINCT c.oid::regclass AS part,
           CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) acl
     WHERE (c.oid IN (to_regclass('public.audit_log'), to_regclass('public.audit_log_digest'))
            OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass('public.audit_log')))
       AND acl.grantee <> c.relowner
       AND acl.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
  LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON %s FROM %s CASCADE',
                   target.part, target.grantee);
  END LOOP;
END
$$;

DO $$
BEGIN
  REVOKE EXECUTE ON FUNCTION audit_log_revoke_partition_writes() FROM PUBLIC;
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT LIKE 'restricted superuser%' THEN RAISE; END IF;
  RAISE WARNING 'EXECUTE left with PUBLIC: %', SQLERRM;
END
$$;

-- Monthly partition maintenance. Creates the partition covering the month
-- that contains `month_start` (UTC) if it does not exist yet. It fails when
-- audit_log_default already holds rows in that month; create partitions
-- ahead of time (the digest job calls this for the current and next month).
-- It does not move such rows itself: the application role may call it, and
-- moving rows is left to section 2 below, which only the owner runs.
-- SECURITY DEFINER: creating a partition needs ownership of audit_log, which
-- the restricted application role must not have. The function runs with the
-- owner's rights, pins search_path, and builds the statement only from quoted
-- identifiers and literals derived from its timestamp argument. Objects are
-- schema-qualified with public (the Prisma default schema) because the pinned
-- search_path puts pg_catalog first. Execution is revoked from
-- PUBLIC; audit_log_app_role.sql grants it to the application role.
CREATE OR REPLACE FUNCTION audit_log_create_month_partition(month_start timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  first_day timestamptz := date_trunc('month', month_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  next_day timestamptz := first_day + interval '1 month';
  part_name text := 'audit_log_' || to_char(first_day AT TIME ZONE 'UTC', 'YYYY_MM');
BEGIN
  IF to_regclass(format('public.%I', part_name)) IS NULL THEN
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.audit_log FOR VALUES FROM (%L) TO (%L)',
                   part_name, first_day, next_day);
    PERFORM public.audit_log_revoke_partition_writes();
  END IF;
  RETURN part_name;
END
$$;

DO $$
BEGIN
  REVOKE EXECUTE ON FUNCTION audit_log_create_month_partition(timestamptz) FROM PUBLIC;
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT LIKE 'restricted superuser%' THEN RAISE; END IF;
  RAISE WARNING 'EXECUTE left with PUBLIC: %', SQLERRM;
END
$$;

-- 2. Partition audit_log, or repair one that is partitioned already.
DO $$
DECLARE
  -- The table whose rows go back in through audit_log: the unpartitioned
  -- table, or the default partition when it holds rows.
  source_table text;
  -- What replaces it, and takes over its grants.
  new_table text;
  has_rows boolean;
  month_with_rows timestamptz;
  held record;
BEGIN
  IF to_regclass('audit_log') IS NULL THEN
    RAISE EXCEPTION 'the audit_log table does not exist: apply the migration that creates it first';
  END IF;
  LOCK TABLE audit_log IN ACCESS EXCLUSIVE MODE;

  IF (SELECT c.relkind FROM pg_class c WHERE c.oid = 'audit_log'::regclass) <> 'p' THEN
    source_table := 'audit_log_unpartitioned';
    new_table := 'audit_log';
    ALTER TABLE audit_log RENAME TO audit_log_unpartitioned;
    ALTER TABLE audit_log_unpartitioned RENAME CONSTRAINT audit_log_pkey TO audit_log_unpartitioned_pkey;
    ALTER TABLE audit_log_unpartitioned DROP CONSTRAINT IF EXISTS audit_log_actor_user_id_fkey;
    ALTER INDEX IF EXISTS audit_log_actor_user_id_idx RENAME TO audit_log_unpartitioned_actor_user_id_idx;
    ALTER INDEX IF EXISTS audit_log_target_table_target_id_idx RENAME TO audit_log_unpartitioned_target_idx;
    ALTER INDEX IF EXISTS audit_log_created_at_idx RENAME TO audit_log_unpartitioned_created_at_idx;

    CREATE TABLE audit_log (LIKE audit_log_unpartitioned INCLUDING DEFAULTS) PARTITION BY RANGE (created_at);
    ALTER TABLE audit_log ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id, created_at);
    ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_user_id_fkey
      FOREIGN KEY (actor_user_id) REFERENCES "user"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
    CREATE INDEX audit_log_actor_user_id_idx ON audit_log (actor_user_id);
    CREATE INDEX audit_log_target_table_target_id_idx ON audit_log (target_table, target_id);
    CREATE INDEX audit_log_created_at_idx ON audit_log (created_at);
  ELSIF (SELECT p.partdefid FROM pg_partitioned_table p WHERE p.partrelid = 'audit_log'::regclass)
        = to_regclass('audit_log_default') THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM audit_log_default)' INTO has_rows;
    IF has_rows THEN
      -- The rows cannot be deleted from the default partition (the append-only
      -- trigger rejects it), so the whole partition is swapped out, copied
      -- back in through audit_log and dropped. Nothing else can touch it
      -- meanwhile: the locks last until this transaction ends.
      source_table := 'audit_log_default_refile';
      new_table := 'audit_log_default';
      ALTER TABLE audit_log DETACH PARTITION audit_log_default;
      ALTER TABLE audit_log_default RENAME TO audit_log_default_refile;
    END IF;
  END IF;

  -- Catch-all so an insert never fails for want of a monthly partition.
  IF (SELECT p.partdefid FROM pg_partitioned_table p WHERE p.partrelid = 'audit_log'::regclass) = 0 THEN
    CREATE TABLE audit_log_default PARTITION OF audit_log DEFAULT;
  END IF;

  IF source_table IS NOT NULL THEN
    -- The new table has the grants ALTER DEFAULT PRIVILEGES gave it and none of
    -- the old table's. Give every role other than the owner exactly the SELECT
    -- and INSERT it had, on the table or on single columns.
    FOR held IN
      SELECT DISTINCT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
       WHERE c.oid = to_regclass(new_table)
         AND acl.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON %I FROM %s CASCADE', new_table, held.grantee);
    END LOOP;
    FOR held IN
      SELECT acl.privilege_type, acl.is_grantable, a.column_name,
             CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(acl.grantee)) END AS grantee
        FROM pg_class c
        CROSS JOIN LATERAL (
          SELECT c.relacl AS acl, NULL::name AS column_name
          UNION ALL
          SELECT att.attacl, att.attname FROM pg_attribute att WHERE att.attrelid = c.oid AND NOT att.attisdropped
        ) a
        CROSS JOIN LATERAL aclexplode(a.acl) acl
       WHERE c.oid = to_regclass(source_table)
         AND acl.grantee <> c.relowner
         AND acl.privilege_type IN ('SELECT', 'INSERT')
    LOOP
      EXECUTE format('GRANT %s%s ON %I TO %s%s',
                     held.privilege_type,
                     CASE WHEN held.column_name IS NULL THEN '' ELSE format(' (%I)', held.column_name) END,
                     new_table, held.grantee,
                     CASE WHEN held.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;

    -- Create the monthly partitions before copying: PostgreSQL refuses to
    -- create a partition while the default one holds rows that belong to it.
    FOR month_with_rows IN
      EXECUTE format('SELECT DISTINCT date_trunc(''month'', created_at AT TIME ZONE ''UTC'') AT TIME ZONE ''UTC'' FROM %I',
                     source_table)
    LOOP
      PERFORM audit_log_create_month_partition(month_with_rows);
    END LOOP;

    EXECUTE format('INSERT INTO audit_log SELECT * FROM %I', source_table);
    EXECUTE format('DROP TABLE %I', source_table);
  END IF;
END
$$;

SELECT audit_log_create_month_partition(now());
SELECT audit_log_create_month_partition(now() + interval '1 month');

-- Also covers the tables and partitions created by an earlier version of this
-- file.
SELECT audit_log_revoke_partition_writes();

-- 3. Reject UPDATE and DELETE on audit_log and audit_log_digest. A row
-- trigger created on the partitioned parent is created on every partition.
CREATE OR REPLACE FUNCTION audit_log_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_change();

DROP TRIGGER IF EXISTS audit_log_digest_append_only ON audit_log_digest;
CREATE TRIGGER audit_log_digest_append_only
  BEFORE UPDATE OR DELETE ON audit_log_digest
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_change();
