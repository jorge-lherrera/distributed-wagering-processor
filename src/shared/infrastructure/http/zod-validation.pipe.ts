import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';

export class RequestValidationError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super('Request validation failed');
    this.name = 'RequestValidationError';
  }
}

export class ZodValidationPipe<S extends z.ZodType> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new RequestValidationError(
        parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      );
    }
    return parsed.data;
  }
}
