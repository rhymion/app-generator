// @vitest-environment node
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnonymousCredential, ContainerClient } from '@azure/storage-blob';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AzureBlobExistsError,
  AzureImmutableBlobStorage,
  MAX_AZURE_RETENTION_DAYS,
  azureClientFromContainer,
  createAzureImmutableBlobStorageFromEnv,
  type AzureImmutableBlobClient,
  type AzureRetentionMode,
  type AzureStoredBlob,
} from './storage-azure';

const now = () => new Date('2026-03-01T00:00:00Z');

/** `mode` overrides the retention the service reports for what was written. */
function fakeClient(mode?: AzureRetentionMode | null) {
  const blobs = new Map<string, AzureStoredBlob>();
  const puts: Parameters<AzureImmutableBlobClient['createIfAbsent']>[0][] = [];
  const client: AzureImmutableBlobClient = {
    async createIfAbsent(params) {
      puts.push(params);
      blobs.set(params.key, { body: params.body, retentionMode: mode === undefined ? params.retentionMode : mode });
    },
    async getBlob(key) {
      return blobs.get(key) ?? null;
    },
  };
  return { client, puts };
}

describe('AzureImmutableBlobStorage', () => {
  it('writes a new blob with a retention date, accepts the same body again and refuses a different one', async () => {
    const { client, puts } = fakeClient();
    const s = new AzureImmutableBlobStorage(client, 30, 'locked', now);
    await s.put('a.json', '{"x":1}');
    expect(puts).toEqual([
      { key: 'a.json', body: '{"x":1}', contentType: 'application/json', retentionMode: 'locked', retainUntil: new Date('2026-03-31T00:00:00Z') },
    ]);
    await s.put('a.json', '{"x":1}');
    expect(puts).toHaveLength(1);
    await expect(s.put('a.json', '{"x":2}')).rejects.toThrow(/Refusing to overwrite/);
    expect(await s.get('a.json')).toBe('{"x":1}');
    expect(await s.get('missing')).toBeNull();
  });

  it.each([
    ['accepts the same body', '{"x":1}', null],
    ['refuses a different body', '{"x":2}', /Refusing to overwrite/],
  ])('when another writer wins the race, %s', async (_name, body, error) => {
    let reads = 0;
    const client: AzureImmutableBlobClient = {
      async createIfAbsent({ key }) { throw new AzureBlobExistsError(key); },
      async getBlob() { return reads++ === 0 ? null : { body, retentionMode: 'unlocked' }; },
    };
    const put = new AzureImmutableBlobStorage(client, 30, 'unlocked', now).put('a.json', '{"x":1}');
    if (error) await expect(put).rejects.toThrow(error);
    else await expect(put).resolves.toBeUndefined();
  });

  it('rethrows any other write failure without a second read', async () => {
    let reads = 0;
    const client: AzureImmutableBlobClient = {
      async createIfAbsent() { throw new Error('AuthorizationPermissionMismatch'); },
      async getBlob() { reads++; return null; },
    };
    await expect(new AzureImmutableBlobStorage(client, 30, 'unlocked', now).put('a.json', '{}')).rejects.toThrow('AuthorizationPermissionMismatch');
    expect(reads).toBe(1);
  });

  it.each([
    ['locked', null, /retention is missing instead of locked/],
    ['locked', 'unlocked', /retention is unlocked instead of locked/],
    ['unlocked', null, /retention is missing instead of unlocked/],
  ] as const)('fails when %s retention was asked for and the stored one is %s, on a retry too', async (wanted, stored, error) => {
    const s = new AzureImmutableBlobStorage(fakeClient(stored).client, 30, wanted, now);
    await expect(s.put('a.json', '{}')).rejects.toThrow(error);
    await expect(s.put('a.json', '{}')).rejects.toThrow(error);
  });

  it('accepts a blob that is protected more strongly than asked for', async () => {
    await expect(new AzureImmutableBlobStorage(fakeClient('locked').client, 30, 'unlocked', now).put('a.json', '{}')).resolves.toBeUndefined();
  });

  it.each([0, 1.5, Number.NaN, MAX_AZURE_RETENTION_DAYS + 1])('rejects a retention of %s days', (days) => {
    expect(() => new AzureImmutableBlobStorage(fakeClient().client, days, 'locked')).toThrow(/from 1 to 3650/);
  });
});

