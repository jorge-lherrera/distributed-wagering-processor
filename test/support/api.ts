export interface MoneyBody {
  amount: string;
  currency: string;
}

export interface WagerBody {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyBody;
  referenceExternalTransactionId?: string;
}

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  body: T;
}

export const brl = (amount: string): MoneyBody => ({ amount, currency: 'BRL' });

export function newId(): string {
  return Bun.randomUUIDv7();
}

export async function request<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse<T>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (text.length === 0 ? {} : JSON.parse(text)) as T,
  };
}

export async function openWallet(
  baseUrl: string,
  amount: string,
  playerId: string = newId(),
  currency = 'BRL',
): Promise<{ walletId: string; playerId: string }> {
  const response = await request<{ id: string }>(baseUrl, 'POST', '/wallets', {
    playerId,
    initialBalance: { amount, currency },
  });
  if (response.status !== 201) {
    throw new Error(`wallet creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return { walletId: response.body.id, playerId };
}

export function wager(
  wallet: { walletId: string; playerId: string },
  kind: string,
  amount: string,
  overrides: Partial<WagerBody> = {},
): WagerBody {
  return {
    providerId: 'provider-a',
    externalTransactionId: `tx-${newId()}`,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: brl(amount),
    ...overrides,
  };
}

export function submit(
  baseUrl: string,
  body: WagerBody,
  idempotencyKey: string = `${body.providerId}:${body.externalTransactionId}`,
): Promise<ApiResponse> {
  return request(baseUrl, 'POST', '/wagering/transactions', body, {
    'Idempotency-Key': idempotencyKey,
  });
}

export async function eventually<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 20_000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!accept(last) && Date.now() <= deadline) {
    await Bun.sleep(intervalMs);
    last = await probe();
  }
  if (!accept(last)) {
    throw new Error(`condition not met in ${timeoutMs} ms; last value: ${JSON.stringify(last)}`);
  }
  return last;
}
