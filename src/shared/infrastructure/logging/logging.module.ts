import type { IncomingMessage, ServerResponse } from 'node:http';
import { type DynamicModule, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { Env } from '../../../config/env';
import { serializeLoggedError } from './error-serializer';

const CORRELATION_HEADER = 'x-correlation-id';
const MAX_CORRELATION_ID_LENGTH = 128;
const UNLOGGED_PATHS = new Set(['/health/live', '/health/ready', '/metrics']);

function resolveCorrelationId(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers[CORRELATION_HEADER];
  const correlationId =
    typeof incoming === 'string' &&
    incoming.length > 0 &&
    incoming.length <= MAX_CORRELATION_ID_LENGTH
      ? incoming
      : Bun.randomUUIDv7();
  res.setHeader('X-Correlation-Id', correlationId);
  return correlationId;
}

@Module({})
export class LoggingModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: env.LOG_LEVEL,
            genReqId: resolveCorrelationId,
            customAttributeKeys: { reqId: 'correlationId' },
            customProps: (req) => ({
              correlationId: (req as IncomingMessage & { id?: unknown }).id,
            }),
            autoLogging: { ignore: (req) => UNLOGGED_PATHS.has(req.url ?? '') },
            serializers: {
              err: serializeLoggedError,
              req: (req: { method?: string; url?: string }) => ({
                method: req.method,
                url: req.url,
              }),
              res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
            },
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body', 'res.body'],
              remove: true,
            },
          },
        }),
      ],
    };
  }
}
