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
import { prosemirrorToMarkdown } from './mcp-page-markdown';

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
    description: 'Read full or partial page content as markdown.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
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
    name: 'read_page_prosemirror',
    description: 'Read the full raw ProseMirror JSON document of a page.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_page',
    description: 'Write full or partial markdown content to a page.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        content: { type: 'string' },
        operation: { type: 'string', enum: ['replace', 'append', 'prepend'] },
        start: { type: 'number', minimum: 0 },
        end: { type: 'number', minimum: 0 },
        offset: { type: 'number', minimum: 0 },
        length: { type: 'number', minimum: 0 },
      },
      required: ['pageId', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_page_prosemirror',
    description: 'Replace the full raw ProseMirror JSON document of a page.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        content: { type: 'object', additionalProperties: true },
      },
      required: ['pageId', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_page',
    description: 'Create a page with markdown content.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: { type: 'string' },
        parentPageId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['spaceId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_child_pages',
    description: 'List the direct child pages of a page, ordered by their position.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_page_metadata',
    description:
      'Get page metadata, breadcrumbs, and the immediate previous/next sibling positions.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_page',
    description:
      'Move or reorder a page within its space. Omit parentPageId to keep the current parent. Use beforePageId or afterPageId to place the page next to a sibling, or pass a raw fractional position.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        parentPageId: {
          type: ['string', 'null'],
          description: 'Target parent page. Null moves the page to the space root.',
        },
        beforePageId: { type: 'string' },
        afterPageId: { type: 'string' },
        position: { type: 'string' },
      },
      required: ['pageId'],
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
      case 'read_page_prosemirror':
        return this.readPageProsemirror(args, ctx);
      case 'write_page':
        return this.writePage(args, ctx);
      case 'write_page_prosemirror':
        return this.writePageProsemirror(args, ctx);
      case 'create_page':
        return this.createPage(args, ctx);
      case 'list_child_pages':
        return this.listChildPages(args, ctx);
      case 'get_page_metadata':
        return this.getPageMetadata(args, ctx);
      case 'move_page':
        return this.movePage(args, ctx);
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

    return this.searchService.searchPage(dto, {
      userId: user.id,
      workspaceId: workspace.id,
    });
  }

  private async readPage(args: Record<string, unknown>, ctx: McpCallContext) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanView(page, user);

    const markdown = prosemirrorToMarkdown(page.content);
    const slice = sliceMarkdown(markdown, args);

    return {
      id: page.id,
      spaceId: page.spaceId,
      title: page.title,
      contentMarkdown: slice.content,
      markdown: slice.content,
      full: slice.full,
      start: slice.start,
      end: slice.end,
      length: slice.length,
      truncated: slice.truncated,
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

    return {
      id: page.id,
      spaceId: page.spaceId,
      title: page.title,
      format: 'prosemirror',
      content: page.content,
    };
  }

  private async writePage(args: Record<string, unknown>, ctx: McpCallContext) {
    const pageId = requireString(args.pageId, 'pageId');
    const content = requireString(args.content, 'content');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, true);
    await this.pageAccessService.validateCanEdit(page, user);

    const operation = readOperation(args.operation);
    const current = prosemirrorToMarkdown(page.content);
    const partial = readRange(args);
    const markdown = buildWrittenMarkdown(current, content, operation, partial);
    const actualOperation: ContentOperation = 'replace';

    await this.pageService.updatePageContent(page.id, markdown, actualOperation, 'markdown', user);

    return { id: page.id, title: page.title, operation: actualOperation, partial: partial.partial };
  }

  private async writePageProsemirror(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const content = args.content;
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new BadRequestException('content must be a ProseMirror JSON document');
    }

    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, false);
    await this.pageAccessService.validateCanEdit(page, user);

    await this.pageService.updatePageContent(page.id, content, 'replace', 'json', user);

    return { id: page.id, title: page.title, format: 'prosemirror', written: true };
  }

  private async createPage(args: Record<string, unknown>, ctx: McpCallContext) {
    const spaceId = requireString(args.spaceId, 'spaceId');
    const title = requireString(args.title, 'title');
    const content = optionalString(args.content, 'content') ?? '';
    const parentPageId = optionalString(args.parentPageId, 'parentPageId');
    const user = ctx.request.user.user;
    const workspace = ctx.request.user.workspace;

    await this.pageAccessService.validateCanCreate(spaceId, user);
    const ability = await this.spaceAbilityFactory.createForUser(user, spaceId);
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }

    const dto: CreatePageDto = {
      spaceId,
      parentPageId,
      title,
      content,
      format: 'markdown',
    };

    const page = await this.pageService.create(user.id, workspace.id, dto);
    return { id: page.id, title: page.title, spaceId: page.spaceId, parentPageId: page.parentPageId };
  }

  private async listChildPages(
    args: Record<string, unknown>,
    ctx: McpCallContext,
  ) {
    const pageId = requireString(args.pageId, 'pageId');
    const user = ctx.request.user.user;
    const page = await this.getPage(pageId, false);
    await this.pageAccessService.validateCanView(page, user);

    const ability = await this.spaceAbilityFactory.createForUser(user, page.spaceId);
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
      page.spaceId,
      pagination,
      page.id,
      user.id,
      spaceCanEdit,
    );

    return {
      parentPageId: page.id,
      items: result.items.map((child) => ({
        id: child.id,
        slugId: child.slugId,
        title: child.title,
        icon: child.icon,
        position: child.position,
        parentPageId: child.parentPageId,
        hasChildren: child.hasChildren,
        canEdit: (child as any).canEdit,
        updatedAt: child.updatedAt,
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
      includeSpace: true,
      includeCreator: true,
      includeLastUpdatedBy: true,
      includeHasChildren: true,
    })) as PageMetadata | undefined;

    if (!page || page.deletedAt) {
      throw new NotFoundException('Page not found');
    }
    await this.pageAccessService.validateCanView(page, user);

    const [breadcrumbs, previousSibling, nextSibling] = await Promise.all([
      this.pageService.getPageBreadCrumbs(page.id),
      this.getVisibleSibling(page, user, 'previous'),
      this.getVisibleSibling(page, user, 'next'),
    ]);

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
    const page = await this.getPage(pageId, false);

    const ability = await this.spaceAbilityFactory.createForUser(user, page.spaceId);
    if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }
    await this.pageAccessService.validateCanEdit(page, user);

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

    return {
      id: page.id,
      title: page.title,
      parentPageId: targetParentId,
      position,
    };
  }

  private async getPage(pageId: string, includeContent: boolean): Promise<Page> {
    const page = await this.pageRepo.findById(pageId, { includeContent });
    if (!page || page.deletedAt) throw new NotFoundException('Page not found');
    return page;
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

    return {
      id: sibling.id,
      slugId: sibling.slugId,
      title: sibling.title,
      icon: sibling.icon,
      position: sibling.position,
      parentPageId: sibling.parentPageId,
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

function readOperation(value: unknown): ContentOperation {
  if (value === undefined || value === null) return 'replace';
  if (value === 'replace' || value === 'append' || value === 'prepend') return value;
  throw new BadRequestException('operation must be replace, append, or prepend');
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

  const start = hasStart ? requireNonNegativeInt(args.start, 'start') : hasOffset ? requireNonNegativeInt(args.offset, 'offset') : 0;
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
