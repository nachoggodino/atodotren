import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { URL } from 'node:url';

// Count PostgreSQL wire payload, not TCP segments or JSON estimates. The
// server protocol is framed from its first response (SSL is disabled locally).
function serverFrameCounter(totals) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let remaining = 0;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining > 0) {
        const take = Math.min(remaining, chunk.length - offset);
        remaining -= take;
        offset += take;
        continue;
      }
      const take = Math.min(5 - headerBytes, chunk.length - offset);
      chunk.copy(header, headerBytes, offset, offset + take);
      headerBytes += take;
      offset += take;
      if (headerBytes !== 5) continue;
      const length = header.readUInt32BE(1);
      assert.ok(length >= 4, 'Invalid PostgreSQL frame (use plaintext only)');
      totals.serverMessages += 1;
      if (header[0] === 68) { // DataRow ('D')
        totals.dataRows += 1;
        totals.dataRowBytes += length + 1;
      }
      remaining = length - 4;
      headerBytes = 0;
    }
  };
}

export async function createPostgresMeter(targetUrl) {
  const target = new URL(targetUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname), 'Benchmark database must be local');
  const upstreamHost = target.hostname;
  const upstreamPort = Number(target.port || 5432);
  const totals = { sentBytes: 0, receivedBytes: 0, dataRows: 0, dataRowBytes: 0, serverMessages: 0, connections: 0 };
  const sockets = new Set();
  const errors = [];
  const server = createServer((client) => {
    const upstream = createConnection({ host: upstreamHost, port: upstreamPort });
    totals.connections += 1;
    const countFrames = serverFrameCounter(totals);
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error', (error) => { errors.push(error.message); peer.destroy(); });
      socket.on('close', () => { sockets.delete(socket); peer.destroy(); });
    }
    client.on('data', (chunk) => { totals.sentBytes += chunk.length; });
    upstream.on('data', (chunk) => {
      totals.receivedBytes += chunk.length;
      try { countFrames(chunk); }
      catch (error) { errors.push(error.message); console.error('PostgreSQL metering frame error:', error.message); client.destroy(); upstream.destroy(); }
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  target.hostname = '127.0.0.1';
  target.port = String(address.port);
  target.searchParams.set('sslmode', 'disable');
  return {
    url: target.toString(),
    snapshot() {
      assert.deepEqual(errors, [], 'PostgreSQL metering proxy errors');
      return { ...totals };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export function difference(after, before) {
  return Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]]));
}
