import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('mcp_tokens')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) =>
      col.primaryKey().defaultTo(sql`gen_uuid_v7()`),
    )
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('token_hash', 'text', (col) => col.notNull().unique())
    .addColumn('token_last_four', 'text', (col) => col.notNull())
    .addColumn('scopes', 'jsonb', (col) =>
      col.notNull().defaultTo(sql`'["read","write"]'::jsonb`),
    )
    .addColumn('creator_id', 'uuid', (col) =>
      col.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('expires_at', 'timestamptz')
    .addColumn('last_used_at', 'timestamptz')
    .addColumn('revoked_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn('deleted_at', 'timestamptz')
    .execute();

  await db.schema
    .createIndex('mcp_tokens_workspace_id_idx')
    .ifNotExists()
    .on('mcp_tokens')
    .column('workspace_id')
    .execute();

  await db.schema
    .createIndex('mcp_tokens_creator_id_idx')
    .ifNotExists()
    .on('mcp_tokens')
    .column('creator_id')
    .execute();

  await db.schema
    .createIndex('mcp_tokens_token_hash_idx')
    .ifNotExists()
    .on('mcp_tokens')
    .column('token_hash')
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('mcp_tokens').ifExists().execute();
}
