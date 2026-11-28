import type { WagerBody } from './api';

export interface WagerMessage {
  messageId: string;
  type: string;
  occurredAt: string;
  data: WagerBody & { idempotencyKey: string };
}

export function wagerMessage(
  body: WagerBody,
  messageId: string = `msg-${Bun.randomUUIDv7()}`,
): WagerMessage {
  return {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: { ...body, idempotencyKey: `${body.providerId}:${body.externalTransactionId}` },
  };
}

export async function metricValue(
  baseUrl: string,
  name: string,
  labels: string = '',
): Promise<number> {
  const text = await (await fetch(`${baseUrl}/metrics`)).text();
  const line = text
    .split('\n')
    .find((candidate) => candidate.startsWith(`${name}${labels === '' ? ' ' : `{${labels}`}`));
  return line === undefined ? 0 : Number(line.split(' ').at(-1));
}
