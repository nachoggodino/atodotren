import nodemailer from 'nodemailer';

export interface AlertMessage {
  readonly incidentKey: string;
  readonly title: string;
  readonly body: string;
  readonly recovery: boolean;
}

export interface AlertTransport {
  readonly name: string;
  send(message: AlertMessage): Promise<void>;
}

export function createSmtpTransport(config: {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user?: string;
  readonly password?: string;
  readonly from: string;
  readonly to: string;
}): AlertTransport {
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    ...(config.user === undefined || config.password === undefined ? {} : {
      auth: { user: config.user, pass: config.password },
    }),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return {
    name: 'smtp',
    async send(message): Promise<void> {
      await transporter.sendMail({
        from: config.from,
        to: config.to,
        subject: `[Atodotren] ${message.title}`,
        text: message.body,
      });
    },
  };
}

export interface NotificationChannelResult {
  readonly channel: 'telegram' | 'smtp' | 'heartbeat';
  readonly status: 'delivered' | 'failed' | 'skipped';
  readonly configured: boolean;
}

export async function testNotificationChannels(options: {
  readonly transports: readonly AlertTransport[];
  readonly heartbeatUrl?: string;
  readonly fetchImplementation?: typeof fetch;
}): Promise<readonly NotificationChannelResult[]> {
  const message: AlertMessage = {
    incidentKey: 'manual.notification-test',
    title: '[TEST] Atodotren operational notification',
    body: 'This is an explicit delivery test. It is not a real operational incident.',
    recovery: false,
  };
  const transportByName = new Map(options.transports.map((transport) => [transport.name, transport]));
  const results: NotificationChannelResult[] = [];
  for (const channel of ['telegram', 'smtp'] as const) {
    const transport = transportByName.get(channel);
    if (transport === undefined) {
      results.push({ channel, configured: false, status: 'skipped' });
      continue;
    }
    try {
      await transport.send(message);
      results.push({ channel, configured: true, status: 'delivered' });
    } catch {
      results.push({ channel, configured: true, status: 'failed' });
    }
  }
  if (options.heartbeatUrl === undefined) {
    results.push({ channel: 'heartbeat', configured: false, status: 'skipped' });
  } else {
    try {
      await emitHeartbeat(options.heartbeatUrl, options.fetchImplementation);
      results.push({ channel: 'heartbeat', configured: true, status: 'delivered' });
    } catch {
      results.push({ channel: 'heartbeat', configured: true, status: 'failed' });
    }
  }
  return results;
}

export async function emitHeartbeat(url: string, fetchImplementation: typeof fetch = fetch): Promise<void> {
  const response = await fetchImplementation(url, { method: 'GET', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Heartbeat returned HTTP ${response.status}`);
}
