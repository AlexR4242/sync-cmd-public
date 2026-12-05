import { describe, expect, it } from 'vitest';
import { uploadToS3 } from './s3.js';

describe('S3 / R2 SigV4 uploader', () => {
  it('формирует корректный AWS4-HMAC-SHA256 заголовок и путь bucket/prefix/key', async () => {
    let calledUrl = '';
    let headers: Record<string, string> = {};
    let bodyLen = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      calledUrl = String(input);
      headers = (init?.headers ?? {}) as Record<string, string>;
      bodyLen = (init?.body as Uint8Array).byteLength;
      return new Response('', { status: 200, headers: { etag: '"abc123"' } });
    };

    const res = await uploadToS3({
      target: {
        endpoint: 'https://r2.example.com/',
        region: 'auto',
        bucket: 'my-bucket',
        prefix: '/backups/prod/',
        accessKey: 'AKIAEXAMPLE',
        secretKey: 'super-secret-key',
      },
      key: 'backup-2026.scbk',
      body: Buffer.from('hello-backup'),
      now: new Date('2026-12-04T01:02:03Z'),
      fetchFn: fakeFetch,
    });

    expect(calledUrl).toBe('https://r2.example.com/my-bucket/backups/prod/backup-2026.scbk');
    expect(bodyLen).toBe(12);
    expect(headers['x-amz-date']).toBe('20261204T010203Z');
    expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261204\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(res.etag).toBe('"abc123"');
  });

  it('бросает понятную ошибку при HTTP 403', async () => {
    const fakeFetch: typeof fetch = async () => new Response('SignatureDoesNotMatch', { status: 403 });
    await expect(
      uploadToS3({
        target: {
          endpoint: 'https://s3.example.com',
          region: 'us-east-1',
          bucket: 'b',
          prefix: '',
          accessKey: 'k',
          secretKey: 's',
        },
        key: 'a.scbk',
        body: Buffer.from('x'),
        fetchFn: fakeFetch,
      }),
    ).rejects.toThrow('S3 PUT 403');
  });
});
