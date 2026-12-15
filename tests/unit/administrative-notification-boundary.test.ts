import assert from 'node:assert/strict';
import test from 'node:test';
import { executeMilestone5Cli } from '@atodotren/worker/m5-cli';

void test('Milestone 5 worker and report paths strip legacy Telegram delivery credentials', async () => {
  let transportNames: readonly string[] = ['unexpected'];
  const code = await executeMilestone5Cli(['test-notifications', '--confirm-send'], {
    environment: {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://worker:fake@postgres/atodotren', DATABASE_SSL_MODE: 'disable',
      TELEGRAM_BOT_TOKEN: 'legacy-fake-token', TELEGRAM_CHAT_ID: '999',
    },
    notificationTest: async (options) => {
      transportNames = options.transports.map((transport) => transport.name);
      return [
        { channel: 'telegram', configured: false, status: 'skipped' },
        { channel: 'smtp', configured: false, status: 'skipped' },
        { channel: 'heartbeat', configured: false, status: 'skipped' },
      ];
    },
    stdout: { write: () => true }, stderr: { write: () => true },
  });
  assert.equal(code, 0);
  assert.deepEqual(transportNames, []);

  let connectedUrl = '';
  const reportCode = await executeMilestone5Cli(['report', '--kind', 'pilot'], {
    environment: {
      NODE_ENV: 'test', REPORT_DATABASE_URL: 'postgresql://reporter:fake@postgres/atodotren',
      DATABASE_SSL_MODE: 'disable', TELEGRAM_BOT_TOKEN: 'legacy-token-without-a-chat-id',
    },
    connect: (config) => {
      connectedUrl = config.url;
      return Promise.resolve({
        pool: {
          query: (sql: string) => {
            if (sql.includes('report_feed_coverage')) return Promise.resolve({ rows: [{}] });
            if (sql.includes('report_database_size')) return Promise.resolve({ rows: [{}] });
            if (sql.includes('telegram_resource_sample')) return Promise.resolve({ rows: [] });
            throw new Error(`unexpected query: ${sql}`);
          },
        } as never,
        db: {} as never,
        close: () => Promise.resolve(),
      });
    },
    stdout: { write: () => true }, stderr: { write: () => true },
  });
  assert.equal(reportCode, 0);
  assert.equal(connectedUrl, 'postgresql://reporter:fake@postgres/atodotren');
});
