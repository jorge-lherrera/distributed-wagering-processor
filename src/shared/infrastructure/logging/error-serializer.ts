const SAFE_FIELDS = ['code', 'sqlState', 'constraint', 'table', 'reason'] as const;
const MAX_CAUSE_DEPTH = 3;

export interface SerializedError {
  type: string;
  message: string;
  stack?: string;
  code?: string | number;
  sqlState?: string | number;
  constraint?: string | number;
  table?: string | number;
  reason?: string | number;
  cause?: SerializedError | string;
}

function serializeCause(cause: unknown, depth: number): SerializedError | string | undefined {
  if (depth > MAX_CAUSE_DEPTH) {
    return undefined;
  }
  if (cause instanceof Error) {
    return serializeError(cause, depth);
  }
  return typeof cause === 'string' ? cause : undefined;
}

function safeField(error: Error, field: string): string | number | undefined {
  const value: unknown = Reflect.get(error, field);
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

export function serializeError(error: Error, depth = 0): SerializedError {
  const serialized: SerializedError = { type: error.name, message: error.message };
  if (error.stack !== undefined) {
    serialized.stack = error.stack;
  }
  for (const field of SAFE_FIELDS) {
    const value = safeField(error, field);
    if (value !== undefined) {
      serialized[field] = value;
    }
  }
  const cause = serializeCause(error.cause, depth + 1);
  if (cause !== undefined) {
    serialized.cause = cause;
  }
  return serialized;
}

export function serializeLoggedError(value: unknown): unknown {
  return value instanceof Error ? serializeError(value) : value;
}
