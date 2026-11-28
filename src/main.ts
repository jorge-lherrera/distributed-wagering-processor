import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { type Env, loadEnv } from './config/env';

function loadEnvOrExit(): Env {
  try {
    return loadEnv();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return process.exit(1);
  }
}

async function bootstrap(): Promise<void> {
  const env = loadEnvOrExit();
  const app = await NestFactory.create(AppModule.register(env), { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  await app.listen(env.HTTP_PORT);
  logger.log(
    { port: env.HTTP_PORT, instanceId: env.INSTANCE_ID, workers: env.APP_WORKERS },
    'Application started',
    'Bootstrap',
  );
}

await bootstrap();
