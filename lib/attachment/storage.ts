// Object storage for attachments: one module for every backend.
//
// Every object is stored under an opaque random key (a UUID: no extension, no
// original file name, no timestamp). The original file name lives only in
// `attachment.encrypted_original_name` and is decrypted when a file is
// delivered. Objects are never reachable by a public URL: the only way to read
// one is the authorized route app/api/attachments/[id]/route.ts, which calls
// serveStoredObject() after its permission checks.
//
// Backend, chosen from the environment:
//   GCS_BUCKET_NAME set            -> Google Cloud Storage (private bucket, V4 signed URL)
//   ATTACHMENT_S3_BUCKET set       -> Amazon S3 (private bucket). ATTACHMENT_S3_REGION is optional: without it
//                                     the SDK takes the region from its own environment
//   ATTACHMENT_AZURE_CONTAINER set -> Azure Blob Storage, container in the account ATTACHMENT_AZURE_ACCOUNT_URL
//   ATTACHMENT_BLOB_READ_WRITE_TOKEN,
//   BLOB_STORE_ID or
//   BLOB_READ_WRITE_TOKEN set      -> Vercel Blob with `access: 'private'`. The store is addressed
//                                     explicitly on every call (see blobTarget()): the attachment-specific
//                                     token wins, then BLOB_STORE_ID (short-lived Vercel OIDC token), then
//                                     BLOB_READ_WRITE_TOKEN
//   none of them                   -> local disk under ATTACHMENT_LOCAL_DIR (default `.uploads/`
//                                     at the project root, never under `public/`)
//
// S3 and Azure authenticate with the identity attached to the container (ECS task role, managed identity)
// through the SDK's default credential chain; the application stores no key.
//
// Local disk is not durable on a hosted platform (instances are ephemeral and do not share a disk), so
// on those platforms an unresolved backend is a configuration error and throws instead of falling back.

import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { hostedPlatform } from '@/lib/hosted-platform';

export type StorageBackend = 'gcs' | 's3' | 'azure' | 'vercel' | 'local';

const KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A fresh opaque storage key. */
export function newStorageKey(): string {
  return randomUUID();
}

/** Whether `key` has the shape newStorageKey() produces (checked before any storage access). */
export function isStorageKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function storageBackend(env: Record<string, string | undefined> = process.env): StorageBackend {
  if (env.GCS_BUCKET_NAME) return 'gcs';
  if (env.ATTACHMENT_S3_BUCKET) return 's3';
  if (env.ATTACHMENT_AZURE_CONTAINER) return 'azure';
  if (env.ATTACHMENT_BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID || env.BLOB_READ_WRITE_TOKEN) return 'vercel';
  // A non-development deployment on a hosted platform with no backend configured would otherwise write
  // to an ephemeral disk and lose the files.
  if (env.NODE_ENV !== 'development' && !env.ATTACHMENT_LOCAL_DIR && hostedPlatform(env)) {
    throw new Error(
      'No attachment storage backend is configured. Set GCS_BUCKET_NAME (Google Cloud Storage), ' +
        'ATTACHMENT_S3_BUCKET (Amazon S3), ATTACHMENT_AZURE_CONTAINER and ATTACHMENT_AZURE_ACCOUNT_URL (Azure Blob Storage), ' +
        'ATTACHMENT_BLOB_READ_WRITE_TOKEN, BLOB_STORE_ID or BLOB_READ_WRITE_TOKEN (Vercel Blob), or ATTACHMENT_LOCAL_DIR (a persistent local path).',
    );
  }
  return 'local';
}

// The local backend's paths are built at runtime from process.cwd(), ATTACHMENT_LOCAL_DIR and the storage
// key. Turbopack's file tracer cannot scope such a path and would otherwise include the whole project in the
// server output of every route importing this module (Issue #1378). The directory holds user uploads, not
// build inputs, so the `turbopackIgnore` comments below opt these calls out of tracing.

/** Root directory of the local backend. It is deliberately outside `public/`. */
export function localStorageRoot(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), env.ATTACHMENT_LOCAL_DIR || '.uploads');
}

