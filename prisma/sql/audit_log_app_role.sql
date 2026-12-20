-- Privileges for the application's database role (template).
--
-- NOT applied automatically: creating the role and switching the application's
-- connection string to it is part of each consumer's operations. Replace
-- :app_role (a psql variable, e.g. `psql -v app_role=my_app -f ...`) with the
-- application role. On Neon, create the role with SQL CREATE ROLE, not from
-- the console or API: roles created there are members of neon_superuser and
-- can disable the trigger. CREATE ROLE ... LOGIN sets no password: set one with
-- a plaintext ALTER ROLE fed through psql's standard input (never in the
-- process arguments); see "Switching the application to the restricted role"
-- in docs/knowledge/audit-log-append-only.md.
--
-- The role must not own audit_log or audit_log_digest and must not hold
-- UPDATE, DELETE or TRUNCATE on them. Run as the table owner, after
-- audit_log_append_only.sql. The role also gets EXECUTE on
-- audit_log_create_month_partition() (SECURITY DEFINER) so it can create next
-- month's partition without owning the table.
--
-- Run it again after any later broad grant (GRANT ... ON ALL TABLES): such a
-- grant gives UPDATE and DELETE on audit_log and on its partitions back. The
-- last statement takes them away from the partitions.

REVOKE ALL ON audit_log, audit_log_digest FROM :"app_role";
GRANT SELECT, INSERT ON audit_log, audit_log_digest TO :"app_role";
GRANT EXECUTE ON FUNCTION audit_log_create_month_partition(timestamptz) TO :"app_role";
SELECT audit_log_revoke_partition_writes();
