import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { McpTokenService } from './mcp-token.service';
import { extractBearerTokenFromHeader } from '../../common/helpers/utils';
import { UserRepo } from '../../database/repos/user/user.repo';

@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(
    private readonly mcpTokenService: McpTokenService,
    private readonly userRepo: UserRepo,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<any>();
    const response = context.switchToHttp().getResponse<any>();

    const token = extractBearerTokenFromHeader(request);
    if (!token) {
      response.header(
        'WWW-Authenticate',
        'Bearer realm="docmost", scope="read write"',
      );
      throw new UnauthorizedException('MCP token required');
    }

    const validated = await this.mcpTokenService.validate(token);
    if (!validated) {
      response.header(
        'WWW-Authenticate',
        'Bearer realm="docmost", scope="read write"',
      );
      throw new UnauthorizedException('Invalid MCP token');
    }

    const { token: mcpToken, scopes } = validated;
    const workspaceId =
      request.raw?.workspaceId ??
      request.raw?.workspace?.id ??
      mcpToken.workspaceId;
    const workspace = request.raw?.workspace ?? { id: workspaceId };

    const user = await this.userRepo.findById(mcpToken.creatorId, workspaceId);
    if (!user) {
      response.header(
        'WWW-Authenticate',
        'Bearer realm="docmost", scope="read write"',
      );
      throw new UnauthorizedException('Invalid MCP token');
    }

    request.user = {
      user,
      workspace,
      authType: 'mcp_token',
      mcpToken: { ...mcpToken, scopes },
    };

    if (request.raw) {
      request.raw.workspaceId = workspaceId;
      request.raw.workspace = workspace;
    }

    request.mcpScopes = scopes;
    request.mcpToken = mcpToken;

    return true;
  }
}
