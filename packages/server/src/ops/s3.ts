import { createHash, createHmac } from 'node:crypto';

export interface S3UploadTarget {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
}

export interface S3UploadOptions {
  target: S3UploadTarget;
  key: string;
  body: Buffer;
  contentType?: string;
  now?: Date;
  fetchFn?: typeof fetch;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encodeS3Path(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Вычисляет заголовки AWS Signature Version 4 и загружает объект в S3 / Cloudflare R2 / MinIO.
 */
export async function uploadToS3(opts: S3UploadOptions): Promise<{ url: string; etag: string | null }> {
  const { target } = opts;
  if (!target.endpoint || !target.bucket || !target.accessKey || !target.secretKey) {
    throw new Error('incomplete S3 configuration');
  }
  const region = target.region.trim() || 'us-east-1';
  const base = target.endpoint.replace(/\/+$/, '');
  const cleanPrefix = target.prefix.replace(/^\/+|\/+$/g, '');
  const cleanKey = opts.key.replace(/^\/+/, '');
  const fullKey = cleanPrefix ? `${cleanPrefix}/${cleanKey}` : cleanKey;

  const url = new URL(`${base}/${encodeS3Path(target.bucket)}/${encodeS3Path(fullKey)}`);
  const now = opts.now ?? new Date();
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = iso.slice(0, 8);
  const payloadHash = sha256Hex(opts.body);
  const contentType = opts.contentType ?? 'application/octet-stream';

  const signedHeadersMap: [string, string][] = [
    ['content-type', contentType],
    ['host', url.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', iso],
  ];
  const canonicalHeaders = signedHeadersMap.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = signedHeadersMap.map(([k]) => k).join(';');
  const canonicalRequest = ['PUT', url.pathname, url.searchParams.toString(), canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', iso, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${target.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${target.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const doFetch = opts.fetchFn ?? fetch;
  const res = await doFetch(url.toString(), {
    method: 'PUT',
    headers: {
      'content-type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': iso,
      authorization,
    },
    body: new Uint8Array(opts.body),
    redirect: 'manual',
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 PUT ${res.status}: ${text.slice(0, 200)}`);
  }
  return { url: url.toString(), etag: res.headers.get('etag') };
}
