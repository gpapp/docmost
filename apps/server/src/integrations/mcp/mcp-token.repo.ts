import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { Selectable } from 'kysely';
import { DbInterface } from '../../database/types/db.interface';
import { KyselyDB, KyselyTransaction } from '../../database/types/kysely.types';
import { dbOrTx } from '../../database/utils';
import { executeWithCursorPagination } from '../../database/pagination/cursor-pagination';
import { PaginationOptions } from '../../database/pagination/pagination-options';

export type McpToken = Selectable<DbInterface['mcpTokens']>;

@Injectable()
export class McpTokenRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async insert(
    values: Omit<
      McpToken,
      | 'id'
      | 'lastUsedAt'
      | 'revokedAt'
      | 'createdAt'
      | 'updatedAt'
      | 'deletedAt'
    >,
    trx?: KyselyTransaction,
  ): Promise<McpToken> {
    return dbOrTx(this.db, trx)
      .insertInto('mcpTokens')
      .values(values)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async findByTokenHash(
    tokenHash: string,
    trx?: KyselyTransaction,
  ): Promise<McpToken | undefined> {
    return dbOrTx(this.db, trx)
      .selectFrom('mcpTokens')
      .selectAll()
      .where('tokenHash', '=', tokenHash)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async findById(
    id: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<McpToken | undefined> {
    return dbOrTx(this.db, trx)
      .selectFrom('mcpTokens')
      .selectAll()
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  async findForUser(
    workspaceId: string,
    creatorId: string,
    pagination: PaginationOptions,
  ) {
    return executeWithCursorPagination(
      dbOrTx(this.db, undefined)
        .selectFrom('mcpTokens')
        .select([
          'id',
          'name',
          'tokenLastFour',
          'scopes',
          'creatorId',
          'workspaceId',
          'expiresAt',
          'lastUsedAt',
          'revokedAt',
          'createdAt',
          'updatedAt',
        ])
        .where('workspaceId', '=', workspaceId)
        .where('creatorId', '=', creatorId)
        .where('deletedAt', 'is', null),
      {
        perPage: pagination.limit ?? 20,
        cursor: pagination.cursor,
        beforeCursor: pagination.beforeCursor,
        fields: [{ expression: 'id', direction: 'desc' }],
        parseCursor: (cursor) => ({ id: cursor.id }),
      },
    );
  }

  async touchLastUsed(
    id: string,
    lastUsedAt: Date,
    trx?: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('mcpTokens')
      .set({ lastUsedAt, updatedAt: new Date() })
      .where('id', '=', id)
      .execute();
  }

  async revoke(
    id: string,
    workspaceId: string,
    revokedAt: Date,
    trx?: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('mcpTokens')
      .set({ revokedAt, updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .execute();
  }
}
