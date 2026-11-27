import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsArray, IsDateString, IsIn, IsOptional, IsString, Length } from 'class-validator';
import { Inject } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RequireSessionAuth } from '../../common/decorators/require-session-auth.decorator';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { AUDIT_SERVICE, IAuditService } from '../audit/audit.service';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import { User, Workspace } from '../../database/types/entity.types';
import { McpTokenScope, McpTokenService } from './mcp-token.service';

class CreateMcpTokenDto {
  @IsString()
  @Length(1, 100)
  name!: string;

  @IsOptional()
  @IsArray()
  @IsIn(['read', 'write'], { each: true })
  scopes?: McpTokenScope[];

  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;
}

class RevokeMcpTokenDto {
  @IsString()
  tokenId!: string;
}

@Controller('mcp-tokens')
@UseGuards(JwtAuthGuard)
@RequireSessionAuth()
export class McpTokenController {
  constructor(
    private readonly mcpTokenService: McpTokenService,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {}

  @Get('/')
  @HttpCode(HttpStatus.OK)
  async list(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    return this.mcpTokenService.list(workspace.id, user.id, {
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      cursor: cursor ?? null,
    } as any);
  }

  @Post('/list')
  @HttpCode(HttpStatus.OK)
  async listPost(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Body('limit') limit?: number,
    @Body('cursor') cursor?: string | null,
  ) {
    return this.mcpTokenService.list(workspace.id, user.id, {
      limit,
      cursor: cursor ?? null,
    } as any);
  }

  @Post('/create')
  @HttpCode(HttpStatus.OK)
  async create(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Body() dto: CreateMcpTokenDto,
  ) {
    const created = await this.mcpTokenService.create(user.id, workspace.id, {
      name: dto.name,
      scopes: dto.scopes,
      expiresAt: dto.expiresAt ?? null,
    });

    await this.auditService.logWithContext(
      {
        event: AuditEvent.MCP_TOKEN_CREATED,
        resourceType: AuditResource.MCP_TOKEN,
        resourceId: created.id,
        metadata: { name: created.name, scopes: created.scopes },
      },
      {
        workspaceId: workspace.id,
        actorId: user.id,
        actorType: 'user',
      },
    );

    return created;
  }

  @Post('/revoke')
  @HttpCode(HttpStatus.OK)
  async revoke(
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
    @Body() dto: RevokeMcpTokenDto,
  ) {
    await this.mcpTokenService.revoke(dto.tokenId, workspace.id, user.id);

    await this.auditService.logWithContext(
      {
        event: AuditEvent.MCP_TOKEN_REVOKED,
        resourceType: AuditResource.MCP_TOKEN,
        resourceId: dto.tokenId,
        metadata: {},
      },
      {
        workspaceId: workspace.id,
        actorId: user.id,
        actorType: 'user',
      },
    );

    return { success: true };
  }
}