/** Path of the object `key` on the local backend (`key` must already be checked with assertKey()). */
function localObjectPath(key: string): string {
  return path.join(/*turbopackIgnore: true*/ localStorageRoot(), key);
}

function assertKey(key: string): void {
  if (!isStorageKey(key)) throw new Error('Invalid storage key');
}

export type BlobTarget = { token: string } | { storeId: string } | Record<string, never>;

/**
 * The Vercel Blob store every call addresses, resolved in one place and passed to the SDK explicitly so
 * that the store in use never depends on the SDK's own resolution order (in which an OIDC connection
 * outranks BLOB_READ_WRITE_TOKEN). Order: ATTACHMENT_BLOB_READ_WRITE_TOKEN (a token dedicated to
 * attachments, so an old and a new store can be held side by side), then BLOB_STORE_ID (the SDK
 * authenticates with the Vercel OIDC token), then BLOB_READ_WRITE_TOKEN.
 */
export function blobTarget(env: Record<string, string | undefined> = process.env): BlobTarget {
  if (env.ATTACHMENT_BLOB_READ_WRITE_TOKEN) return { token: env.ATTACHMENT_BLOB_READ_WRITE_TOKEN };
  if (env.BLOB_STORE_ID) return { storeId: env.BLOB_STORE_ID };
  if (env.BLOB_READ_WRITE_TOKEN) return { token: env.BLOB_READ_WRITE_TOKEN };
  return {};
}

async function gcsBucket() {
  const { Storage } = await import('@google-cloud/storage');
  return new Storage().bucket(process.env.GCS_BUCKET_NAME!);
}

// S3 and Azure clients are kept for the life of the process: they hold the connection pool and the cached
// short-lived credentials, which would otherwise be fetched again for every request.
let s3Client: Promise<import('@aws-sdk/client-s3').S3Client> | undefined;
let azureContainer: Promise<import('@azure/storage-blob').ContainerClient> | undefined;

async function s3() {
  const sdk = await import('@aws-sdk/client-s3');
  const region = process.env.ATTACHMENT_S3_REGION;
  s3Client ??= Promise.resolve(new sdk.S3Client(region ? { region } : {}));
  return { sdk, client: await s3Client };
}

/** Bucket, key and, when ATTACHMENT_S3_EXPECTED_BUCKET_OWNER is set, the AWS account that must own the bucket. */
function s3Object(key: string) {
  const owner = process.env.ATTACHMENT_S3_EXPECTED_BUCKET_OWNER;
  return { Bucket: process.env.ATTACHMENT_S3_BUCKET!, Key: key, ...(owner ? { ExpectedBucketOwner: owner } : {}) };
}

async function openAzureContainer(): Promise<import('@azure/storage-blob').ContainerClient> {
  const accountUrl = process.env.ATTACHMENT_AZURE_ACCOUNT_URL;
  // The bearer token of the managed identity is sent to this URL.
  if (!accountUrl || !accountUrl.startsWith('https://')) {
    throw new Error('ATTACHMENT_AZURE_ACCOUNT_URL must be the https:// Blob endpoint of the storage account.');
  }
  const { BlobServiceClient } = await import('@azure/storage-blob');
  const { DefaultAzureCredential } = await import('@azure/identity');
  return new BlobServiceClient(accountUrl, new DefaultAzureCredential()).getContainerClient(
    process.env.ATTACHMENT_AZURE_CONTAINER!,
  );
}

async function azureBlob(key: string) {
  azureContainer ??= openAzureContainer();
  try {
    return (await azureContainer).getBlockBlobClient(key);
  } catch (err) {
    azureContainer = undefined; // do not keep a failed set-up
    throw err;
  }
}

