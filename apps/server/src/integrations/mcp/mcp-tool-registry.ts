import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { SqlBool, sql } from 'kysely';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { McpTokenScope } from './mcp-token.service';
import { SearchService } from '../../core/search/search.service';
import { SearchDTO } from '../../core/search/dto/search.dto';
import { PageService } from '../../core/page/services/page.service';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { PageRepo } from '../../database/repos/page/page.repo';
import { SpaceRepo } from '../../database/repos/space/space.repo';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../../core/casl/interfaces/space-ability.type';
import { SpaceMemberService } from '../../core/space/services/space-member.service';
import { PaginationOptions } from '../../database/pagination/pagination-options';
import { CreatePageDto } from '../../core/page/dto/create-page.dto';
import { ContentOperation } from '../../core/page/dto/update-page.dto';
import { MovePageDto } from '../../core/page/dto/move-page.dto';
import { Page, User } from '../../database/types/entity.types';
import { KyselyDB } from '../../database/types/kysely.types';
import { executeTx } from '../../database/utils';
import { EnvironmentService } from '../environment/environment.service';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';
import { prosemirrorToMarkdown } from './mcp-page-markdown';
import { McpPageIdentity, McpPageMetaRepo } from './mcp-meta.repo';
import { McpOperationRepo } from './mcp-operation.repo';
import {
  McpToolError,
  invalidTableSchema,
  pageNotFound,
  revisionConflict,
} from './mcp-errors';
import {
  pagePublicUrl,
  pageRevision,
  PageRevision,
} from './mcp-revision';
import {
  BACKLOG_COLUMNS,
  TableCellValue,
  TableKind,
  TableRowValue,
  TOPIC_COLUMNS,
  assertTableSchema,
  buildTable,
  candidateRowKeys,
  explicitRowKey,
  findFirstTable,
  mergeRows,
  readTable,
  replaceFirstTable,
  rowKey,
} from './mcp-tables';

export interface McpToolDefinition {
  name: string;
  description: string;
  scope: McpTokenScope;
  inputSchema: Record<string, unknown>;
}

export interface McpCallContext {
  request: any;
  scopes: McpTokenScope[];
}

type PageMetadata = Page & {
  hasChildren?: boolean;
  creator?: Record<string, unknown> | null;
  lastUpdatedBy?: Record<string, unknown> | null;
  space?: Record<string, unknown> | null;
  revision?: string;
  contentHash?: string;
};

const pageSummaryProperties = {
  createdAt: { type: 'string' },
  revision: { type: 'string' },
  contentHash: { type: 'string' },
  sourceUrl: { type: ['string', 'null'] },
  storyHash: { type: ['string', 'null'] },
};

const expectedRevisionProperty = {
  type: 'string',
  description:
    'Optional optimistic concurrency token returned by a previous read.',
};

const expectedRevisionsProperty = {
  type: 'object',
  description:
    'Map of pageId to revision token. Every page that will be written should be included.',
  additionalProperties: { type: 'string' },
};

const tableRowProperties = {
  key: { type: 'string' },
  date: { type: 'string' },
  title: { type: 'string' },
  topic: { type: 'string' },
  decision: { type: 'string' },
  reason: { type: 'string' },
  pageId: { type: 'string' },
  url: { type: 'string' },
  sourceUrl: { type: 'string' },
  sourceLabel: { type: 'string' },
};

const tableRowSchema = {
  type: 'object',
  properties: tableRowProperties,
  additionalProperties: false,
};

