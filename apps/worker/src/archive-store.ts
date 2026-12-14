import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { GetObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';

export interface ArchiveDescriptor {
  readonly size: number;
  readonly sha256: string;
}

export interface ArchiveStore {
  putIfAbsent(key: string, path: string, descriptor: ArchiveDescriptor, signal?: AbortSignal): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
}

export class ArchiveIntegrityError extends Error {}

export function createS3ArchiveStore(client: S3Client, bucket: string): ArchiveStore {
  return {
    async putIfAbsent(key, path, descriptor, signal) {
      const body = createReadStream(path);
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: descriptor.size,
          ContentType: key.endsWith('.zip') ? 'application/zip' : key.endsWith('.json') ? 'application/json' :
            key.endsWith('.parquet') ? 'application/vnd.apache.parquet' : 'application/zstd',
          IfNoneMatch: '*',
          Metadata: { sha256: descriptor.sha256 },
        }), signal ? { abortSignal: signal } : undefined);
      } catch (error) {
        // Both existing objects and R2 bucket-lock conflicts require GET verification.
        if (!(error instanceof S3ServiceException && [409, 412].includes(error.$metadata.httpStatusCode ?? 0))) throw error;
      } finally {
        body.destroy();
      }
    },
    async get(key, signal) {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), signal ? { abortSignal: signal } : undefined);
      if (!response.Body) throw new Error('archive object response has no body');
      return response.Body as AsyncIterable<Uint8Array>;
    },
  };
}

export function createR2ArchiveStore(env: NodeJS.ProcessEnv): ArchiveStore {
  // Only Cloudflare's S3 API, never an arbitrary endpoint or a public bucket URL.
  const endpoint = env.ARCHIVE_R2_ENDPOINT;
  const bucket = env.ARCHIVE_R2_BUCKET;
  if (!endpoint || !/^https:\/\/[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/.test(endpoint)) {
    throw new Error('ARCHIVE_R2_ENDPOINT must be a Cloudflare R2 HTTPS endpoint');
  }
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('ARCHIVE_R2_BUCKET is invalid');
  const accessKeyId = env.ARCHIVE_R2_ACCESS_KEY_ID;
  const secretAccessKey = env.ARCHIVE_R2_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error('archive R2 credentials are required');
  return createS3ArchiveStore(new S3Client({
    region: 'auto', endpoint, credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  }), bucket);
}

export async function publishArchiveObject(store: ArchiveStore, key: string, path: string, descriptor: ArchiveDescriptor, signal?: AbortSignal): Promise<void> {
  await store.putIfAbsent(key, path, descriptor, signal);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of await store.get(key, signal)) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > descriptor.size) throw new ArchiveIntegrityError('archive object is larger than expected');
    hash.update(chunk);
  }
  if (size !== descriptor.size || hash.digest('hex') !== descriptor.sha256) {
    throw new ArchiveIntegrityError('archive object does not match local bytes');
  }
}
