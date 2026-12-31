# Deploying to Azure (Container Apps, Bicep)

One command, `scripts/azure-deploy.sh`, creates and updates everything except the database. It works like the AWS scripts
([aws-deployment.md](aws-deployment.md)); the shared steps are in `scripts/container-deploy-common.sh`.

Deployed to a real subscription in December 2026 (Issues #1587, #1599). **Not yet confirmed there:** that audit-log copies are written with the
role from Issue #1599 (see "Audit-log copies"), and that Azure Managed Redis is created and used (Issue #1601). Also checked: the templates with the Bicep compiler and linter against Azure's
resource types, the scripts against a fake `az` (`scripts/azure-deploy.test.ts`), and the arguments of every `az` command with the real
CLI (2.94) without signing in. The images are the ones used on AWS.

## First deployment

1. Set `x-cloud` in `code_generator/json_schema.yaml` (`enabled: true`, `provider: azure`) and run `npm run generate-code`, which writes the
   `Dockerfile`. Commit your migrations (`prisma/migrations/`).
2. Copy `.env.azure.production.local.example` to `.env.production.local`. Required: `AZURE_SUBSCRIPTION_ID`, `DATABASE_URL`, `DIRECT_URL`
   (both with `sslmode=require`), `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`. Leave `REDIS_URL` blank to have an Azure Managed
   Redis created, which costs money all the time ([cloud-providers.md](cloud-providers.md#redis)). Choose the `AZURE_LOCATION` nearest to the database, which is in another cloud
   ([cloud-providers.md](cloud-providers.md)).
3. Install the [deployment tools](../../README.md#deployment-tools) and sign in with `az login`. The account must be allowed
   to assign roles: `Owner`, or `Contributor` with `Role Based Access Control Administrator`, on the resource group. With audit-log copies
   on, the second pair is not enough: `Contributor` then needs `User Access Administrator`, because a custom role is created. If the group does not
   exist yet, or a resource provider is not registered, it needs that on the subscription.
4. `DRY_RUN=true ./scripts/azure-deploy.sh` prints the plan without calling Azure. `./scripts/azure-deploy.sh` deploys.
5. `./scripts/azure-seed.sh` once, for the first administrator. The administrator's API key is printed to the job's log, so it stays in the
   log workspace until the retention ends; replace it if others can read the log.
6. `./scripts/azure-verify.sh` checks the result, read-only ([deployed-config-verification.md](deployed-config-verification.md)).

For Google sign-in, register `<address>/api/auth/callback/google` with Google after the first deployment.

## What is created

Everything is in one resource group (`AZURE_RESOURCE_GROUP`, default `<service>-rg`).

| Template | Contents |
|---|---|
| `foundation.bicep`, `roles.bicep` | Container registry, storage account with the container `attachments`, two key vaults, Azure Managed Redis (unless `REDIS_URL` is set), log workspace, Container Apps environment, two managed identities and their roles; optionally the storage for audit-log copies |
| `migrate.bicep` | The job `<service>-migrate` that runs `npm run db:deploy`, and its secrets; `azure-seed.sh` uses the job too |
| `service.bicep`, `task-runner.bicep` | The app and its secrets; with `AZURE_TASK_SCHEDULE`, the job `<service>-tasks` |

The app scales to zero by default, like Cloud Run: the first request afterwards waits for a container to start. `AZURE_MIN_REPLICAS=1` avoids
that and costs one container all the time. The startup probe is the login page (`/ja/login`), so a new container has rendered a page before it
gets visitors; the first render is the slow one (#1587). Visitors notice it only together with a minimum of one replica: with none, they wait
for the start itself. The readiness and liveness probes repeat and use `/api/auth/csrf`, which renders nothing. The registry and the logs cost something in any case.

## Order of a deployment

Foundation, build and push, migration, app. When the migration job does not succeed, the script stops and the running version stays as it
is. Write expand-then-contract migrations, because the old version serves on the new schema until the update is through. The old revision
serves until the new one passes its health check; the script waits for that and fails when it does not happen.

Azure's deployments never delete a resource that a template no longer contains. The script itself deletes the task job when
`AZURE_TASK_SCHEDULE` is blank, and its Azure Managed Redis when `REDIS_URL` names another one. The secret of a variable you no longer set stays in the vault, but the app does not get it any more.

## Secrets and variables

Values go from `.env.production.local` to Key Vault as a *secure parameter* (Azure does not record its value), through a file only you can
read. None is in a template, a command line, the output or the deployment history.

- Vault `kv-app-...`: what the app reads. On Neon its `DATABASE_URL` is the restricted role
  ([audit-log-append-only.md](audit-log-append-only.md)); `AZURE_USE_APP_ROLE=false` uses the owner. Prisma Postgres always uses the owner.
- Vault `kv-job-...`: the owner's connection strings and the seed login, for the migration and the scheduled tasks. The app's identity
  cannot read it.

The script passes the common optional variables (Google, SMTP, Stripe, `CRON_SECRET`, ...) when they are set. For any other variable your code
reads, add its name to `AZURE_APP_VARIABLES`. A changed value needs a new deployment.

## Scheduled tasks

`AZURE_TASK_SCHEDULE="0 17 * * *"` runs `npm run task:run-all`. The expression has five fields and is always in **UTC**; Azure has no time zone
setting, so a zone with daylight saving time shifts by an hour twice a year. The example is 02:00 in Tokyo. Run `azure-seed.sh` first: the
runner needs the system user it creates.

## Audit-log copies

For an app with `x-generator.audit-log-storage.enabled: true` ([audit-log-append-only.md](audit-log-append-only.md)). Set
`AUDIT_LOG_AZURE_RETENTION_DAYS` (1 to 3650) and deploy. The script then creates a second storage account, `staudit...`, with the container
`audit-log`, lets the app's identity write to it, and gives the app and the task job the variables.

- Start with `AUDIT_LOG_AZURE_RETENTION_MODE=unlocked` (the default) and a few days. With `locked`, nobody can shorten the retention, and
  Azure refuses to delete the account while it holds a copy.
- It is a separate account because retention per blob needs blob versioning, which applies to a whole account. Deleted attachments would
  otherwise live on as old versions.
- Blanking the setting stops new copies and deletes nothing.

**The app's role** on the container is a custom one, `Audit-log copy writer (staudit...)`. It can read copies and create new ones with a
retention, but not overwrite or delete them. `Storage Blob Data Contributor` is not enough: an upload with a retention failed with 403
(Issue #1599). The role can shorten or remove an `unlocked` retention, so use `locked` in production after a trial.

**Upgrading a deployment that already had audit-log copies**: deploy, then remove the old role by hand, because Azure's deployments
delete nothing. Until then the app can still delete copies.

```bash
GROUP=<resource group>; SERVICE=<service>; ACCOUNT=<staudit...>
az role assignment delete --role "Storage Blob Data Contributor" \
  --assignee-object-id "$(az identity show -g "$GROUP" -n "$SERVICE-app" --query principalId -o tsv)" \
  --scope "$(az storage account show -g "$GROUP" -n "$ACCOUNT" --query id -o tsv)/blobServices/default/containers/audit-log"
```

**Check once on a real subscription** (not done yet), about 10 minutes after the deployment and without the old role: `close`, `verify` and
`export` succeed from the app and from the scheduled job; a second `export` of the same month makes no new blob version; the app's
identity can neither overwrite nor delete a copy; a copy written with `locked` and a retention of 1 day reads back as `locked`. If the
upload still fails with 403, `add/action` is not enough for it: use `write` in `roles.bicep` and record that here.

`azure-teardown.sh` keeps the custom role, as it keeps the account: a later deployment to the same group uses both again. After deleting the
account for good, remove what still uses the role, then the role:
`az role definition delete --custom-role-only true --name "Audit-log copy writer (<staudit...>)" --scope <id of the resource group>`.

## Network and limits

- The app has a public HTTPS address; plain HTTP is redirected. Azure ends a request after 240 seconds.
- Azure appends the client address once to `X-Forwarded-For`, so the default `TRUSTED_PROXY_HOPS=1` is right. With Front Door in front,
  set it to 2.
- The key vaults, the registry and the storage account are reachable from the internet and protected by identity only. A private network
  is not set up.
- Images are built for x86-64, also on Apple silicon.
- Custom domain: bind it in the portal or with `az containerapp hostname add` and `hostname bind`, then set `AZURE_APP_URL=https://<domain>`
  and deploy again. The script reads the bound domains and repeats them, because a deployment without them would unbind them.
- Old images are not deleted by themselves. To keep the last ten:
  `az acr run --registry <registry> --cmd "acr purge --filter '<service>:.*' --ago 30d --keep 10 --untagged" /dev/null`

## When something fails

Run the script again after fixing the cause; unlike on AWS, nothing has to be deleted first.

| Symptom | Cause and action |
|---|---|
| "the ICU library is missing", or "Couldn't find a valid ICU package" | Bicep needs it. Install the package named under [deployment tools](../../README.md#deployment-tools), or run `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 ./scripts/azure-deploy.sh` |
| `AuthorizationFailed` for `roleAssignments/write` | The signed-in account may not assign roles; see step 3 |
| `AuthorizationFailed` for `roleDefinitions/write` | Audit-log copies need a custom role, which the signed-in account may not create; see step 3 |
| `close` or `export` fails with "This request is not authorized to perform this operation using this permission" | The app's role on the container `audit-log` may not set a retention. Deployed before Issue #1599 was fixed: deploy again. Just deployed: a new role takes up to 10 minutes to work |
| "unable to fetch secret ... using Managed identity", or the image cannot be pulled, on the first run | New role assignments take up to 10 minutes to work; run the script again |
| A key vault name is in use by a *deleted* vault | The resource group was deleted without `azure-teardown.sh`. `az keyvault purge --name <vault>`, or wait 7 days |
| "the new revision did not become ready" | The script prints the log commands; with `--type system` they show problems with the image or the secrets |
| The migration fails | The script prints the log command. It needs the CLI extension `containerapp`, which `az` offers to install |
| "the job is still in state" | `AZURE_JOB_TIMEOUT_MINUTES` (default 60) is the limit after which Azure ends a job |

`scripts/azure-teardown.sh` deletes what has the tag `generatorApp=<service>` and purges the key vaults. The storage accounts with the
attachments and the audit-log copies, the resource group, the database and a Redis that `REDIS_URL` names stay. A later deployment to the same group uses the same
accounts again. The audit-log account can be deleted only when its container is empty, so after every retention has ended.

## Changing the templates

`code_generator/tests/test_azure_templates.py` checks what is specific to this app. For Azure's own rules run the compiler, which is not a
dependency of this repository:

```bash
for t in foundation migrate service; do az bicep build --file scripts/azure/$t.bicep --stdout > /dev/null; done
```
