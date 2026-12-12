import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress, constants } from 'node:zlib';
import type { ArchiveDescriptor } from './archive-store.js';
import { ArchiveIntegrityError } from './archive-store.js';

const BLOCK_BYTES = 512;
const PADDING = Buffer.alloc(BLOCK_BYTES);

type TarMember = { readonly name: string; readonly bytes: Buffer } |
  { readonly name: string; readonly path: string; readonly descriptor: ArchiveDescriptor };

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK_BYTES);
  // Names are deliberately limited to safe ASCII and the POSIX USTAR name field.
  if (!/^[a-z0-9./_-]{1,100}$/i.test(name) || name.startsWith('/') || name.split('/').includes('..')) {
    throw new Error('invalid archive member name');
  }
  header.write(name);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write('ustar\0' + '00', 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

export class InvalidLocalPayload extends ArchiveIntegrityError {
  constructor(readonly path: string) {
    super('Archive spool payload missing or inconsistent with metadata');
  }
}

export async function* verifiedFile(path: string, descriptor: ArchiveDescriptor, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const hash = createHash('sha256');
  let size = 0;
  const stream = createReadStream(path, signal ? { signal } : {});
  try {
    for await (const part of stream) {
      const chunk = part as Buffer;
      size += chunk.length;
      if (size > descriptor.size) throw new InvalidLocalPayload(path);
      hash.update(chunk);
      yield chunk;
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new InvalidLocalPayload(path);
    throw error;
  } finally {
    stream.destroy();
  }
  if (size !== descriptor.size || hash.digest('hex') !== descriptor.sha256) {
    throw new InvalidLocalPayload(path);
  }
}

async function* tar(members: readonly TarMember[], signal?: AbortSignal): AsyncGenerator<Buffer> {
  for (const member of members) {
    signal?.throwIfAborted();
    const size = 'bytes' in member ? member.bytes.length : member.descriptor.size;
    yield tarHeader(member.name, size);
    if ('bytes' in member) yield member.bytes;
    else yield* verifiedFile(member.path, member.descriptor, signal);
    const padding = (BLOCK_BYTES - (size % BLOCK_BYTES)) % BLOCK_BYTES;
    if (padding) yield PADDING.subarray(0, padding);
  }
  yield PADDING;
  yield PADDING;
}

export async function writeTarZstd(path: string, members: readonly TarMember[], signal?: AbortSignal): Promise<ArchiveDescriptor> {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(tar(members, signal), createZstdCompress({ params: {
    [constants.ZSTD_c_compressionLevel]: 3,
    [constants.ZSTD_c_windowLog]: 20,
  } }), async function* (input: AsyncIterable<Buffer>) {
    for await (const chunk of input) {
      size += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
  return { size, sha256: hash.digest('hex') };
}
