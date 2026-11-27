import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '../../database/types/kysely.types';
import { dbOrTx } from '../../database/utils';
import { McpOperation } from '../../database/types/entity.types';

export type McpOperationStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'rolled_back';

@Injectable()
export class McpOperationRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async create(
    workspaceId: string,
    tool: string,
    input: unknown,
    trx?: KyselyTransaction,
  ): Promise<McpOperation> {
    return dbOrTx(this.db, trx)
      .insertInto('mcpOperations')
      .values({
        workspaceId,
        tool,
        status: 'running',
        input: input as any,
        result: null,
        error: null,
        updatedAt: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async complete(
    operationId: string,
    result: unknown,
    trx?: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('mcpOperations')
      .set({
        status: 'completed',
        result: result as any,
        error: null,
        updatedAt: new Date(),
      })
      .where('id', '=', operationId)
      .execute();
  }

  async fail(
    operationId: string,
    error: unknown,
    status: McpOperationStatus = 'failed',
    trx?: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('mcpOperations')
      .set({
        status,
        error: error as any,
        updatedAt: new Date(),
      })
      .where('id', '=', operationId)
      .execute();
  }

  async findById(
    operationId: string,
    workspaceId: string,
  ): Promise<McpOperation | undefined> {
    return this.db
      .selectFrom('mcpOperations')
      .selectAll()
      .where('id', '=', operationId)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();
  }
}