// The SDK against a local HTTP server: which headers go out, and how the service's error codes are read.
describe('azureClientFromContainer', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  async function serve(status: number, headers: Record<string, string>, body = '') {
    const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (d) => { text += d; });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: text });
        res.writeHead(status, { 'content-length': String(Buffer.byteLength(body)), connection: 'close', etag: '"1"', ...headers });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/account/audit-log`;
    return { requests, client: azureClientFromContainer(new ContainerClient(url, new AnonymousCredential())) };
  }
  const failure = (code: string) =>
    [{ 'x-ms-error-code': code, 'content-type': 'application/xml' }, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>m</Message></Error>`] as const;
  const upload = { key: 'digests/a.json', body: '{"x":"é"}', contentType: 'application/json', retentionMode: 'locked', retainUntil: new Date('2026-03-31T00:00:00Z') } as const;

  it('uploads in one conditional request with the retention date and mode', async () => {
    const { client, requests } = await serve(201, {});
    await client.createIfAbsent(upload);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'PUT', body: upload.body });
    expect(requests[0].headers).toMatchObject({
      'if-none-match': '*',
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-blob-content-type': 'application/json',
      'x-ms-immutability-policy-until-date': 'Tue, 31 Mar 2026 00:00:00 GMT',
    });
    expect(String(requests[0].headers['x-ms-immutability-policy-mode']).toLowerCase()).toBe('locked');
  });

  it.each([[409, 'BlobAlreadyExists'], [412, 'ConditionNotMet']])('reads %s %s as "exists"', async (status, code) => {
    const { client } = await serve(status, ...failure(code));
    await expect(client.createIfAbsent(upload)).rejects.toBeInstanceOf(AzureBlobExistsError);
  });

  it.each([[409, 'BlobImmutableDueToPolicy'], [403, 'AuthorizationPermissionMismatch'], [404, 'ContainerNotFound']])('rethrows %s %s on upload', async (status, code) => {
    const { client } = await serve(status, ...failure(code));
    const err = await client.createIfAbsent(upload).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(AzureBlobExistsError);
    expect(err).toMatchObject({ statusCode: status });
  });

  it('returns the body and the retention of a stored blob', async () => {
    const until = { 'x-ms-immutability-policy-until-date': 'Tue, 31 Mar 2026 00:00:00 GMT' };
    const { client } = await serve(200, { ...until, 'x-ms-immutability-policy-mode': 'locked' }, upload.body);
    expect(await client.getBlob('a')).toEqual({ body: upload.body, retentionMode: 'locked' });
  });

  it('reports a blob without a retention policy as such', async () => {
    const { client } = await serve(200, {}, '{}');
    expect(await client.getBlob('a')).toEqual({ body: '{}', retentionMode: null });
  });

  it('reads only a missing blob as "not found"', async () => {
    const missing = await serve(404, ...failure('BlobNotFound'));
    expect(await missing.client.getBlob('a')).toBeNull();
    await new Promise((resolve) => server!.close(resolve));
    const noContainer = await serve(404, ...failure('ContainerNotFound'));
    await expect(noContainer.client.getBlob('a')).rejects.toMatchObject({ statusCode: 404 });
    await new Promise((resolve) => server!.close(resolve));
    const denied = await serve(403, ...failure('AuthorizationPermissionMismatch'));
    await expect(denied.client.getBlob('a')).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('createAzureImmutableBlobStorageFromEnv', () => {
  const env = { AUDIT_LOG_AZURE_CONTAINER: 'c', AUDIT_LOG_AZURE_ACCOUNT_URL: 'https://a.blob.core.windows.net/', AUDIT_LOG_AZURE_RETENTION_DAYS: '30' };

  it('builds a storage from complete settings without contacting Azure', async () => {
    await expect(createAzureImmutableBlobStorageFromEnv(env)).resolves.toBeInstanceOf(AzureImmutableBlobStorage);
  });

  it.each([
    [{ AUDIT_LOG_AZURE_ACCOUNT_URL: undefined }, /all required/],
    [{ AUDIT_LOG_AZURE_RETENTION_DAYS: '' }, /all required/],
    [{ AUDIT_LOG_AZURE_ACCOUNT_URL: 'http://a.blob.core.windows.net' }, /https:\/\//],
    [{ AUDIT_LOG_AZURE_RETENTION_DAYS: '36500' }, /from 1 to 3650/],
    [{ AUDIT_LOG_AZURE_RETENTION_DAYS: 'ten' }, /from 1 to 3650/],
    [{ AUDIT_LOG_AZURE_RETENTION_MODE: 'compliance' }, /"unlocked" or "locked"/],
  ])('refuses %j', async (change, error) => {
    await expect(createAzureImmutableBlobStorageFromEnv({ ...env, ...change })).rejects.toThrow(error);
  });
});