const removeRowSchema = {
  type: ['string', 'object'],
  properties: tableRowProperties,
  additionalProperties: false,
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'list_spaces',
    description: 'List spaces available to the authenticated user in the current workspace.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
        query: { type: 'string' },
        status: { type: 'string', enum: ['active', 'archived', 'all'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_pages',
    description: 'Search pages as markdown-capable results in the authenticated workspace.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        spaceId: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 100 },
        offset: { type: 'number', minimum: 0 },
        titleOnly: { type: 'boolean' },
        includeArchived: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_page',
    description:
      'Read page content. format="markdown" (default) supports partial slices; format="prosemirror" returns the full stored ProseMirror JSON. Returns revision and contentHash.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        format: {
          type: 'string',
          enum: ['markdown', 'prosemirror'],
          default: 'markdown',
        },
        start: { type: 'number', minimum: 0 },
        end: { type: 'number', minimum: 0 },
        offset: { type: 'number', minimum: 0 },
        limit: { type: 'number', minimum: 0 },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_page',
    description:
      'Write page content. format="markdown" (default) supports replace/append/prepend and partial ranges; format="prosemirror" replaces the full ProseMirror doc. Pass expectedRevision to prevent silent overwrites.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        format: {
          type: 'string',
          enum: ['markdown', 'prosemirror'],
          default: 'markdown',
        },
        content: {
          type: ['string', 'object'],
          description:
            'Markdown text by default; a ProseMirror doc object when format="prosemirror".',
        },
        operation: { type: 'string', enum: ['replace', 'append', 'prepend'] },
        start: { type: 'number', minimum: 0 },
        end: { type: 'number', minimum: 0 },
        offset: { type: 'number', minimum: 0 },
        length: { type: 'number', minimum: 0 },
        expectedRevision: expectedRevisionProperty,
      },
      required: ['pageId', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_page',
    description:
      'Create a page with markdown content. Supports idempotencyKey and story identity for duplicate-safe imports.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        parentPageId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        idempotencyKey: { type: 'string' },
        identity: {
          type: 'object',
          properties: {
            sourceUrl: { type: 'string' },
            storyHash: { type: 'string' },
            storyDate: { type: 'string' },
            batchId: { type: 'string' },
            idempotencyKey: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      required: ['spaceId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_child_pages',
    description:
      'List direct child pages, ordered by position. Pass pageId=null plus spaceId to list space roots.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: ['string', 'null'] },
        spaceId: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_page_metadata',
    description:
      'Get page metadata, revision, identity, breadcrumbs, and immediate previous/next siblings.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { pageId: { type: 'string' } },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_page',
    description:
      'Move or reorder a page within its space. Omit parentPageId to keep the current parent.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        parentPageId: { type: ['string', 'null'] },
        beforePageId: { type: 'string' },
        afterPageId: { type: 'string' },
        position: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_pages_by_identity',
    description:
      'Find pages by stored story identity (source URL, story hash, or title).',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        sourceUrl: { type: 'string' },
        storyHash: { type: 'string' },
        title: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 100 },
      },
      required: ['spaceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_page_identities',
    description:
      'List stored story identities in a space or under a root page.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        rootPageId: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 200 },
      },
      required: ['spaceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_page_tree',
    description:
      'Return a recursive, permission-filtered page tree with revisions and optional identities.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        rootPageId: { type: 'string' },
        includeIdentity: { type: 'boolean' },
        maxDepth: { type: 'number', minimum: 0, maximum: 100 },
        limit: { type: 'number', minimum: 1, maximum: 500 },
      },
      required: ['spaceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'reorder_children',
    description:
      'Normalize the positions of all direct children of a page to unique fractional keys.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        parentPageId: { type: ['string', 'null'] },
        spaceId: { type: 'string' },
        orderedPageIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
        },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
      },
      required: ['orderedPageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'rename_page',
    description: 'Rename a page.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        title: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
      },
      required: ['pageId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_backlog_table',
    description:
      'Atomically upsert/remove/sort rows of the first backlog table (Dátum | Téma | Döntés | Miért / ZO szög).',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
        upserts: { type: 'array', items: tableRowSchema },
        remove: { type: 'array', items: removeRowSchema },
        sort: { type: 'string', enum: ['date_asc', 'date_desc', 'none'] },
      },
      required: ['pageId', 'upserts'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_topic_table',
    description:
      'Atomically upsert/remove/sort rows of the first topic table (Dátum | Cím | Döntés | Miért / ZO szög | Forrás).',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
        upserts: { type: 'array', items: tableRowSchema },
        remove: { type: 'array', items: removeRowSchema },
        sort: { type: 'string', enum: ['date_asc', 'date_desc', 'none'] },
      },
      required: ['pageId', 'upserts'],
      additionalProperties: false,
    },
  },
  {
    name: 'group_pages',
    description:
      'Move selected pages under a topic, update the topic table, and mark the backlog rows as grouped.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        backlogPageId: { type: 'string' },
        pageIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        topicPageId: { type: 'string' },
        topicTitle: { type: 'string' },
        parentPageId: { type: ['string', 'null'] },
        topicRows: { type: 'array', items: tableRowSchema },
        markBacklog: { type: 'boolean' },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
        batchId: { type: 'string' },
        idempotencyKey: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
      required: ['backlogPageId', 'pageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_published_to_topic',
    description:
      'Add one published page to a topic table and optionally move it under the topic.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        topicPageId: { type: 'string' },
        pageId: { type: 'string' },
        row: tableRowSchema,
        moveUnderTopic: { type: 'boolean' },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
        backlogPageId: { type: 'string' },
        backlogDecision: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
      required: ['topicPageId', 'pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'prune_pages',
    description:
      'Move selected pages under a prune destination and optionally add them to its table.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        destinationPageId: { type: 'string' },
        pageIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        rows: { type: 'array', items: tableRowSchema },
        decision: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
        backlogPageId: { type: 'string' },
        backlogDecision: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
      required: ['destinationPageId', 'pageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'plan_grouping',
    description:
      'Dry-run variant of group_pages. Returns the would-be moves and table changes.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        backlogPageId: { type: 'string' },
        pageIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        topicPageId: { type: 'string' },
        topicTitle: { type: 'string' },
        parentPageId: { type: ['string', 'null'] },
        topicRows: { type: 'array', items: tableRowSchema },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
      },
      required: ['backlogPageId', 'pageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'plan_prune',
    description:
      'Dry-run variant of prune_pages. Returns the would-be moves and table changes.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        destinationPageId: { type: 'string' },
        pageIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        rows: { type: 'array', items: tableRowSchema },
        decision: { type: 'string' },
        expectedRevision: expectedRevisionProperty,
        expectedRevisions: expectedRevisionsProperty,
      },
      required: ['destinationPageId', 'pageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_operation',
    description: 'Read the status and result of a batch operation.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { operationId: { type: 'string' } },
      required: ['operationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_operation',
    description:
      'Resume a failed or partially applied group/prune/table operation.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: { operationId: { type: 'string' } },
      required: ['operationId'],
      additionalProperties: false,
    },
  },
];

@Injectable()
export class McpToolRegistry {
  constructor(
    private readonly searchService: SearchService,
    private readonly pageService: PageService,
    private readonly pageAccessService: PageAccessService,
    private readonly pageRepo: PageRepo,
    private readonly spaceAbilityFactory: SpaceAbilityFactory,
    private readonly spaceMemberService: SpaceMemberService,
    private readonly environmentService: EnvironmentService,
    private readonly spaceRepo: SpaceRepo,
    private readonly metaRepo: McpPageMetaRepo,
    private readonly operationRepo: McpOperationRepo,
    private readonly collaborationGateway: CollaborationGateway,
    @InjectKysely() private readonly db: KyselyDB,
  ) {}

  listTools(): readonly McpToolDefinition[] {
    return MCP_TOOLS;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ): Promise<unknown> {
    const tool = MCP_TOOLS.find((t) => t.name === name);
    if (!tool) {
      throw new NotFoundException(`Unknown tool: ${name}`);
    }

    this.assertScope(tool.scope, ctx.scopes);

    switch (name) {
      case 'list_spaces':
        return this.listSpaces(args, ctx);
      case 'search_pages':
        return this.searchPages(args, ctx);
      case 'read_page':
        return this.readPage(args, ctx);
      case 'write_page':
        return this.writePage(args, ctx);
      case 'create_page':
        return this.createPage(args, ctx);
      case 'list_child_pages':
        return this.listChildPages(args, ctx);
      case 'get_page_metadata':
        return this.getPageMetadata(args, ctx);
      case 'move_page':
        return this.movePage(args, ctx);
      case 'find_pages_by_identity':
        return this.findPagesByIdentity(args, ctx);
      case 'list_page_identities':
        return this.listPageIdentities(args, ctx);
      case 'get_page_tree':
        return this.getPageTree(args, ctx);
      case 'reorder_children':
        return this.reorderChildren(args, ctx);
      case 'rename_page':
        return this.renamePage(args, ctx);
      case 'update_backlog_table':
        return this.updateBacklogTable(args, ctx);
      case 'update_topic_table':
        return this.updateTopicTable(args, ctx);
      case 'group_pages':
        return this.groupPages(args, ctx, false);
      case 'add_published_to_topic':
        return this.addPublishedToTopic(args, ctx);
      case 'prune_pages':
        return this.prunePages(args, ctx, false);
      case 'plan_grouping':
        return this.groupPages(args, ctx, true);
      case 'plan_prune':
        return this.prunePages(args, ctx, true);
      case 'get_operation':
        return this.getOperation(args, ctx);
      case 'resume_operation':
        return this.resumeOperation(args, ctx);
      default:
        throw new NotFoundException(`Unknown tool: ${name}`);
    }
  }

  private async listSpaces(args: Record<string, unknown>, ctx: McpCallContext) {
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const status = optionalString(args.status, 'status');
    if (status && !['active', 'archived', 'all'].includes(status)) {
      throw new BadRequestException('status must be active, archived, or all');
    }

    const pagination: PaginationOptions = {
      limit: optionalInt(args.limit, 'limit', 1, 100) ?? 20,
      cursor: optionalString(args.cursor, 'cursor'),
      query: optionalString(args.query, 'query') ?? '',
      adminView: false,
    };

    const result = await this.spaceMemberService.getUserSpaces(
      user.id,
      pagination,
      { status: (status as 'active' | 'archived' | 'all' | undefined) ?? 'active' },
    );

    return {
      items: result.items.filter((space) => !space.workspaceId || space.workspaceId === workspace.id),
      nextCursor: result.meta?.nextCursor ?? null,
      hasNextPage: result.meta?.hasNextPage ?? false,
    };
  }

  private async searchPages(args: Record<string, unknown>, ctx: McpCallContext) {
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const query = optionalString(args.query, 'query');
    const spaceId = optionalString(args.spaceId, 'spaceId');

    if (spaceId) {
      const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
      if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
        throw new ForbiddenException();
      }
    }

    const dto: SearchDTO = {
      query,
      spaceId,
      limit: optionalInt(args.limit, 'limit', 1, 100),
      offset: optionalInt(args.offset, 'offset', 0, 200),
      titleOnly: optionalBoolean(args.titleOnly),
      includeArchived: optionalBoolean(args.includeArchived),
    };

    const result = await this.searchService.searchPage(dto, {
      userId: user.id,
      workspaceId: workspace.id,
    });

    const items = Array.isArray(result?.items) ? result.items : [];
    const ids = items
      .map((item: any) => item?.id)
      .filter((id: unknown): id is string => typeof id === 'string');
    const revisions = await this.revisionMap(ids);

    return {
      ...result,
      items: items.map((item: any) => ({
        ...item,
        ...(item?.id && revisions.get(item.id)
          ? {
              revision: revisions.get(item.id)!.revision,
              contentHash: revisions.get(item.id)!.contentHash,
            }
          : {}),
      })),
    };
  }

  private async readPage(args: Record<string, unknown>, ctx: McpCallContext) {
    const format = readContentFormat(args.format);
    if (format === 'prosemirror') {
      assertProsemirrorOnlyArgs(args, ['start', 'end', 'offset', 'limit']);
      return this.readPageProsemirror(args, ctx);
    }

    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanView(page, user);

    const markdown = prosemirrorToMarkdown(page.content);
    const slice = sliceMarkdown(markdown, args);
    const revision = pageRevision(page, page.content);
    const space = await this.spaceRepo.findById(page.spaceId, page.workspaceId);
    const identity = await this.metaRepo.findByPageId(page.id);

    return {
      id: page.id,
      slugId: page.slugId,
      spaceId: page.spaceId,
      title: page.title,
      parentPageId: page.parentPageId,
      position: page.position,
      contentMarkdown: slice.content,
      markdown: slice.content,
      full: slice.full,
      start: slice.start,
      end: slice.end,
      length: slice.length,
      truncated: slice.truncated,
      revision: revision.revision,
      contentHash: revision.contentHash,
      publicUrl: pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      ),
      identity: identity ? identityPayload(identity) : null,
    };
  }

  private async readPageProsemirror(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanView(page, user);
    const revision = pageRevision(page, page.content);
    const space = await this.spaceRepo.findById(page.spaceId, page.workspaceId);
    const identity = await this.metaRepo.findByPageId(page.id);

    return {
      id: page.id,
      slugId: page.slugId,
      spaceId: page.spaceId,
      title: page.title,
      parentPageId: page.parentPageId,
      position: page.position,
      format: 'prosemirror',
      content: page.content,
      revision: revision.revision,
      contentHash: revision.contentHash,
      publicUrl: pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      ),
      identity: identity ? identityPayload(identity) : null,
    };
  }

  /**
   * Page content is written through Yjs and persisted by a debounced hook.
   * Flush that hook before reporting a revision so an immediate re-read sees
   * exactly the content the revision was computed from.
   */
  private async writePageContent(
    pageId: string,
    content: object,
    user: User,
  ): Promise<Page> {
    await this.pageService.updatePageContent(
      pageId,
      content,
      'replace',
      'json',
      user,
    );
    await this.collaborationGateway.handleYjsEvent(
      'flushDocument',
      `page.${pageId}`,
      {},
    );
    return this.getPage(pageId, true);
  }

  private async publicUrlForPage(
    pageId: string | undefined,
    user: User,
  ): Promise<string | undefined> {
    if (!pageId) return undefined;
    const page = await this.getPage(pageId, false);
    await this.pageAccessService.validateCanView(page, user);
    const space = await this.spaceRepo.findById(page.spaceId, page.workspaceId);
    return (
      pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      ) ?? undefined
    );
  }

  private async writePage(args: Record<string, unknown>, ctx: McpCallContext) {
    const format = readContentFormat(args.format);
    if (format === 'prosemirror') {
      assertProsemirrorOnlyArgs(args, [
        'operation',
        'start',
        'end',
        'offset',
        'length',
      ]);
      return this.writePageProsemirror(args, ctx);
    }

    const pageId = requireString(args.pageId, 'pageId');
    const content = requireString(args.content, 'content');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanEdit(page, user);

    const expectedRevision = optionalString(
      args.expectedRevision,
      'expectedRevision',
    );
    if (expectedRevision) {
      this.assertRevision(page, page.content, expectedRevision);
    }

    const operation = readOperation(args.operation);
    const current = prosemirrorToMarkdown(page.content);
    const partial = readRange(args);
    const markdown = buildWrittenMarkdown(current, content, operation, partial);
    const parsed = await this.pageService.parseProsemirrorContent(
      markdown,
      'markdown',
    );

    const persisted = await this.writePageContent(page.id, parsed, user);

    const result = await this.mutationResult(persisted, persisted.content);
    return {
      ...result,
      title: page.title,
      operation: 'replace',
      requestedOperation: operation,
      partial: partial.partial,
    };
  }

  private async writePageProsemirror(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const content = args.content;
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new McpToolError(
        'INVALID_ARGUMENT',
        'content must be a ProseMirror JSON document',
        { expected: 'doc' },
      );
    }
    const contentType = (content as Record<string, unknown>).type;
    if (contentType !== 'doc') {
      throw new McpToolError(
        'INVALID_ARGUMENT',
        'content must be a ProseMirror doc object (type: "doc")',
        { actualType: contentType ?? null },
      );
    }

    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanEdit(page, user);

    const expectedRevision = optionalString(
      args.expectedRevision,
      'expectedRevision',
    );
    if (expectedRevision) {
      this.assertRevision(page, page.content, expectedRevision);
    }

    const parsed = await this.pageService.parseProsemirrorContent(content, 'json');
    const persisted = await this.writePageContent(page.id, parsed, user);

    return {
      ...(await this.mutationResult(persisted, persisted.content)),
      format: 'prosemirror',
      written: true,
    };
  }

  private async createPage(args: Record<string, unknown>, ctx: McpCallContext) {
    const spaceId = requireString(args.spaceId, 'spaceId');
    const title = requireString(args.title, 'title');
    const content = optionalString(args.content, 'content') ?? '';
    const parentPageId = optionalString(args.parentPageId, 'parentPageId');
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const identity = readIdentity(args);

    await this.pageAccessService.validateCanCreate(spaceId, user);
    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    const existing = await this.findExistingByIdentity(workspace.id, identity);
    if (existing) {
      const existingPage = await this.getPage(existing.pageId, true);
      return {
        ...(await this.mutationResult(existingPage, existingPage.content)),
        status: 'existing',
        identity: identityPayload(existing),
      };
    }

    const parsed = content
      ? await this.pageService.parseProsemirrorContent(content, 'markdown')
      : { type: 'doc', content: [{ type: 'paragraph' }] };

    const dto: CreatePageDto = {
      spaceId,
      parentPageId,
      title,
      content: parsed,
      format: 'json',
    };

    try {
      // Create the page and its identity in one transaction. A duplicate
      // identity must not leave behind an orphan page.
      const page = await executeTx(this.db, async (trx) => {
        const created = await this.pageService.create(
          user.id,
          workspace.id,
          dto,
          trx,
        );
        if (hasIdentity(identity)) {
          await this.metaRepo.upsert(created.id, workspace.id, identity, trx);
        }
        return created;
      });

      // Read back from the database so the revision describes persisted content.
      const persisted = await this.getPage(page.id, true);
      return {
        ...(await this.mutationResult(persisted, persisted.content)),
        status: 'created',
        identity: hasIdentity(identity) ? identityPayload(identity) : null,
      };
    } catch (err: any) {
      if (err?.code === '23505') {
        const raced = await this.findExistingByIdentity(workspace.id, identity);
        if (raced) {
          const racedPage = await this.getPage(raced.pageId, true);
          return {
            ...(await this.mutationResult(racedPage, racedPage.content)),
            status: 'existing',
            identity: identityPayload(raced),
          };
        }
        throw new McpToolError(
          'DUPLICATE_STORY',
          'A page with this story identity or idempotency key already exists',
        );
      }
      throw err;
    }
  }

  private async listChildPages(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const user = ctx.request.user.user;
    const pageId = optionalNullableString(args.pageId, 'pageId');
    const spaceIdArg = optionalString(args.spaceId, 'spaceId');
    let spaceId: string;
    let parentPageId: string | null;
    let page: Page | null = null;

    if (pageId) {
      page = await this.getPage(pageId, false);
      await this.pageAccessService.validateCanView(page, user);
      spaceId = page.spaceId;
      parentPageId = page.id;
    } else {
      if (!spaceIdArg) {
        throw new BadRequestException('spaceId is required when pageId is null');
      }
      spaceId = spaceIdArg;
      parentPageId = null;
    }

    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    const pagination: PaginationOptions = {
      limit: optionalInt(args.limit, 'limit', 1, 100) ?? 20,
      cursor: optionalString(args.cursor, 'cursor'),
      query: '',
      adminView: false,
    };
    const spaceCanEdit = ability.can(SpaceCaslAction.Edit, SpaceCaslSubject.Page);

    const result = await this.pageService.getSidebarPages(
      spaceId,
      pagination,
      page?.id,
      user.id,
      spaceCanEdit,
    );

    const ids = result.items.map((child) => child.id);
    const revisions = await this.revisionMap(ids);
    const identities = await this.identityMap(ids);
    const space = await this.spaceRepo.findById(spaceId, ctx.request.user.workspace.id);

    return {
      parentPageId,
      spaceId,
      items: result.items.map((child) => ({
        id: child.id,
        slugId: child.slugId,
        title: child.title,
        icon: child.icon,
        position: child.position,
        parentPageId: child.parentPageId,
        hasChildren: child.hasChildren,
        canEdit: (child as any).canEdit,
        createdAt: revisions.get(child.id)?.createdAt,
        updatedAt: child.updatedAt,
        revision: revisions.get(child.id)?.revision,
        contentHash: revisions.get(child.id)?.contentHash,
        publicUrl: pagePublicUrl(
          this.environmentService.getAppUrl(),
          space?.slug,
          child.slugId,
        ),
        identity: identities.get(child.id)
          ? identityPayload(identities.get(child.id)!)
          : null,
      })),
      nextCursor: result.meta?.nextCursor ?? null,
      hasNextPage: result.meta?.hasNextPage ?? false,
    };
  }

  private async getPageMetadata(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = (await this.pageRepo.findById(pageId, {
      includeContent: true,
      includeSpace: true,
      includeCreator: true,
      includeLastUpdatedBy: true,
      includeHasChildren: true,
    })) as PageMetadata | undefined;

    if (!page || page.deletedAt) {
      throw pageNotFound(pageId);
    }
    await this.pageAccessService.validateCanView(page, user);

    const [breadcrumbs, previousSibling, nextSibling, identity] =
      await Promise.all([
        this.pageService.getPageBreadCrumbs(page.id),
        this.getVisibleSibling(page, user, 'previous'),
        this.getVisibleSibling(page, user, 'next'),
        this.metaRepo.findByPageId(page.id),
      ]);

    const revision = pageRevision(page, page.content);
    const space =
      (page.space as any) ??
      (await this.spaceRepo.findById(page.spaceId, page.workspaceId));

    return {
      id: page.id,
      slugId: page.slugId,
      title: page.title,
      icon: page.icon,
      coverPhoto: page.coverPhoto,
      coverPosition: page.coverPosition,
      coverAttribution: page.coverAttribution,
      spaceId: page.spaceId,
      workspaceId: page.workspaceId,
      space: page.space ?? null,
      parentPageId: page.parentPageId,
      position: page.position,
      isBase: page.isBase,
      isLocked: page.isLocked,
      hasChildren: page.hasChildren ?? false,
      creatorId: page.creatorId,
      creator: page.creator ?? null,
      lastUpdatedById: page.lastUpdatedById,
      lastUpdatedBy: page.lastUpdatedBy ?? null,
      createdAt: page.createdAt,
      updatedAt: page.updatedAt,
      revision: revision.revision,
      contentHash: revision.contentHash,
      publicUrl: pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      ),
      identity: identity ? identityPayload(identity) : null,
      breadcrumbs,
      siblings: {
        previous: previousSibling,
        next: nextSibling,
      },
    };
  }

  private async movePage(args: Record<string, unknown>, ctx: McpCallContext) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);

    const ability = await this.spaceAbilityFactory.createForUser(user, page.spaceId);
    if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }
    await this.pageAccessService.validateCanEdit(page, user);

    const expectedRevision = optionalString(
      args.expectedRevision,
      'expectedRevision',
    );
    if (expectedRevision) {
      this.assertRevision(page, page.content, expectedRevision);
    }

    const hasParentArg = hasOwn(args, 'parentPageId');
    const targetParentId = hasParentArg
      ? optionalNullableString(args.parentPageId, 'parentPageId')
      : page.parentPageId;

    if (targetParentId) {
      const targetParent = await this.getPage(targetParentId, false);
      if (targetParent.spaceId !== page.spaceId) {
        throw new BadRequestException('Target parent must be in the same space');
      }
      await this.pageAccessService.validateCanEdit(targetParent, user);
    }

    const rawPosition = optionalString(args.position, 'position');
    const beforePageId = optionalString(args.beforePageId, 'beforePageId');
    const afterPageId = optionalString(args.afterPageId, 'afterPageId');

    if (rawPosition && (beforePageId || afterPageId)) {
      throw new BadRequestException('Use either position or beforePageId/afterPageId, not both');
    }
    if (beforePageId && afterPageId) {
      throw new BadRequestException('Use either beforePageId or afterPageId, not both');
    }

    let position = rawPosition;
    if (!position) {
      const anchorPageId = beforePageId ?? afterPageId;
      if (anchorPageId) {
        if (anchorPageId === page.id) {
          throw new BadRequestException('A page cannot be moved relative to itself');
        }
        const anchor = await this.getPage(anchorPageId, false);
        if (anchor.spaceId !== page.spaceId) {
          throw new BadRequestException('Anchor page must be in the same space');
        }
        if ((anchor.parentPageId ?? null) !== targetParentId) {
          throw new BadRequestException('Anchor page is not a child of the target parent');
        }
        if (!anchor.position) {
          throw new BadRequestException('Anchor page has no position');
        }
        await this.pageAccessService.validateCanView(anchor, user);

        if (beforePageId) {
          const previous = await this.findSibling(anchor, 'previous');
          position = generateJitteredKeyBetween(
            previous?.position ?? null,
            anchor.position,
          );
        } else {
          const next = await this.findSibling(anchor, 'next');
          position = generateJitteredKeyBetween(
            anchor.position,
            next?.position ?? null,
          );
        }
      } else {
        position = await this.pageService.nextPagePosition(
          page.spaceId,
          targetParentId ?? undefined,
        );
      }
    }

    if (!position) {
      throw new BadRequestException('Could not determine a target position');
    }

    const dto: MovePageDto = {
      pageId: page.id,
      position,
      parentPageId: targetParentId,
    };

    await this.pageService.movePage(dto, page);
    const movedPage = { ...page, parentPageId: targetParentId, position };
    return {
      ...(await this.mutationResult(movedPage, page.content)),
      title: page.title,
    };
  }

  private async findPagesByIdentity(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const spaceId = requireString(args.spaceId, 'spaceId');
    const sourceUrl = optionalString(args.sourceUrl, 'sourceUrl');
    const storyHash = optionalString(args.storyHash, 'storyHash');
    const title = optionalString(args.title, 'title');
    const limit = optionalInt(args.limit, 'limit', 1, 100) ?? 20;

    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    let query = this.db
      .selectFrom('mcpPageMeta as m')
      .innerJoin('pages as p', 'p.id', 'm.pageId')
      .select([
        'm.pageId',
        'm.sourceUrl',
        'm.storyHash',
        'm.storyDate',
        'm.batchId',
        'm.idempotencyKey',
        'p.id',
        'p.slugId',
        'p.title',
        'p.icon',
        'p.parentPageId',
        'p.position',
        'p.spaceId',
        'p.content',
        'p.createdAt',
        'p.updatedAt',
      ])
      .where('m.workspaceId', '=', workspace.id)
      .where('p.spaceId', '=', spaceId)
      .where('p.deletedAt', 'is', null)
      .limit(limit);

    if (sourceUrl) query = query.where('m.sourceUrl', '=', sourceUrl);
    if (storyHash) query = query.where('m.storyHash', '=', storyHash);
    if (title) {
      query = query.where(sql<SqlBool>`p.title ILIKE ${'%' + title + '%'}`);
    }

    const rows = await query.execute();
    const space = await this.spaceRepo.findById(spaceId, workspace.id);
    const items: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      try {
        await this.pageAccessService.validateCanView(row as unknown as Page, user);
      } catch {
        continue;
      }
      const revision = pageRevision(row as unknown as Page, row.content);
      items.push({
        ...pageSummary(row as unknown as Page, space?.slug, this.environmentService.getAppUrl()),
        revision: revision.revision,
        contentHash: revision.contentHash,
        identity: identityPayload({
          pageId: row.pageId,
          sourceUrl: row.sourceUrl,
          storyHash: row.storyHash,
          storyDate: row.storyDate,
          batchId: row.batchId,
          idempotencyKey: row.idempotencyKey,
        } as any),
      });
    }

    return { spaceId, items, count: items.length };
  }

  private async listPageIdentities(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const spaceId = requireString(args.spaceId, 'spaceId');
    const rootPageId = optionalString(args.rootPageId, 'rootPageId');
    const limit = optionalInt(args.limit, 'limit', 1, 200) ?? 100;

    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    let allowedIds: string[] | null = null;
    if (rootPageId) {
      allowedIds = await this.pageSubtreeIds(rootPageId, spaceId);
    }

    let query = this.db
      .selectFrom('mcpPageMeta as m')
      .innerJoin('pages as p', 'p.id', 'm.pageId')
      .select([
        'm.pageId',
        'm.sourceUrl',
        'm.storyHash',
        'm.storyDate',
        'm.batchId',
        'm.idempotencyKey',
        'p.id',
        'p.slugId',
        'p.title',
        'p.icon',
        'p.parentPageId',
        'p.position',
        'p.spaceId',
        'p.content',
        'p.createdAt',
        'p.updatedAt',
      ])
      .where('m.workspaceId', '=', workspace.id)
      .where('p.spaceId', '=', spaceId)
      .where('p.deletedAt', 'is', null)
      .limit(limit);

    if (allowedIds) {
      if (allowedIds.length === 0) return { spaceId, items: [], count: 0 };
      query = query.where('p.id', 'in', allowedIds);
    }

    const rows = await query.execute();
    const space = await this.spaceRepo.findById(spaceId, workspace.id);
    const items: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      try {
        await this.pageAccessService.validateCanView(row as unknown as Page, user);
      } catch {
        continue;
      }
      const revision = pageRevision(row as unknown as Page, row.content);
      items.push({
        ...pageSummary(row as unknown as Page, space?.slug, this.environmentService.getAppUrl()),
        revision: revision.revision,
        contentHash: revision.contentHash,
        identity: identityPayload({
          pageId: row.pageId,
          sourceUrl: row.sourceUrl,
          storyHash: row.storyHash,
          storyDate: row.storyDate,
          batchId: row.batchId,
          idempotencyKey: row.idempotencyKey,
        } as any),
      });
    }
    return { spaceId, rootPageId: rootPageId ?? null, items, count: items.length };
  }

  private async getPageTree(args: Record<string, unknown>, ctx: McpCallContext) {
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;
    const spaceId = requireString(args.spaceId, 'spaceId');
    const rootPageId = optionalString(args.rootPageId, 'rootPageId');
    const includeIdentity = optionalBoolean(args.includeIdentity) ?? false;
    const maxDepth = optionalInt(args.maxDepth, 'maxDepth', 0, 100) ?? 20;
    const limit = optionalInt(args.limit, 'limit', 1, 500) ?? 200;

    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    if (rootPageId) {
      const root = await this.getPage(rootPageId, true);
      if (root.spaceId !== spaceId) {
        throw new BadRequestException('Root page is not in the requested space');
      }
      await this.pageAccessService.validateCanView(root, user);
    }

    const treeQuery = this.db.withRecursive('mcp_page_tree', (db) => {
      let base = db
        .selectFrom('pages')
        .select([
          'id',
          'slugId',
          'title',
          'icon',
          'parentPageId',
          'position',
          'spaceId',
          'content',
          'createdAt',
          'updatedAt',
          sql<number>`0`.as('depth'),
        ])
        .where('spaceId', '=', spaceId)
        .where('deletedAt', 'is', null);

      if (rootPageId) {
        base = base.where('id', '=', rootPageId);
      } else {
        base = base.where('parentPageId', 'is', null);
      }

      return base.unionAll((exp) =>
        exp
          .selectFrom('pages as p')
          .innerJoin('mcp_page_tree as t', 't.id', 'p.parentPageId')
          .select([
            'p.id',
            'p.slugId',
            'p.title',
            'p.icon',
            'p.parentPageId',
            'p.position',
            'p.spaceId',
            'p.content',
            'p.createdAt',
            'p.updatedAt',
            sql<number>`t.depth + 1`.as('depth'),
          ])
          .where('p.spaceId', '=', spaceId)
          .where('p.deletedAt', 'is', null)
          .where('t.depth', '<', maxDepth),
      );
    });

    const rows = (await treeQuery
      .selectFrom('mcp_page_tree')
      .selectAll()
      .orderBy(sql`position collate "C" asc`)
      .limit(limit + 1)
      .execute()) as Array<Page & { depth: number }>;
    const truncated = rows.length > limit;
    if (truncated) rows.pop();

    const ids = rows.map((row) => row.id);
    const identities = includeIdentity
      ? await this.identityMap(ids)
      : new Map<string, any>();
    const space = await this.spaceRepo.findById(spaceId, workspace.id);
    const visible: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      try {
        await this.pageAccessService.validateCanView(row as unknown as Page, user);
      } catch {
        continue;
      }
      const revision = pageRevision(row as unknown as Page, row.content);
      visible.push({
        ...pageSummary(row as unknown as Page, space?.slug, this.environmentService.getAppUrl()),
        depth: row.depth,
        revision: revision.revision,
        contentHash: revision.contentHash,
        identity: identities.get(row.id)
          ? identityPayload(identities.get(row.id)!)
          : null,
      });
    }

    const byId = new Map<string, any>();
    for (const item of visible) {
      byId.set(item.id as string, { ...item, children: [] });
    }
    const isDescendantOf = (ancestorId: string, childId: string): boolean => {
      let cursor = byId.get(childId)?.parentPageId as string | undefined;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        if (cursor === ancestorId) return true;
        seen.add(cursor);
        cursor = byId.get(cursor)?.parentPageId;
      }
      return false;
    };

    const roots: any[] = [];
    const placed = new Set<string>();
    for (const item of visible) {
      const id = item.id as string;
      if (placed.has(id)) continue;
      placed.add(id);
      const node = byId.get(id);
      const parentId = item.parentPageId as string | null;
      // Guard against self-parenting and parent cycles produced by bad data.
      const parent =
        parentId && parentId !== id && !isDescendantOf(id, parentId)
          ? byId.get(parentId)
          : null;
      if (parent && parent !== node) parent.children.push(node);
      else roots.push(node);
    }

    return {
      spaceId,
      rootPageId: rootPageId ?? null,
      items: visible,
      tree: roots,
      count: visible.length,
      truncated,
    };
  }

  private async reorderChildren(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    return this.runOperation('reorder_children', args, ctx, async () => {
      const user = ctx.request.user.user;
      const parentPageId = optionalNullableString(
        args.parentPageId,
        'parentPageId',
      );
      const orderedPageIds = readStringArray(args.orderedPageIds, 'orderedPageIds');
      let spaceId = optionalString(args.spaceId, 'spaceId');
      let parent: Page | null = null;

      if (parentPageId) {
        parent = await this.getPage(parentPageId, true);
        await this.pageAccessService.validateCanView(parent, user);
        await this.pageAccessService.validateCanEdit(parent, user);
        spaceId = parent.spaceId;
      }
      if (!spaceId) {
        throw new BadRequestException('spaceId is required for root reordering');
      }
      const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
      if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) {
        throw new ForbiddenException();
      }

      const expectedRevisions = readExpectedRevisions(args.expectedRevisions);
      const expectedRevision = optionalString(
        args.expectedRevision,
        'expectedRevision',
      );
      if (expectedRevision) {
        if (!parent) {
          throw new BadRequestException(
            'expectedRevision requires parentPageId',
          );
        }
        this.assertRevision(parent, parent.content, expectedRevision);
      }

      let childrenQuery = this.db
        .selectFrom('pages')
        .select([
          'id',
          'slugId',
          'title',
          'icon',
          'parentPageId',
          'position',
          'spaceId',
          'content',
          'createdAt',
          'updatedAt',
        ])
        .where('spaceId', '=', spaceId)
        .where('deletedAt', 'is', null);
      childrenQuery = parentPageId
        ? childrenQuery.where('parentPageId', '=', parentPageId)
        : childrenQuery.where('parentPageId', 'is', null);

      const children = (await childrenQuery.execute()) as Page[];
      // A single expectedRevision covers the parent; expectedRevisions covers
      // every child whose position is about to change.
      this.assertWrittenPages([parent, ...children], expectedRevisions);
      const existingIds = new Set(children.map((child) => child.id));
      if (new Set(orderedPageIds).size !== orderedPageIds.length) {
        throw new BadRequestException('orderedPageIds contains duplicates');
      }
      if (orderedPageIds.length !== children.length) {
        throw new McpToolError(
          'INVALID_ARGUMENT',
          'orderedPageIds must contain every direct child exactly once',
          {
            missing: children
              .map((child) => child.id)
              .filter((id) => !orderedPageIds.includes(id)),
            unexpected: orderedPageIds.filter((id) => !existingIds.has(id)),
          },
        );
      }
      for (const id of orderedPageIds) {
        if (!existingIds.has(id)) {
          throw new BadRequestException(`Page ${id} is not a direct child of the parent`);
        }
      }

      const positions = new Map<string, string>();
      let cursor: string | null = null;
      for (const id of orderedPageIds) {
        const next = generateJitteredKeyBetween(cursor, null);
        positions.set(id, next);
        cursor = next;
      }

      await executeTx(this.db, async (trx) => {
        for (const id of orderedPageIds) {
          await this.pageRepo.updatePage({ position: positions.get(id) }, id, trx);
        }
      });

      const space = await this.spaceRepo.findById(spaceId, ctx.request.user.workspace.id);
      const items = children
        .map((child) => {
          const position = positions.get(child.id)!;
          const updated = { ...child, position };
          const revision = pageRevision(updated, child.content);
          return {
            ...pageSummary(updated, space?.slug, this.environmentService.getAppUrl()),
            position,
            revision: revision.revision,
            contentHash: revision.contentHash,
          };
        })
        .sort((a, b) => (a.position ?? '').localeCompare(b.position ?? ''));

      return {
        parentPageId: parentPageId ?? null,
        spaceId,
        items,
        count: items.length,
      };
    });
  }

  private async renamePage(args: Record<string, unknown>, ctx: McpCallContext) {
    const pageId = requireString(args.pageId, 'pageId');
    const title = requireString(args.title, 'title');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanEdit(page, user);

    const expectedRevision = optionalString(
      args.expectedRevision,
      'expectedRevision',
    );
    if (expectedRevision) {
      this.assertRevision(page, page.content, expectedRevision);
    }

    const updated = await this.pageService.update(
      page,
      { pageId: page.id, title } as any,
      user,
    );
    const content = updated.content ?? page.content;
    return {
      ...(await this.mutationResult(updated, content)),
      previousTitle: page.title,
      title: updated.title,
    };
  }

  private async updateBacklogTable(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    return this.runOperation('update_backlog_table', args, ctx, () =>
      this.updateTable('backlog', args, ctx),
    );
  }

  private async updateTopicTable(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    return this.runOperation('update_topic_table', args, ctx, () =>
      this.updateTable('topic', args, ctx),
    );
  }

  private async updateTable(
    kind: TableKind,
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanEdit(page, user);

    const expectedRevision = optionalString(
      args.expectedRevision,
      'expectedRevision',
    );
    if (expectedRevision) {
      this.assertRevision(page, page.content, expectedRevision);
    }

    const upserts = readObjectArray(args.upserts, 'upserts');
    const removeInputs = readRemoveArray(args.remove);
    const removes = await Promise.all(
      removeInputs.map(async (item) => {
        if (typeof item === 'string') return item;
        const pageUrl = await this.publicUrlForPage(item.pageId, user);
        return explicitRowKey(kind, item, pageUrl);
      }),
    );
    const sort = readSort(args.sort);
    const applied = await this.applyTableUpdate(
      kind,
      page,
      upserts,
      removes,
      sort,
      user,
    );

    return {
      ...(await this.mutationResult(applied.page, applied.page.content)),
      tableKind: kind,
      rows: applied.rows.length,
      upserted: upserts.length,
      removed: removes.length,
      sort,
      changed: applied.changed,
    };
  }

  private async applyTableUpdate(
    kind: TableKind,
    page: Page,
    upserts: Record<string, unknown>[],
    removes: string[],
    sort: 'date_asc' | 'date_desc' | 'none',
    user: User,
  ): Promise<{
    parsed: any;
    page: Page;
    rows: TableCellValue[][];
    changed: boolean;
  }> {
    const table = findFirstTable(page.content);
    if (!table) {
      throw invalidTableSchema(
        `The page does not contain a ${kind} table`,
        { pageId: page.id },
      );
    }

    const current = readTable(table);
    try {
      assertTableSchema(kind, current.headers);
    } catch (err: any) {
      throw invalidTableSchema(err.message, {
        pageId: page.id,
        expected: kind === 'backlog' ? BACKLOG_COLUMNS : TOPIC_COLUMNS,
        actual: current.headers,
      });
    }

    const existingByKey = new Map<
      string,
      { key: string; cells: TableCellValue[] }
    >();
    for (const row of current.rows) {
      const entry = { key: rowKey(kind, row), cells: row };
      for (const candidate of candidateRowKeys(kind, row)) {
        if (!existingByKey.has(candidate)) existingByKey.set(candidate, entry);
      }
    }

    const prepared: Array<{ key: string; cells: TableCellValue[] }> = [];
    for (const input of upserts) {
      prepared.push(
        await this.prepareTableRow(kind, input, page, user, existingByKey),
      );
    }

    const rows = mergeRows(kind, current.rows, prepared, removes, sort);
    const changed = JSON.stringify(current.rows) !== JSON.stringify(rows);
    if (!changed) {
      // Not writing avoids fresh random block ids churning the content/revision.
      return { parsed: page.content, page, rows, changed: false };
    }

    const nextTable = buildTable(kind, table, rows);
    const doc = replaceFirstTable(page.content, nextTable);
    const parsed = await this.pageService.parseProsemirrorContent(doc, 'json');
    const persisted = await this.writePageContent(page.id, parsed, user);

    return { parsed, page: persisted, rows, changed: true };
  }

  private async prepareTableRow(
    kind: TableKind,
    input: Record<string, unknown>,
    page: Page,
    user: User,
    existingByKey: Map<
      string,
      { key: string; cells: TableCellValue[] }
    >,
  ): Promise<{ key: string; cells: TableCellValue[] }> {
    const row = readTableRowValue(input);

    // Resolve pageId before computing the key: a partial upsert such as
    // { pageId, decision } must find the existing row by its page URL.
    let linkedPage: Page | undefined;
    let resolvedPageUrl: string | undefined;
    if (row.pageId) {
      linkedPage = await this.getPage(row.pageId, false);
      if (linkedPage.spaceId !== page.spaceId) {
        throw new BadRequestException('Linked page must be in the same space');
      }
      await this.pageAccessService.validateCanView(linkedPage, user);
      const space = await this.spaceRepo.findById(
        linkedPage.spaceId,
        linkedPage.workspaceId,
      );
      resolvedPageUrl =
        pagePublicUrl(
          this.environmentService.getAppUrl(),
          space?.slug,
          linkedPage.slugId,
        ) ?? undefined;
    }

    const preliminary = explicitRowKey(kind, row, resolvedPageUrl);
    const existingEntry = existingByKey.get(preliminary);
    const existing = existingEntry?.cells;

    const titleText = kind === 'backlog' ? row.topic : row.title;
    const resolvedTitle =
      titleText ?? linkedPage?.title ?? existing?.[1]?.text ?? undefined;
    const titleHref =
      row.url ?? resolvedPageUrl ?? existing?.[1]?.href ?? undefined;

    const date = row.date ?? existing?.[0]?.text ?? '';
    const decision =
      row.decision ?? (kind === 'backlog' ? existing?.[2]?.text : existing?.[2]?.text) ?? '';
    const reason =
      row.reason ?? (kind === 'backlog' ? existing?.[3]?.text : existing?.[3]?.text) ?? '';

    let cells: TableCellValue[];
    if (kind === 'backlog') {
      cells = [
        { text: date },
        {
          text: resolvedTitle ?? '',
          href: titleHref ?? null,
        },
        { text: decision },
        { text: reason },
      ];
    } else {
      const sourceHref = row.sourceUrl ?? existing?.[4]?.href ?? null;
      const sourceText =
        row.sourceLabel ??
        (row.sourceUrl
          ? row.sourceUrl
          : existing?.[4]?.text ?? (sourceHref ?? ''));
      cells = [
        { text: date },
        {
          text: resolvedTitle ?? '',
          href: titleHref ?? null,
        },
        { text: decision },
        { text: reason },
        { text: sourceText, href: sourceHref },
      ];
    }

    if (!cells[0].text) {
      throw new BadRequestException('A table row requires a date');
    }
    if (!cells[1].text) {
      throw new BadRequestException('A table row requires a title or topic');
    }

    // Keep the existing row's primary key when we matched an alias so the
    // upsert replaces rather than duplicates the row.
    const key = row.key ?? existingEntry?.key ?? rowKey(kind, cells);
    return { key, cells };
  }

  private async groupPages(
    args: Record<string, unknown>,
    ctx: McpCallContext,
    forceDryRun: boolean,
  ) {
    return this.runOperation(forceDryRun ? 'plan_grouping' : 'group_pages', args, ctx, async () => {
      const user = ctx.request.user.user;
      const workspace = ctx.request.user.workspace;
      const dryRun = forceDryRun || optionalBoolean(args.dryRun) === true;
      const backlogPageId = requireString(args.backlogPageId, 'backlogPageId');
      const pageIds = readStringArray(args.pageIds, 'pageIds');
      const expectedRevisions = readExpectedRevisions(args.expectedRevisions);
      const backlog = await this.getPage(backlogPageId, true);
      await this.pageAccessService.validateCanEdit(backlog, user);

      const pages = [];
      for (const id of pageIds) {
        const p = await this.getPage(id, true);
        if (p.spaceId !== backlog.spaceId) {
          throw new BadRequestException('All grouped pages must be in the same space');
        }
        if (p.id === backlog.id) {
          throw new BadRequestException('The backlog page cannot be grouped into itself');
        }
        await this.pageAccessService.validateCanEdit(p, user);
        pages.push(p);
      }
      // Every page we are about to write must still be at the caller's revision.
      this.assertWrittenPages([backlog, ...pages], expectedRevisions);

      const parentPageId = optionalNullableString(
        args.parentPageId,
        'parentPageId',
      );
      const parentId = parentPageId ?? backlog.id;
      let resolvedParent: Page | null = null;
      if (parentPageId) {
        resolvedParent = await this.getPage(parentPageId, false);
        if (resolvedParent.spaceId !== backlog.spaceId) {
          throw new BadRequestException('Parent page must be in the same space');
        }
        await this.pageAccessService.validateCanEdit(resolvedParent, user);
      }
      this.assertWrittenPages([resolvedParent], expectedRevisions);

      const topicPageId = optionalString(args.topicPageId, 'topicPageId');
      const topicTitle = optionalString(args.topicTitle, 'topicTitle');
      if (!topicPageId && !topicTitle) {
        throw new BadRequestException('topicPageId or topicTitle is required');
      }

      let topic: Page | null = null;
      if (topicPageId) {
        topic = await this.getPage(topicPageId, true);
        if (topic.spaceId !== backlog.spaceId) {
          throw new BadRequestException('Topic page must be in the same space');
        }
        await this.pageAccessService.validateCanEdit(topic, user);
      } else if (topicTitle) {
        const existingTopic = await this.db
          .selectFrom('pages')
          .select('id')
          .where('spaceId', '=', backlog.spaceId)
          .where('parentPageId', '=', parentId)
          .where('deletedAt', 'is', null)
          .where(sql<SqlBool>`lower(title) = ${topicTitle.toLowerCase()}`)
          .executeTakeFirst();
        if (existingTopic) {
          topic = await this.getPage(existingTopic.id, true);
          await this.pageAccessService.validateCanEdit(topic, user);
        }
      }
      if (topic) {
        const expectedRevision = optionalString(
          args.expectedRevision,
          'expectedRevision',
        );
        if (expectedRevision) {
          this.assertRevision(topic, topic.content, expectedRevision);
        }
        this.assertWrittenPages([topic], expectedRevisions);
      }

      const suppliedRows = readObjectArray(args.topicRows, 'topicRows');
      const rows = suppliedRows.length
        ? suppliedRows
        : await this.deriveTopicRows(backlog, pages, user);

      const plan = {
        backlogPageId: backlog.id,
        parentPageId: parentId,
        topicPageId: topic?.id ?? null,
        topicTitle: topic?.title ?? topicTitle ?? null,
        wouldCreateTopic: !topic,
        moves: pages.map((p) => ({
          pageId: p.id,
          title: p.title,
          fromParentPageId: p.parentPageId,
          fromPosition: p.position,
          toParentPageId: topic?.id ?? null,
        })),
        topicRows: rows.length,
        markBacklog: optionalBoolean(args.markBacklog) !== false,
      };

      if (dryRun) {
        return {
          dryRun: true,
          ...plan,
          conflicts: [],
        };
      }

      const snapshots = pages.map((p) => ({
        pageId: p.id,
        parentPageId: p.parentPageId,
        position: p.position,
      }));
      const topicBefore = topic
        ? { id: topic.id, content: topic.content }
        : null;
      const backlogBefore = { id: backlog.id, content: backlog.content };
      let createdTopicId: string | null = null;

      try {
        if (!topic) {
          const created = await this.pageService.create(
            user.id,
            workspace.id,
            {
              spaceId: backlog.spaceId,
              parentPageId: parentId,
              title: topicTitle!,
              content: buildInitialTopicMarkdown(topicTitle!),
              format: 'markdown',
            },
          );
          topic = await this.getPage(created.id, true);
          createdTopicId = topic.id;
        }

        await this.applyTableUpdate(
          'topic',
          topic,
          rows,
          [],
          'date_desc',
          user,
        );

        for (const p of pages) {
          const position = await this.pageService.nextPagePosition(
            p.spaceId,
            topic.id,
          );
          await this.pageService.movePage(
            { pageId: p.id, parentPageId: topic.id, position },
            p,
          );
        }

        if (optionalBoolean(args.markBacklog) !== false) {
          await this.applyTableUpdate(
            'backlog',
            backlog,
            await Promise.all(
              pages.map((p) =>
                this.backlogRowForPage(p, 'topic'),
              ),
            ),
            [],
            'date_desc',
            user,
          );
        }

        const finalTopic = await this.getPage(topic.id, true);
        return {
          dryRun: false,
          ...plan,
          topicPageId: finalTopic.id,
          moved: snapshots.length,
          ...(await this.mutationResult(finalTopic, finalTopic.content)),
        };
      } catch (err: any) {
        await this.rollbackGrouping(
          user,
          workspace.id,
          snapshots,
          topic,
          topicBefore,
          backlogBefore,
          createdTopicId,
        );
        err.rolledBack = true;
        throw err;
      }
    });
  }

  private async addPublishedToTopic(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    return this.runOperation('add_published_to_topic', args, ctx, async () => {
      const user = ctx.request.user.user;
      const topicPageId = requireString(args.topicPageId, 'topicPageId');
      const pageId = requireString(args.pageId, 'pageId');
      const dryRun = optionalBoolean(args.dryRun) === true;
      const topic = await this.getPage(topicPageId, true);
      const page = await this.getPage(pageId, true);
      if (topic.spaceId !== page.spaceId) {
        throw new BadRequestException('Topic and page must be in the same space');
      }
      await this.pageAccessService.validateCanEdit(topic, user);
      await this.pageAccessService.validateCanEdit(page, user);

      // Resolve every page that will be written before the first mutation so
      // the revision guard and rollback snapshot are both authoritative.
      const backlogPageId = optionalString(
        args.backlogPageId,
        'backlogPageId',
      );
      const backlog = backlogPageId
        ? await this.getPage(backlogPageId, true)
        : null;
      if (backlog) {
        if (backlog.spaceId !== topic.spaceId) {
          throw new BadRequestException('Backlog page must be in the same space');
        }
        await this.pageAccessService.validateCanEdit(backlog, user);
      }

      const expectedRevision = optionalString(
        args.expectedRevision,
        'expectedRevision',
      );
      if (expectedRevision) {
        this.assertRevision(topic, topic.content, expectedRevision);
      }
      const expectedRevisions = readExpectedRevisions(args.expectedRevisions);
      this.assertWrittenPages([topic, page, backlog], expectedRevisions);

      const rowInput =
        args.row && typeof args.row === 'object' && !Array.isArray(args.row)
          ? (args.row as Record<string, unknown>)
          : await this.derivedTopicRow(page);
      const moveUnderTopic = optionalBoolean(args.moveUnderTopic) !== false;
      const plan = {
        dryRun,
        topicPageId: topic.id,
        pageId: page.id,
        moveUnderTopic,
        fromParentPageId: page.parentPageId,
        row: rowInput,
      };
      if (dryRun) return plan;

      const topicBefore = { id: topic.id, content: topic.content };
      const backlogBefore = backlog
        ? { id: backlog.id, content: backlog.content }
        : null;
      const snapshot = {
        pageId: page.id,
        parentPageId: page.parentPageId,
        position: page.position,
      };

      try {
        await this.applyTableUpdate('topic', topic, [rowInput], [], 'date_desc', user);
        if (moveUnderTopic) {
          const position = await this.pageService.nextPagePosition(
            page.spaceId,
            topic.id,
          );
          await this.pageService.movePage(
            { pageId: page.id, parentPageId: topic.id, position },
            page,
          );
        }

        if (backlog) {
          await this.applyTableUpdate(
            'backlog',
            backlog,
            [
              await this.backlogRowForPage(
                page,
                optionalString(args.backlogDecision, 'backlogDecision') ??
                  'published',
              ),
            ],
            [],
            'date_desc',
            user,
          );
        }

        const finalTopic = await this.getPage(topic.id, true);
        return {
          ...plan,
          dryRun: false,
          ...(await this.mutationResult(finalTopic, finalTopic.content)),
        };
      } catch (err: any) {
        await this.rollbackDomain(
          user,
          [snapshot],
          topicBefore,
          backlogBefore,
        );
        err.rolledBack = true;
        throw err;
      }
    });
  }

  private async prunePages(
    args: Record<string, unknown>,
    ctx: McpCallContext,
    forceDryRun: boolean,
  ) {
    return this.runOperation(forceDryRun ? 'plan_prune' : 'prune_pages', args, ctx, async () => {
      const user = ctx.request.user.user;
      const destinationPageId = requireString(
        args.destinationPageId,
        'destinationPageId',
      );
      const pageIds = readStringArray(args.pageIds, 'pageIds');
      const dryRun = forceDryRun || optionalBoolean(args.dryRun) === true;
      const expectedRevisions = readExpectedRevisions(args.expectedRevisions);
      const destination = await this.getPage(destinationPageId, true);
      await this.pageAccessService.validateCanEdit(destination, user);

      const pages = [];
      for (const id of pageIds) {
        if (id === destination.id) {
          throw new BadRequestException('Cannot prune a page into itself');
        }
        const p = await this.getPage(id, true);
        if (p.spaceId !== destination.spaceId) {
          throw new BadRequestException('All pruned pages must be in the same space');
        }
        await this.pageAccessService.validateCanEdit(p, user);
        pages.push(p);
      }

      // Every page we will write must still match the caller's revision.
      this.assertWrittenPages([destination, ...pages], expectedRevisions);

      const expectedRevision = optionalString(
        args.expectedRevision,
        'expectedRevision',
      );
      if (expectedRevision) {
        this.assertRevision(destination, destination.content, expectedRevision);
      }

      // Resolve the backlog before mutating so rollback can restore it too.
      const backlogPageId = optionalString(
        args.backlogPageId,
        'backlogPageId',
      );
      const backlog = backlogPageId
        ? await this.getPage(backlogPageId, true)
        : null;
      if (backlog) {
        if (backlog.spaceId !== destination.spaceId) {
          throw new BadRequestException('Backlog page must be in the same space');
        }
        await this.pageAccessService.validateCanEdit(backlog, user);
        this.assertWrittenPages([backlog], expectedRevisions);
      }

      const defaultDecision =
        optionalString(args.decision, 'decision') ?? 'pruned';
      const suppliedRows = readObjectArray(args.rows, 'rows');
      const rows = suppliedRows.length
        ? suppliedRows
        : await Promise.all(
            pages.map(async (p) => ({
              ...(await this.derivedTopicRow(p)),
              decision: defaultDecision,
            })),
          );

      const plan = {
        dryRun,
        destinationPageId: destination.id,
        moves: pages.map((p) => ({
          pageId: p.id,
          title: p.title,
          fromParentPageId: p.parentPageId,
          fromPosition: p.position,
          toParentPageId: destination.id,
        })),
        rows: rows.length,
      };
      if (dryRun) return plan;

      const destinationBefore = {
        id: destination.id,
        content: destination.content,
      };
      const backlogBefore = backlog
        ? { id: backlog.id, content: backlog.content }
        : null;
      const snapshots = pages.map((p) => ({
        pageId: p.id,
        parentPageId: p.parentPageId,
        position: p.position,
      }));

      try {
        await this.applyTableUpdate(
          'topic',
          destination,
          rows,
          [],
          'date_desc',
          user,
        );
        for (const p of pages) {
          const position = await this.pageService.nextPagePosition(
            p.spaceId,
            destination.id,
          );
          await this.pageService.movePage(
            { pageId: p.id, parentPageId: destination.id, position },
            p,
          );
        }

        if (backlog) {
          await this.applyTableUpdate(
            'backlog',
            backlog,
            await Promise.all(
              pages.map((p) =>
                this.backlogRowForPage(
                  p,
                  optionalString(args.backlogDecision, 'backlogDecision') ??
                    defaultDecision,
                ),
              ),
            ),
            [],
            'date_desc',
            user,
          );
        }

        const finalDestination = await this.getPage(destination.id, true);
        return {
          ...plan,
          dryRun: false,
          ...(await this.mutationResult(
            finalDestination,
            finalDestination.content,
          )),
        };
      } catch (err: any) {
        await this.rollbackDomain(
          user,
          snapshots,
          destinationBefore,
          backlogBefore,
        );
        err.rolledBack = true;
        throw err;
      }
    });
  }

  private async getOperation(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const operationId = requireString(args.operationId, 'operationId');
    const workspace = ctx.request.user.workspace;
    const operation = await this.operationRepo.findById(
      operationId,
      workspace.id,
    );
    if (!operation) {
      throw new McpToolError(
        'OPERATION_NOT_FOUND',
        `Operation not found: ${operationId}`,
        { operationId },
      );
    }
    return {
      operationId: operation.id,
      tool: operation.tool,
      status: operation.status,
      input: operation.input,
      result: operation.result,
      error: operation.error,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
    };
  }

  private async resumeOperation(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const operationId = requireString(args.operationId, 'operationId');
    const workspace = ctx.request.user.workspace;
    const operation = await this.operationRepo.findById(
      operationId,
      workspace.id,
    );
    if (!operation) {
      throw new McpToolError(
        'OPERATION_NOT_FOUND',
        `Operation not found: ${operationId}`,
        { operationId },
      );
    }
    if (operation.status === 'completed') {
      return {
        operationId: operation.id,
        status: operation.status,
        resumed: false,
        result: operation.result,
      };
    }
    if (
      ![
        'group_pages',
        'add_published_to_topic',
        'prune_pages',
        'reorder_children',
        'update_backlog_table',
        'update_topic_table',
      ].includes(operation.tool)
    ) {
      throw new McpToolError(
        'NOT_RESUMABLE',
        `Operation ${operation.tool} is not resumable`,
        { operationId, tool: operation.tool },
      );
    }

    // A resume is a new execution attempt: persist its own operation row with
    // a real status instead of reporting an unpersisted 'resumed' on the old
    // operation.
    const resumedInput = (operation.input ?? {}) as Record<string, unknown>;
    const resumedOperation = await this.operationRepo.create(
      workspace.id,
      operation.tool,
      { ...resumedInput, resumedFrom: operation.id },
    );
    try {
      const result = await this.callTool(
        operation.tool,
        resumedInput,
        ctx,
      );
      await this.operationRepo.complete(resumedOperation.id, result);
      return {
        operationId: resumedOperation.id,
        status: 'completed',
        resumed: true,
        previousStatus: operation.status,
        previousOperationId: operation.id,
        result,
      };
    } catch (err: any) {
      await this.operationRepo.fail(resumedOperation.id, {
        name: err?.name,
        message: err?.message,
        code: err?.mcpCode,
        details: err?.details,
      });
      throw err;
    }
  }

  private async runOperation<T extends Record<string, unknown>>(
    tool: string,
    args: Record<string, unknown>,
    ctx: McpCallContext,
    fn: () => Promise<T>,
  ): Promise<T & { operationId: string }> {
    const workspace = ctx.request.user.workspace;
    const operation = await this.operationRepo.create(workspace.id, tool, args);
    try {
      const result = await fn();
      await this.operationRepo.complete(operation.id, result);
      return { ...result, operationId: operation.id };
    } catch (err: any) {
      await this.operationRepo.fail(
        operation.id,
        {
          name: err?.name,
          message: err?.message,
          code: err?.mcpCode,
          details: err?.details,
        },
        err?.rolledBack ? 'rolled_back' : 'failed',
      );
      throw err;
    }
  }

  private async deriveTopicRows(
    backlog: Page,
    pages: Page[],
    user: User,
  ): Promise<Record<string, unknown>[]> {
    const table = findFirstTable(backlog.content);
    const rows: Record<string, unknown>[] = [];
    const byHref = new Map<string, Page>();
    const byTitle = new Map<string, Page>();
    for (const page of pages) {
      byTitle.set((page.title ?? '').toLowerCase(), page);
      const space = await this.spaceRepo.findById(
        page.spaceId,
        page.workspaceId,
      );
      const url = pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      );
      if (url) byHref.set(normalizeLink(url), page);
    }

    if (table) {
      const parsed = readTable(table);
      for (const cells of parsed.rows) {
        const href = cells[1]?.href;
        const linkMatch = href ? byHref.get(normalizeLink(href)) : undefined;
        const titleMatch = byTitle.get((cells[1]?.text ?? '').toLowerCase());
        const page = linkMatch ?? titleMatch;
        if (!page) continue;
        // Legacy backlog rows can have an empty Dátum cell. Fall back to the
        // same date used for generated rows so downstream table writes don't
        // reject the row.
        const fallbackDate = cells[0]?.text
          ? undefined
          : (await this.backlogRowForPage(page, 'topic')).date;
        rows.push({
          date: cells[0]?.text || fallbackDate || '',
          title: page.title,
          pageId: page.id,
          decision: cells[2]?.text || 'topic',
          reason: cells[3]?.text,
        });
      }
    }

    for (const page of pages) {
      if (rows.some((row) => row.pageId === page.id)) continue;
      const identity = await this.metaRepo.findByPageId(page.id);
      rows.push({
        date:
          identity?.storyDate ??
          (page.createdAt
            ? new Date(page.createdAt).toISOString().slice(0, 10)
            : ''),
        title: page.title,
        pageId: page.id,
        decision: 'topic',
        reason: '',
      });
    }

    return rows;
  }

  private async backlogRowForPage(
    page: Page,
    decision: string,
  ): Promise<Record<string, unknown>> {
    const identity = await this.metaRepo.findByPageId(page.id);
    return {
      date:
        identity?.storyDate ??
        (page.createdAt
          ? new Date(page.createdAt).toISOString().slice(0, 10)
          : ''),
      topic: page.title ?? '',
      pageId: page.id,
      decision,
    };
  }

  private async derivedTopicRow(page: Page): Promise<Record<string, unknown>> {
    const identity = await this.metaRepo.findByPageId(page.id);
    return {
      date:
        identity?.storyDate ??
        (page.createdAt
          ? new Date(page.createdAt).toISOString().slice(0, 10)
          : ''),
      title: page.title,
      pageId: page.id,
      decision: 'published',
      reason: '',
      sourceUrl: identity?.sourceUrl ?? undefined,
    };
  }

  private async rollbackGrouping(
    user: User,
    workspaceId: string,
    snapshots: Array<{
      pageId: string;
      parentPageId: string | null;
      position: string | null;
    }>,
    topic: Page | null,
    topicBefore: { id: string; content: unknown } | null,
    backlogBefore: { id: string; content: unknown },
    createdTopicId: string | null,
  ): Promise<void> {
    await this.rollbackDomain(user, snapshots, topicBefore, backlogBefore);
    if (createdTopicId) {
      try {
        await this.pageService.removePage(createdTopicId, user.id, workspaceId);
      } catch {
        // best effort
      }
    }
  }

  private async rollbackDomain(
    user: User,
    snapshots: Array<{
      pageId: string;
      parentPageId: string | null;
      position: string | null;
    }>,
    primaryBefore: { id: string; content: unknown } | null,
    backlogBefore: { id: string; content: unknown } | null,
  ): Promise<void> {
    for (const snapshot of snapshots) {
      try {
        const page = await this.pageRepo.findById(snapshot.pageId);
        if (!page) continue;
        const position =
          snapshot.position ??
          (await this.pageService.nextPagePosition(
            page.spaceId,
            snapshot.parentPageId ?? undefined,
          ));
        await this.pageService.movePage(
          {
            pageId: snapshot.pageId,
            parentPageId: snapshot.parentPageId,
            position,
          },
          page,
        );
      } catch {
        // best effort
      }
    }

    for (const before of [primaryBefore, backlogBefore]) {
      if (!before) continue;
      try {
        // Flush the restored content too, so a read immediately after a
        // rolled-back operation sees the pre-operation revision.
        await this.writePageContent(before.id, before.content as object, user);
      } catch {
        // best effort
      }
    }
  }

  private async findExistingByIdentity(
    workspaceId: string,
    identity: McpPageIdentity,
  ) {
    if (identity.idempotencyKey) {
      const byKey = await this.metaRepo.findByIdempotencyKey(
        workspaceId,
        identity.idempotencyKey,
      );
      if (byKey) return byKey;
    }
    if (identity.storyHash) {
      const byStory = await this.metaRepo.findByStoryHash(
        workspaceId,
        identity.storyHash,
      );
      if (byStory) return byStory;
    }
    if (identity.sourceUrl) {
      const byUrl = await this.metaRepo.findBySourceUrl(
        workspaceId,
        identity.sourceUrl,
      );
      if (byUrl.length > 0) {
        return byUrl.sort(
          (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
        )[0];
      }
    }
    return null;
  }

  private async mutationResult(page: Page, content: unknown) {
    const revision = pageRevision(page, content);
    const space = await this.spaceRepo.findById(page.spaceId, page.workspaceId);
    return {
      pageId: page.id,
      id: page.id,
      slugId: page.slugId,
      title: page.title,
      spaceId: page.spaceId,
      parentPageId: page.parentPageId,
      position: page.position,
      revision: revision.revision,
      contentHash: revision.contentHash,
      publicUrl: pagePublicUrl(
        this.environmentService.getAppUrl(),
        space?.slug,
        page.slugId,
      ),
    };
  }

  private async getPage(pageId: string, includeContent: boolean): Promise<Page> {
    const page = await this.pageRepo.findById(pageId, { includeContent });
    if (!page || page.deletedAt) throw pageNotFound(pageId);
    return page;
  }

  private assertWrittenPages(
    pages: Array<Page | null>,
    expectedRevisions: Map<string, string>,
  ): void {
    for (const page of pages) {
      if (!page) continue;
      const expected = expectedRevisions.get(page.id);
      if (expected) this.assertRevision(page, page.content, expected);
    }
  }

  private assertRevision(
    page: Page,
    content: unknown,
    expectedRevision: string,
  ): PageRevision {
    const actual = pageRevision(page, content);
    if (actual.revision !== expectedRevision) {
      throw revisionConflict(expectedRevision, actual.revision);
    }
    return actual;
  }

  private async revisionMap(
    ids: string[],
  ): Promise<Map<string, PageRevision & { createdAt?: Date }>> {
    const result = new Map<string, PageRevision & { createdAt?: Date }>();
    if (ids.length === 0) return result;
    const rows = await this.db
      .selectFrom('pages')
      .select([
        'id',
        'slugId',
        'title',
        'icon',
        'parentPageId',
        'position',
        'spaceId',
        'content',
        'createdAt',
      ])
      .where('id', 'in', ids)
      .execute();
    for (const row of rows) {
      result.set(row.id, {
        ...pageRevision(row as unknown as Page, row.content),
        createdAt: row.createdAt,
      });
    }
    return result;
  }

  private async identityMap(ids: string[]) {
    const map = new Map<string, any>();
    const rows = await this.metaRepo.findManyByPageIds(ids);
    for (const row of rows) map.set(row.pageId, row);
    return map;
  }

  private async pageSubtreeIds(
    rootPageId: string,
    spaceId: string,
  ): Promise<string[]> {
    const rows = await this.db
      .withRecursive('mcp_subtree', (db) =>
        db
          .selectFrom('pages')
          .select('id')
          .where('id', '=', rootPageId)
          .where('spaceId', '=', spaceId)
          .where('deletedAt', 'is', null)
          .unionAll((exp) =>
            exp
              .selectFrom('pages as p')
              .innerJoin('mcp_subtree as t', 't.id', 'p.parentPageId')
              .select('p.id')
              .where('p.spaceId', '=', spaceId)
              .where('p.deletedAt', 'is', null),
          ),
      )
      .selectFrom('mcp_subtree')
      .select('id')
      .execute();
    return rows.map((row) => row.id);
  }

  private async getVisibleSibling(
    page: Page,
    user: User,
    direction: 'previous' | 'next',
  ) {
    const sibling = await this.findSibling(page, direction);
    if (!sibling) return null;

    try {
      await this.pageAccessService.validateCanView(sibling, user);
    } catch {
      return null;
    }

    const revision = sibling.content
      ? pageRevision(sibling, sibling.content)
      : null;

    return {
      id: sibling.id,
      slugId: sibling.slugId,
      title: sibling.title,
      icon: sibling.icon,
      position: sibling.position,
      parentPageId: sibling.parentPageId,
      revision: revision?.revision ?? null,
      contentHash: revision?.contentHash ?? null,
    };
  }

  private async findSibling(
    page: Page,
    direction: 'previous' | 'next',
  ): Promise<Page | undefined> {
    if (!page.position) return undefined;

    let query = this.db
      .selectFrom('pages')
      .select([
        'id',
        'slugId',
        'title',
        'icon',
        'position',
        'parentPageId',
        'spaceId',
        'content',
        'createdAt',
        'updatedAt',
        'deletedAt',
      ])
      .where('spaceId', '=', page.spaceId)
      .where('deletedAt', 'is', null)
      .where('id', '!=', page.id);

    query = page.parentPageId
      ? query.where('parentPageId', '=', page.parentPageId)
      : query.where('parentPageId', 'is', null);

    const comparison =
      direction === 'previous'
        ? sql<SqlBool>`position collate "C" < ${page.position}`
        : sql<SqlBool>`position collate "C" > ${page.position}`;
    const directionSql = direction === 'previous' ? 'desc' : 'asc';

    return (await query
      .where(comparison)
      .orderBy(sql`position collate "C" ${sql.raw(directionSql)}`)
      .limit(1)
      .executeTakeFirst()) as Page | undefined;
  }

  private assertScope(required: McpTokenScope, scopes: McpTokenScope[]): void {
    if (required === 'read') {
      if (!scopes.includes('read') && !scopes.includes('write')) {
        throw new ForbiddenException('insufficient_scope');
      }
      return;
    }

    if (!scopes.includes('write')) {
      throw new ForbiddenException('insufficient_scope');
    }
  }
}

