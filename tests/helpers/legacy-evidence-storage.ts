import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';

/** Connect to a disposable, pre-0033 database and install the legacy text adapters. */
export async function connectLegacyEvidenceAdmin(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(await readFile(resolve('tests/helpers/legacy-evidence-storage.sql'), 'utf8'));
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}
