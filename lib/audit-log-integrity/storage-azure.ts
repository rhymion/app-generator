/**
 * AuditLogStorage on an Azure Blob Storage container with version-level
 * immutability. Every blob is written with its own retention date. The storage
 * account, its container and the role of the identity are created by
 * scripts/azure-deploy.sh or by ops; nothing here creates them.
 *
 * - `unlocked` retention can still be shortened or removed by an identity with
 *   the right role; use it for trials. `locked` retention can only be extended.
 * - A blob is written only when none with that name exists (`If-None-Match: *`).
 *   Version-level immutability needs blob versioning, and with versioning a plain
 *   overwrite succeeds: it makes a new current version. This condition is
 *   therefore what refuses a second write, not the retention.
 * - Each blob is read back after the write, and its retention is checked. Azure's
 *   documents disagree on whether a policy sent with an upload can be locked at
 *   once, so a copy that is not protected as configured is an error, never assumed.
 * - A missing blob is the only error read as "not found". A missing container or
 *   a permission error is re-thrown.
 *
 * `@azure/storage-blob` and `@azure/identity` are loaded by a dynamic import with
 * a literal module name, and only when `createAzureImmutableBlobStorageFromEnv`
 * runs, as in storage-s3.ts. Tests inject a client instead.
 */
import type { ContainerClient } from '@azure/storage-blob';
import type { AuditLogStorage } from './storage';

export type AzureRetentionMode = 'unlocked' | 'locked';

export class AzureBlobExistsError extends Error {
  constructor(key: string) {
    super(`Blob ${key} already exists`);
    this.name = 'AzureBlobExistsError';
  }
}

/** A stored blob; `retentionMode` is null when it has no retention policy. */
export type AzureStoredBlob = { body: string; retentionMode: AzureRetentionMode | null };

export type AzureImmutableBlobClient = {
  /** Creates the blob with the given retention. Throws `AzureBlobExistsError` when one with this name exists. */
  createIfAbsent(params: {
    key: string;
    body: string;
    contentType: string;
    retentionMode: AzureRetentionMode;
    retainUntil: Date;
  }): Promise<void>;
  /** Returns the current version, or null when the blob does not exist. Any other failure throws. */
  getBlob(key: string): Promise<AzureStoredBlob | null>;
};

/** Upper bound on the retention period, in days (10 years), for the reason given at MAX_S3_RETENTION_DAYS. */
export const MAX_AZURE_RETENTION_DAYS = 3650;

export class AzureImmutableBlobStorage implements AuditLogStorage {
  constructor(
    private readonly client: AzureImmutableBlobClient,
    private readonly retentionDays: number,
    private readonly retentionMode: AzureRetentionMode,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_AZURE_RETENTION_DAYS) {
      throw new Error(
        `AUDIT_LOG_AZURE_RETENTION_DAYS must be a whole number of days from 1 to ${MAX_AZURE_RETENTION_DAYS} ` +
          `(locked retention cannot be shortened by anyone), got: ${retentionDays}`,
      );
    }
    if (retentionMode !== 'unlocked' && retentionMode !== 'locked') {
      throw new Error(`AUDIT_LOG_AZURE_RETENTION_MODE must be "unlocked" or "locked", got: ${retentionMode}`);
    }
  }

  async put(key: string, body: string): Promise<void> {
    const existing = await this.client.getBlob(key);
    if (existing !== null) return this.check(key, existing, body);
    const retainUntil = new Date(this.now().getTime() + this.retentionDays * 24 * 60 * 60 * 1000);
    try {
      await this.client.createIfAbsent({ key, body, contentType: 'application/json', retentionMode: this.retentionMode, retainUntil });
    } catch (err) {
      // Another writer created the blob between our read and our write; the check below compares the two.
      if (!(err instanceof AzureBlobExistsError)) throw err;
    }
    const stored = await this.client.getBlob(key);
    if (stored === null) throw new Error(`Blob ${key} cannot be read back after it was written`);
    this.check(key, stored, body);
  }

  async get(key: string): Promise<string | null> {
    return (await this.client.getBlob(key))?.body ?? null;
  }

  private check(key: string, stored: AzureStoredBlob, body: string): void {
    if (stored.body !== body) {
      throw new Error(`Refusing to overwrite ${key}: stored content differs (write-once storage)`);
    }
    if (stored.retentionMode === null || (this.retentionMode === 'locked' && stored.retentionMode !== 'locked')) {
      throw new Error(
        `Blob ${key} is stored, but its retention is ${stored.retentionMode ?? 'missing'} instead of ${this.retentionMode}. ` +
          'See "Azure" in docs/knowledge/audit-log-append-only.md.',
      );
    }
  }
}