export async function putStoredObject(key: string, body: Buffer, contentType: string): Promise<void> {
  assertKey(key);
  switch (storageBackend()) {
    case 'gcs': {
      // UBLA bucket: saved without an ACL, the object stays private.
      const bucket = await gcsBucket();
      await bucket.file(key).save(body, { metadata: { contentType } });
      return;
    }
    case 's3': {
      // No ACL: the object is as private as the bucket.
      const { sdk, client } = await s3();
      await client.send(new sdk.PutObjectCommand({ ...s3Object(key), Body: body, ContentType: contentType }));
      return;
    }
    case 'azure': {
      const blob = await azureBlob(key);
      await blob.uploadData(body, { blobHTTPHeaders: { blobContentType: contentType } });
      return;
    }
    case 'vercel': {
      const { put } = await import('@vercel/blob');
      await put(key, body, { access: 'private', addRandomSuffix: false, contentType, ...blobTarget() });
      return;
    }
    default: {
      const root = localStorageRoot();
      await mkdir(root, { recursive: true });
      await writeFile(localObjectPath(key), body);
    }
  }
}

export async function deleteStoredObject(key: string): Promise<void> {
  assertKey(key);
  switch (storageBackend()) {
    case 'gcs': {
      const bucket = await gcsBucket();
      await bucket.file(key).delete({ ignoreNotFound: true });
      return;
    }
    case 's3': {
      const { sdk, client } = await s3();
      await client.send(new sdk.DeleteObjectCommand(s3Object(key))); // succeeds for a missing key
      return;
    }
    case 'azure': {
      const blob = await azureBlob(key);
      await blob.deleteIfExists();
      return;
    }
    case 'vercel': {
      const { del } = await import('@vercel/blob');
      await del(key, blobTarget());
      return;
    }
    default:
      await rm(localObjectPath(key), { force: true });
  }
}

export type ServeOptions = {
  contentType: string;
  /** Complete Content-Disposition header value. */
  disposition: string;
};

/**
 * The response that delivers one stored object, or null when the object does not exist.
 *
 * Every backend streams the bytes through the route, so the decrypted file name travels only in the
 * response header. A signed URL (GCS, S3, Azure SAS) or presigned URL (Vercel Blob) would carry it in a query string that
 * can reach browser history and URL-logging proxies.
 */
export async function serveStoredObject(key: string, options: ServeOptions): Promise<Response | null> {
  assertKey(key);
  const headers: Record<string, string> = {
    'Content-Type': options.contentType,
    'Content-Disposition': options.disposition,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
  switch (storageBackend()) {
    case 'gcs': {
      const bucket = await gcsBucket();
      const file = bucket.file(key);
      const [exists] = await file.exists();
      if (!exists) return null;
      const body = Readable.toWeb(file.createReadStream()) as unknown as ReadableStream;
      return new Response(body, { status: 200, headers });
    }
    case 's3': {
      const { sdk, client } = await s3();
      try {
        const object = await client.send(new sdk.GetObjectCommand(s3Object(key)));
        if (!object.Body) return null;
        return new Response(object.Body.transformToWebStream(), { status: 200, headers });
      } catch (err) {
        // Without s3:ListBucket S3 answers 403 for a missing key; that is rethrown like any denied access.
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    }
    case 'azure': {
      const blob = await azureBlob(key);
      try {
        const object = await blob.download();
        if (!object.readableStreamBody) return null;
        const body = Readable.toWeb(Readable.from(object.readableStreamBody)) as unknown as ReadableStream;
        return new Response(body, { status: 200, headers });
      } catch (err) {
        // Only a missing blob: a missing container is a configuration error and is rethrown.
        if ((err as { code?: string }).code === 'BlobNotFound') return null;
        throw err;
      }
    }
    case 'vercel': {
      const { get } = await import('@vercel/blob');
      const result = await get(key, { access: 'private', ...blobTarget() });
      if (!result || result.statusCode !== 200 || !result.stream) return null;
      return new Response(result.stream, { status: 200, headers });
    }
    default: {
      const target = localObjectPath(key);
      let size: number;
      try {
        const stats = await stat(target);
        if (!stats.isFile()) return null;
        size = stats.size;
      } catch {
        return null;
      }
      const body = Readable.toWeb(createReadStream(target)) as unknown as ReadableStream;
      return new Response(body, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
    }
  }
}
