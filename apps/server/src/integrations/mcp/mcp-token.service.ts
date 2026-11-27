import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EnvironmentService } from '../environment/environment.service';
import { McpToken, McpTokenRepo } from './mcp-token.repo';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PaginationOptions } from '../../database/pagination/pagination-options';

export type McpTokenScope = 'read' | 'write';

export interface CreateMcpTokenInput {
  name: string;
  scopes?: McpTokenScope[];
  expiresAt?: string | Date | null;
}

export interface McpTokenSummary {
  id: string;
  name: string;
  tokenLastFour: string;
  scopes: McpTokenScope[];
  creatorId: string;
  workspaceId: string;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatedMcpToken extends McpTokenSummary {
  token: string;
}

export interface ValidatedMcpToken {
  token: McpToken;
  scopes: McpTokenScope[];
}

const TOKEN_PREFIX = 'dmcp_';
const MCP_TOKEN_SCOPES: readonly McpTokenScope[] = ['read', 'write'];

@Injectable()
export class McpTokenService {
  constructor(
    private readonly mcpTokenRepo: McpTokenRepo,
    private readonly environmentService: EnvironmentService,
  ) {}

  generateToken(): string {
    return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  }

  hashToken(token: string): string {
    return createHmac('sha256', this.environmentService.getAppSecret())
      .update(token)
      .digest('base64url');
  }

  async create(
    creatorId: string,
    workspaceId: string,
    input: CreateMcpTokenInput,
  ): Promise<CreatedMcpToken> {
    const name = input.name?.trim();
    if (!name) {
      throw new BadRequestException('name is required');
    }

    const scopeInput =
      input.scopes === undefined || input.scopes === null
        ? ['read', 'write']
        : input.scopes;
    const scopes = this.normalizeScopes(scopeInput);
    if (scopes.length === 0) {
      throw new BadRequestException('scopes must contain at least one scope');
    }
    const expiresAt = this.parseExpiresAt(input.expiresAt);
    const token = this.generateToken();
    const tokenHash = this.hashToken(token);
    const tokenLastFour = token.slice(-4);

    const record = await this.mcpTokenRepo.insert({
      name,
      tokenHash,
      tokenLastFour,
      scopes,
      creatorId,
      workspaceId,
      expiresAt,
    });

    return { ...this.toSummary(record), token };
  }

  async list(
    workspaceId: string,
    creatorId: string,
    pagination: PaginationOptions,
  ) {
    const limit = pagination.limit ?? 20;
    const clampedLimit = Math.max(1, Math.min(100, Number.isFinite(limit) ? limit : 20));
    return this.mcpTokenRepo.findForUser(workspaceId, creatorId, {
      ...pagination,
      limit: clampedLimit,
    });
  }

  async revoke(
    id: string,
    workspaceId: string,
    creatorId: string,
  ): Promise<void> {
    const existing = await this.mcpTokenRepo.findById(id, workspaceId);
    if (!existing || existing.creatorId !== creatorId) {
      throw new NotFoundException('MCP token not found');
    }

    await this.mcpTokenRepo.revoke(id, workspaceId, new Date());
  }

  async validate(token: string): Promise<ValidatedMcpToken | null> {
    if (!token || !token.startsWith(TOKEN_PREFIX)) {
      return null;
    }

    const tokenHash = this.hashToken(token);
    const record = await this.mcpTokenRepo.findByTokenHash(tokenHash);
    if (!record) {
      return null;
    }

    if (!this.constantTimeEquals(record.tokenHash, tokenHash)) {
      return null;
    }

    if (record.revokedAt) return null;
    if (record.deletedAt) return null;
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      return null;
    }

    await this.mcpTokenRepo.touchLastUsed(record.id, new Date());
    return { token: record, scopes: this.normalizeScopes(record.scopes) };
  }

  private constantTimeEquals(a: string, b: string): boolean {
    const aBuf = Buffer.from(a);
    const bBuf = Buffer.from(b);
    if (aBuf.length !== bBuf.length) return false;
    return timingSafeEqual(aBuf, bBuf);
  }

  private normalizeScopes(scopes: unknown): McpTokenScope[] {
    const input = Array.isArray(scopes)
      ? scopes
      : typeof scopes === 'string'
        ? safeJsonParseScopes(scopes)
        : [];
    const normalized = input.filter((scope): scope is McpTokenScope =>
      MCP_TOKEN_SCOPES.includes(scope as McpTokenScope),
    );
    return Array.from(new Set(normalized));
  }

  private parseExpiresAt(expiresAt?: string | Date | null): Date | null {
    if (!expiresAt) return null;
    const date = new Date(expiresAt);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('expiresAt must be a valid date');
    }
    if (date.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    return date;
  }

  private toSummary(record: McpToken): McpTokenSummary {
    return {
      id: record.id,
      name: record.name,
      tokenLastFour: record.tokenLastFour,
      scopes: this.normalizeScopes(record.scopes),
      creatorId: record.creatorId,
      workspaceId: record.workspaceId,
      expiresAt: record.expiresAt ? new Date(record.expiresAt) : null,
      lastUsedAt: record.lastUsedAt ? new Date(record.lastUsedAt) : null,
      revokedAt: record.revokedAt ? new Date(record.revokedAt) : null,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
    };
  }
}

function safeJsonParseScopes(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