/** The service's error code, for example `BlobNotFound`. */
function errorCode(err: unknown): string | undefined {
  const e = err as { code?: string; details?: { errorCode?: string } } | null;
  return e?.details?.errorCode ?? e?.code;
}

/** Wraps a container of `@azure/storage-blob` as an `AzureImmutableBlobClient`. */
export function azureClientFromContainer(container: ContainerClient): AzureImmutableBlobClient {
  return {
    async createIfAbsent({ key, body, contentType, retentionMode, retainUntil }) {
      try {
        await container.getBlockBlobClient(key).upload(body, Buffer.byteLength(body), {
          conditions: { ifNoneMatch: '*' },
          blobHTTPHeaders: { blobContentType: contentType },
          immutabilityPolicy: { expiriesOn: retainUntil, policyMode: retentionMode === 'locked' ? 'Locked' : 'Unlocked' },
        });
      } catch (err) {
        if (['BlobAlreadyExists', 'ConditionNotMet'].includes(errorCode(err) ?? '')) throw new AzureBlobExistsError(key);
        throw err;
      }
    },
    async getBlob(key) {
      try {
        const res = await container.getBlockBlobClient(key).download();
        const chunks: Buffer[] = [];
        for await (const chunk of res.readableStreamBody ?? []) chunks.push(Buffer.from(chunk));
        const mode = res.immutabilityPolicyExpiresOn ? res.immutabilityPolicyMode?.toLowerCase() : undefined;
        return {
          body: Buffer.concat(chunks).toString('utf-8'),
          retentionMode: mode === 'locked' || mode === 'unlocked' ? mode : null,
        };
      } catch (err) {
        if (errorCode(err) === 'BlobNotFound') return null;
        throw err;
      }
    },
  };
}

export async function createAzureImmutableBlobStorageFromEnv(env: Record<string, string | undefined> = process.env): Promise<AuditLogStorage> {
  const container = env.AUDIT_LOG_AZURE_CONTAINER;
  const accountUrl = env.AUDIT_LOG_AZURE_ACCOUNT_URL;
  const rawDays = env.AUDIT_LOG_AZURE_RETENTION_DAYS;
  if (!container || !accountUrl || !rawDays) {
    throw new Error('AUDIT_LOG_AZURE_CONTAINER, AUDIT_LOG_AZURE_ACCOUNT_URL and AUDIT_LOG_AZURE_RETENTION_DAYS are all required.');
  }
  // The bearer token of the managed identity is sent to this URL.
  if (!accountUrl.startsWith('https://')) {
    throw new Error('AUDIT_LOG_AZURE_ACCOUNT_URL must be the https:// Blob endpoint of the storage account.');
  }
  const { BlobServiceClient } = await import('@azure/storage-blob');
  const { DefaultAzureCredential } = await import('@azure/identity');
  const client = azureClientFromContainer(new BlobServiceClient(accountUrl, new DefaultAzureCredential()).getContainerClient(container));
  return new AzureImmutableBlobStorage(client, Number(rawDays), (env.AUDIT_LOG_AZURE_RETENTION_MODE || 'unlocked') as AzureRetentionMode);
}
