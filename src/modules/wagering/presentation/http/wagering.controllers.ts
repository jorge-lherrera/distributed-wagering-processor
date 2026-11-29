import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { InvalidRequestError } from '../../../../shared/application/errors';
import { Money } from '../../../../shared/domain/money';
import { ZodValidationPipe } from '../../../../shared/infrastructure/http/zod-validation.pipe';
import { OpenWalletUseCase } from '../../application/commands/open-wallet.use-case';
import { ProcessWagerTransactionUseCase } from '../../application/commands/process-wager-transaction.use-case';
import { TransactionQueries } from '../../application/queries/transaction.queries';
import {
  LEDGER_PAGE_DEFAULT,
  LEDGER_PAGE_MAX,
  type LedgerPageView,
  type ReconciliationView,
  WalletQueries,
} from '../../application/queries/wallet.queries';
import type { TransactionResult, TransactionView, WalletView } from '../../application/views';
import { WagerTransactionStatus } from '../../domain/transaction/wager-transaction-kind';
import { toWagerTransactionInput } from '../wager-input.mapper';
import {
  IDEMPOTENCY_KEY_MAX,
  idempotencyKeySchema,
  identifierSchema,
  moneySchema,
  uuidSchema,
  type WagerTransactionData,
  wagerTransactionDataSchema,
} from '../wagering.contracts';

const uuidPipe = new ParseUUIDPipe();

const openWalletSchema = z.strictObject({
  playerId: uuidSchema,
  initialBalance: moneySchema,
});

const emptyAsMissing = (value: unknown): unknown => (value === '' ? undefined : value);

const ledgerQuerySchema = z.strictObject({
  cursor: z.preprocess(emptyAsMissing, z.string().min(1).max(256).optional()),
  limit: z.preprocess(
    emptyAsMissing,
    z.coerce.number().int().min(1).max(LEDGER_PAGE_MAX).default(LEDGER_PAGE_DEFAULT),
  ),
});

const STATUS_BY_RESULT: Readonly<Record<WagerTransactionStatus, number>> = {
  [WagerTransactionStatus.Processed]: HttpStatus.CREATED,
  [WagerTransactionStatus.PendingReference]: HttpStatus.ACCEPTED,
  [WagerTransactionStatus.Pending]: HttpStatus.ACCEPTED,
  [WagerTransactionStatus.Rejected]: HttpStatus.UNPROCESSABLE_ENTITY,
  [WagerTransactionStatus.Failed]: HttpStatus.UNPROCESSABLE_ENTITY,
};

function correlationIdOf(request: Request & { id?: unknown }): string {
  return typeof request.id === 'string' ? request.id : Bun.randomUUIDv7();
}

@Controller('wallets')
export class WalletsController {
  constructor(
    private readonly openWallet: OpenWalletUseCase,
    private readonly queries: WalletQueries,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body(new ZodValidationPipe(openWalletSchema)) body: z.infer<typeof openWalletSchema>,
    @Req() request: Request,
  ): Promise<Pick<WalletView, 'id' | 'playerId' | 'balance' | 'version'>> {
    const wallet = await this.openWallet.execute({
      playerId: body.playerId,
      initialBalance: Money.from(body.initialBalance),
      correlationId: correlationIdOf(request),
    });
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance,
      version: wallet.version,
    };
  }

  @Get(':walletId')
  get(@Param('walletId', uuidPipe) walletId: string): Promise<WalletView> {
    return this.queries.getWallet(walletId);
  }

  @Get(':walletId/ledger')
  ledger(
    @Param('walletId', uuidPipe) walletId: string,
    @Query(new ZodValidationPipe(ledgerQuerySchema)) query: z.infer<typeof ledgerQuerySchema>,
  ): Promise<LedgerPageView> {
    return this.queries.getLedger(walletId, query.cursor, query.limit);
  }

  @Post(':walletId/reconciliation')
  @HttpCode(HttpStatus.OK)
  reconcile(@Param('walletId', uuidPipe) walletId: string): Promise<ReconciliationView> {
    return this.queries.reconcile(walletId);
  }
}

@Controller('wagering/transactions')
export class WageringTransactionsController {
  constructor(
    private readonly processTransaction: ProcessWagerTransactionUseCase,
    private readonly queries: TransactionQueries,
  ) {}

  @Post()
  async submit(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(wagerTransactionDataSchema)) body: WagerTransactionData,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TransactionResult> {
    const key = idempotencyKeySchema.safeParse(idempotencyKey);
    if (!key.success) {
      throw new InvalidRequestError(
        'IDEMPOTENCY_KEY_REQUIRED',
        `Idempotency-Key header is required (1-${IDEMPOTENCY_KEY_MAX} characters)`,
      );
    }
    const correlationId = correlationIdOf(request);
    const outcome = await this.processTransaction.execute({
      ...toWagerTransactionInput(body),
      idempotencyKey: key.data,
      correlationId,
      causationId: undefined,
      channel: 'http',
      inbox: undefined,
    });
    if (outcome.type !== 'result') {
      throw new Error('HTTP submissions never go through the inbox');
    }
    response.status(STATUS_BY_RESULT[outcome.result.status]);
    if (outcome.result.idempotentReplay) {
      response.setHeader('Idempotent-Replayed', 'true');
    }
    return outcome.result;
  }

  @Get(':transactionId')
  get(@Param('transactionId', uuidPipe) transactionId: string): Promise<TransactionView> {
    return this.queries.getById(transactionId);
  }
}

@Controller('providers')
export class ProvidersController {
  constructor(private readonly queries: TransactionQueries) {}

  @Get(':providerId/wagering/transactions/:externalTransactionId')
  get(
    @Param('providerId', new ZodValidationPipe(identifierSchema)) providerId: string,
    @Param('externalTransactionId', new ZodValidationPipe(identifierSchema))
    externalTransactionId: string,
  ): Promise<TransactionView> {
    return this.queries.getByExternalId(providerId, externalTransactionId);
  }
}
