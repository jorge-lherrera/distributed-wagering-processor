import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  TransientInfrastructureError,
  UniqueConstraintViolationError,
} from '../../application/errors';
import { DomainValidationError } from '../../domain/domain-error';
import { RequestValidationError } from './zod-validation.pipe';

const RETRY_AFTER_SECONDS = '1';
const HEALTH_PATH = '/health/';

interface Problem {
  status: number;
  code: string;
  title: string;
  detail: string;
  errors?: unknown;
}

const STATUS_CODES: ReadonlyMap<number, string> = new Map([
  [400, 'INVALID_PAYLOAD'],
  [401, 'UNAUTHENTICATED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
]);
const INTERNAL_ERROR = 500;
const SERVICE_UNAVAILABLE = 503;

function isBodyParseError(exception: unknown): exception is { status: number; message: string } {
  return (
    typeof exception === 'object' &&
    exception !== null &&
    'type' in exception &&
    exception.type === 'entity.parse.failed'
  );
}

function requestProblem(exception: unknown): Problem | undefined {
  if (exception instanceof RequestValidationError) {
    return {
      status: HttpStatus.BAD_REQUEST,
      code: 'INVALID_PAYLOAD',
      title: 'Invalid payload',
      detail: 'The request does not match the contract',
      errors: exception.issues,
    };
  }
  if (exception instanceof InvalidRequestError) {
    return {
      status: 400,
      code: exception.code,
      title: 'Invalid request',
      detail: exception.message,
    };
  }
  if (exception instanceof DomainValidationError) {
    return {
      status: 400,
      code: 'INVALID_PAYLOAD',
      title: 'Invalid payload',
      detail: exception.message,
    };
  }
  return undefined;
}

function applicationProblem(exception: unknown): Problem | undefined {
  if (exception instanceof NotFoundError) {
    return { status: 404, code: exception.code, title: 'Not found', detail: exception.message };
  }
  if (exception instanceof ConflictError) {
    return { status: 409, code: exception.code, title: 'Conflict', detail: exception.message };
  }
  if (exception instanceof UniqueConstraintViolationError) {
    return {
      status: 409,
      code: 'CONFLICT',
      title: 'Conflict',
      detail: 'The request conflicts with a resource created concurrently',
    };
  }
  if (exception instanceof TransientInfrastructureError) {
    return {
      status: 503,
      code: exception.code,
      title: 'Service temporarily unavailable',
      detail: 'A dependency is temporarily unavailable; retry with the same Idempotency-Key',
    };
  }
  return undefined;
}

function frameworkProblem(exception: unknown): Problem | undefined {
  if (isBodyParseError(exception)) {
    return {
      status: 400,
      code: 'INVALID_PAYLOAD',
      title: 'Invalid payload',
      detail: 'Malformed JSON body',
    };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    return {
      status,
      code: STATUS_CODES.get(status) ?? 'HTTP_ERROR',
      title: HttpStatus[status] ?? 'HTTP error',
      detail: exception.message,
    };
  }
  return undefined;
}

const INTERNAL_PROBLEM: Problem = {
  status: 500,
  code: 'INTERNAL_ERROR',
  title: 'Internal error',
  detail: 'Unexpected error',
};

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemDetails');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request & { id?: unknown }>();
    const response = http.getResponse<Response>();
    if (exception instanceof HttpException && request.path.startsWith(HEALTH_PATH)) {
      response.status(exception.getStatus()).json(exception.getResponse());
      return;
    }
    const problem = this.toProblem(exception);
    if (problem.status === INTERNAL_ERROR) {
      this.logger.error(
        { err: exception instanceof Error ? exception : undefined, path: request.path },
        'Unhandled error',
      );
    }
    if (problem.status === SERVICE_UNAVAILABLE) {
      response.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      this.logger.warn(
        {
          reason: exception instanceof TransientInfrastructureError ? exception.reason : undefined,
        },
        'Transient infrastructure failure',
      );
    }
    response
      .status(problem.status)
      .type('application/problem+json')
      .json({
        type: `urn:problem:wagering:${problem.code.toLowerCase().replaceAll('_', '-')}`,
        title: problem.title,
        status: problem.status,
        detail: problem.detail,
        code: problem.code,
        instance: request.originalUrl,
        correlationId: typeof request.id === 'string' ? request.id : undefined,
        ...(problem.errors === undefined ? {} : { errors: problem.errors }),
      });
  }

  private toProblem(exception: unknown): Problem {
    return (
      requestProblem(exception) ??
      applicationProblem(exception) ??
      frameworkProblem(exception) ??
      INTERNAL_PROBLEM
    );
  }
}
