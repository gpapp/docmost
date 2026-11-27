import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('mcp_page_meta')
    .ifNotExists()
    .addColumn('page_id', 'uuid', (col) =>
      col.primaryKey().references('pages.id').onDelete('cascade'),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('source_url', 'text')
    .addColumn('story_hash', 'text')
    .addColumn('story_date', 'text')
    .addColumn('batch_id', 'text')
    .addColumn('idempotency_key', 'text')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex('mcp_page_meta_workspace_id_idx')
    .ifNotExists()
    .on('mcp_page_meta')
    .column('workspace_id')
    .execute();

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_page_meta_workspace_source_url_idx
    ON mcp_page_meta (workspace_id, source_url)
    WHERE source_url IS NOT NULL
  `.execute(db);

  await db.schema
    .createIndex('mcp_page_meta_batch_id_idx')
    .ifNotExists()
    .on('mcp_page_meta')
    .columns(['workspace_id', 'batch_id'])
    .execute();

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_page_meta_workspace_story_hash_idx
    ON mcp_page_meta (workspace_id, story_hash)
    WHERE story_hash IS NOT NULL
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_page_meta_workspace_idempotency_key_idx
    ON mcp_page_meta (workspace_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `.execute(db);

  await db.schema
    .createTable('mcp_operations')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('tool', 'text', (col) => col.notNull())
    .addColumn('status', 'text', (col) => col.notNull())
    .addColumn('input', 'jsonb')
    .addColumn('result', 'jsonb')
    .addColumn('error', 'jsonb')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex('mcp_operations_workspace_id_idx')
    .ifNotExists()
    .on('mcp_operations')
    .column('workspace_id')
    .execute();

  await db.schema
    .createIndex('mcp_operations_status_idx')
    .ifNotExists()
    .on('mcp_operations')
    .columns(['workspace_id', 'status'])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('mcp_operations').ifExists().execute();
  await db.schema.dropTable('mcp_page_meta').ifExists().execute();
}