function readIdentity(args: Record<string, unknown>): McpPageIdentity {
  const identity =
    args.identity && typeof args.identity === 'object' && !Array.isArray(args.identity)
      ? (args.identity as Record<string, unknown>)
      : {};
  return {
    sourceUrl:
      optionalString(identity.sourceUrl, 'identity.sourceUrl') ?? null,
    storyHash:
      optionalString(identity.storyHash, 'identity.storyHash') ?? null,
    storyDate:
      optionalString(identity.storyDate, 'identity.storyDate') ?? null,
    batchId: optionalString(identity.batchId, 'identity.batchId') ?? null,
    idempotencyKey:
      optionalString(args.idempotencyKey, 'idempotencyKey') ??
      optionalString(identity.idempotencyKey, 'identity.idempotencyKey') ??
      null,
  };
}

function hasIdentity(identity: McpPageIdentity): boolean {
  return Boolean(
    identity.sourceUrl ||
      identity.storyHash ||
      identity.storyDate ||
      identity.batchId ||
      identity.idempotencyKey,
  );
}

function identityPayload(identity: any) {
  return {
    sourceUrl: identity.sourceUrl ?? null,
    storyHash: identity.storyHash ?? null,
    storyDate: identity.storyDate ?? null,
    batchId: identity.batchId ?? null,
    idempotencyKey: identity.idempotencyKey ?? null,
  };
}

