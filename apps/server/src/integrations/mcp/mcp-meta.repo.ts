import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '../../database/types/kysely.types';
import { dbOrTx } from '../../database/utils';
import {
  InsertableMcpPageMeta,
  McpPageMeta,
} from '../../database/types/entity.types';

export interface McpPageIdentity {
  sourceUrl?: string | null;
  storyHash?: string | null;
  storyDate?: string | null;
  batchId?: string | null;
  idempotencyKey?: string | null;
}

@Injectable()
export class McpPageMetaRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  async findByPageId(
    pageId: string,
    trx?: KyselyTransaction,
  ): Promise<McpPageMeta | undefined> {
    return dbOrTx(this.db, trx)
      .selectFrom('mcpPageMeta')
      .selectAll()
      .where('pageId', '=', pageId)
      .executeTakeFirst();
  }

  async findManyByPageIds(
    pageIds: string[],
    trx?: KyselyTransaction,
  ): Promise<McpPageMeta[]> {
    if (pageIds.length === 0) return [];
    return dbOrTx(this.db, trx)
      .selectFrom('mcpPageMeta')
      .selectAll()
      .where('pageId', 'in', pageIds)
      .execute();
  }

  async findByStoryHash(
    workspaceId: string,
    storyHash: string,
  ): Promise<McpPageMeta | undefined> {
    return this.db
      .selectFrom('mcpPageMeta')
      .selectAll()
      .where('workspaceId', '=', workspaceId)
      .where('storyHash', '=', storyHash)
      .executeTakeFirst();
  }

  async findByIdempotencyKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<McpPageMeta | undefined> {
    return this.db
      .selectFrom('mcpPageMeta')
      .selectAll()
      .where('workspaceId', '=', workspaceId)
      .where('idempotencyKey', '=', idempotencyKey)
      .executeTakeFirst();
  }

  async findBySourceUrl(
    workspaceId: string,
    sourceUrl: string,
  ): Promise<McpPageMeta[]> {
    return this.db
      .selectFrom('mcpPageMeta')
      .selectAll()
      .where('workspaceId', '=', workspaceId)
      .where('sourceUrl', '=', sourceUrl)
      .execute();
  }

  async upsert(
    pageId: string,
    workspaceId: string,
    identity: McpPageIdentity,
    trx?: KyselyTransaction,
  ): Promise<McpPageMeta> {
    const values: InsertableMcpPageMeta = {
      pageId,
      workspaceId,
      sourceUrl: identity.sourceUrl ?? null,
      storyHash: identity.storyHash ?? null,
      storyDate: identity.storyDate ?? null,
      batchId: identity.batchId ?? null,
      idempotencyKey: identity.idempotencyKey ?? null,
      updatedAt: new Date(),
    };

    return dbOrTx(this.db, trx)
      .insertInto('mcpPageMeta')
      .values(values)
      .onConflict((oc) =>
        oc.column('pageId').doUpdateSet({
          sourceUrl: values.sourceUrl,
          storyHash: values.storyHash,
          storyDate: values.storyDate,
          batchId: values.batchId,
          idempotencyKey: values.idempotencyKey,
          updatedAt: new Date(),
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async update(
    pageId: string,
    identity: McpPageIdentity,
    trx?: KyselyTransaction,
  ): Promise<void> {
    await dbOrTx(this.db, trx)
      .updateTable('mcpPageMeta')
      .set({
        ...(identity.sourceUrl !== undefined
          ? { sourceUrl: identity.sourceUrl }
          : {}),
        ...(identity.storyHash !== undefined
          ? { storyHash: identity.storyHash }
          : {}),
        ...(identity.storyDate !== undefined
          ? { storyDate: identity.storyDate }
          : {}),
        ...(identity.batchId !== undefined ? { batchId: identity.batchId } : {}),
        ...(identity.idempotencyKey !== undefined
          ? { idempotencyKey: identity.idempotencyKey }
          : {}),
        updatedAt: new Date(),
      })
      .where('pageId', '=', pageId)
      .execute();
  }
}
