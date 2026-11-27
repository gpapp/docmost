import { Kysely, sql } from 'kysely';

/**
 * sourceUrl is part of the page identity used by create_page for duplicate
 * detection. A plain index allowed two pages in the same workspace to claim
 * the same URL, so make the (workspace_id, source_url) index unique.
 */
export async function up(db: Kysely<any>): Promise<void> {
  // Keep the newest row for each URL; older duplicates lose their identity
  // link instead of blocking the unique index.
  await sql`
    UPDATE mcp_page_meta AS m
    SET source_url = NULL
    WHERE m.source_url IS NOT NULL
      AND m.ctid NOT IN (
        SELECT DISTINCT ON (workspace_id, source_url) ctid
        FROM mcp_page_meta
        WHERE source_url IS NOT NULL
        ORDER BY workspace_id, source_url, updated_at DESC
      )
  `.execute(db);

  await db.schema
    .dropIndex('mcp_page_meta_source_url_idx')
    .ifExists()
    .execute();

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_page_meta_workspace_source_url_idx
    ON mcp_page_meta (workspace_id, source_url)
    WHERE source_url IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .dropIndex('mcp_page_meta_workspace_source_url_idx')
    .ifExists()
    .execute();

  await db.schema
    .createIndex('mcp_page_meta_source_url_idx')
    .ifNotExists()
    .on('mcp_page_meta')
    .columns(['workspace_id', 'source_url'])
    .execute();
}