function pageSummary(
  page: Page,
  spaceSlug: string | undefined,
  appUrl: string,
) {
  return {
    id: page.id,
    slugId: page.slugId,
    title: page.title,
    icon: page.icon,
    spaceId: page.spaceId,
    parentPageId: page.parentPageId,
    position: page.position,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    publicUrl: pagePublicUrl(appUrl, spaceSlug, page.slugId),
  };
}

function normalizeLink(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function buildInitialTopicMarkdown(title: string): string {
  return [
    `# ${title}`,
    '',
    '## Kontextus',
    '',
    '- **Típus**:',
    '- **Miért ZO**:',
    '- **Időablak**:',
    '- **Kapcsolódó epizódok/callback**:',
    '',
    `## ${title}`,
    '',
    '| Dátum | Cím | Döntés | Miért / ZO szög | Forrás |',
    '| --- | --- | --- | --- | --- |',
  ].join('\n');
}

function readObjectArray(
  value: unknown,
  name: string,
): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestException(`${name} must be an array`);
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestException(`${name}[${index}] must be an object`);
    }
    return item as Record<string, unknown>;
  });
}

function readStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BadRequestException(`${name} must be a non-empty array`);
  }
  return value.map((item, index) => requireString(item, `${name}[${index}]`));
}

function readRemoveArray(value: unknown): Array<string | TableRowValue> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestException('remove must be an array');
  return value.map((item, index) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestException(`remove[${index}] must be a string or object`);
    }
    // The caller resolves pageId -> publicUrl before turning this into a key.
    return readTableRowValue(item as Record<string, unknown>);
  });
}

function readTableRowValue(input: Record<string, unknown>): TableRowValue {
  return {
    key: optionalString(input.key, 'key'),
    date: optionalString(input.date, 'date'),
    title: optionalString(input.title, 'title'),
    topic: optionalString(input.topic, 'topic'),
    decision: optionalString(input.decision, 'decision'),
    reason: optionalString(input.reason, 'reason'),
    pageId: optionalString(input.pageId, 'pageId'),
    url: optionalString(input.url, 'url'),
    sourceUrl: optionalString(input.sourceUrl, 'sourceUrl'),
    sourceLabel: optionalString(input.sourceLabel, 'sourceLabel'),
  };
}

function readSort(value: unknown): 'date_asc' | 'date_desc' | 'none' {
  if (value === undefined || value === null) return 'date_desc';
  if (value === 'date_asc' || value === 'date_desc' || value === 'none') {
    return value;
  }
  throw new BadRequestException('sort must be date_asc, date_desc, or none');
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequestException(`${name} is required`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BadRequestException(`${name} must be a string`);
  return value;
}

function optionalNullableString(
  value: unknown,
  name: string,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireString(value, name);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new BadRequestException('value must be boolean');
  return value;
}

function optionalInt(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readExpectedRevisions(value: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (value === undefined || value === null) return result;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('expectedRevisions must be an object');
  }
  for (const [pageId, revision] of Object.entries(value)) {
    if (typeof revision !== 'string' || revision.length === 0) {
      throw new BadRequestException(
        `expectedRevisions[${pageId}] must be a string`,
      );
    }
    result.set(pageId, revision);
  }
  return result;
}

function readOperation(value: unknown): ContentOperation {
  if (value === undefined || value === null) return 'replace';
  if (value === 'replace' || value === 'append' || value === 'prepend') return value;
  throw new BadRequestException('operation must be replace, append, or prepend');
}

function readContentFormat(value: unknown): 'markdown' | 'prosemirror' {
  if (value === undefined || value === null || value === 'markdown') return 'markdown';
  if (value === 'prosemirror') return 'prosemirror';
  throw new McpToolError(
    'INVALID_ARGUMENT',
    'format must be "markdown" or "prosemirror"',
    { format: value ?? null },
  );
}

function assertProsemirrorOnlyArgs(
  args: Record<string, unknown>,
  keys: readonly string[],
): void {
  const present = keys.filter(
    (key) => args[key] !== undefined && args[key] !== null,
  );
  if (present.length === 0) return;
  throw new McpToolError(
    'INVALID_ARGUMENT',
    `${present.join(', ')} cannot be used with format="prosemirror"`,
    { arguments: present, format: 'prosemirror' },
  );
}

interface MarkdownRange {
  start?: number;
  end?: number;
  partial: boolean;
}

function readRange(args: Record<string, unknown>): MarkdownRange {
  const hasStart = args.start !== undefined && args.start !== null;
  const hasEnd = args.end !== undefined && args.end !== null;
  const hasOffset = args.offset !== undefined && args.offset !== null;
  const hasLength = args.length !== undefined && args.length !== null;

  if (!hasStart && !hasEnd && !hasOffset && !hasLength) {
    return { partial: false };
  }

  const start = hasStart
    ? requireNonNegativeInt(args.start, 'start')
    : hasOffset
      ? requireNonNegativeInt(args.offset, 'offset')
      : 0;
  const end = hasEnd
    ? requireNonNegativeInt(args.end, 'end')
    : hasLength
      ? start + requireNonNegativeInt(args.length, 'length')
      : undefined;

  return { start, end, partial: true };
}

function sliceMarkdown(markdown: string, args: Record<string, unknown>) {
  const range = readRange(args);
  if (!range.partial) {
    return { content: markdown, full: true, start: 0, end: markdown.length, length: markdown.length, truncated: false };
  }

  const start = clamp(range.start ?? 0, 0, markdown.length);
  const end = clamp(range.end ?? markdown.length, start, markdown.length);
  return {
    content: markdown.slice(start, end),
    full: start === 0 && end === markdown.length,
    start,
    end,
    length: markdown.length,
    truncated: start > 0 || end < markdown.length,
  };
}

function buildWrittenMarkdown(current: string, content: string, operation: ContentOperation, range: MarkdownRange): string {
  if (range.partial) {
    const start = clamp(range.start ?? 0, 0, current.length);
    const end = clamp(range.end ?? current.length, start, current.length);
    return current.slice(0, start) + content + current.slice(end);
  }

  if (operation === 'append') return current + content;
  if (operation === 'prepend') return content + current;
  return content;
}

function requireNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new BadRequestException(`${name} must be a non-negative integer`);
  }
  return value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
