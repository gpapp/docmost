import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module';
import { PageModule } from '../../core/page/page.module';
import { SearchModule } from '../../core/search/search.module';
import { SpaceModule } from '../../core/space/space.module';
import { CaslModule } from '../../core/casl/casl.module';
import { PageAccessModule } from '../../core/page/page-access/page-access.module';
import { EnvironmentModule } from '../environment/environment.module';
import { AuthModule } from '../../core/auth/auth.module';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';
import { McpTokenController } from './mcp-token.controller';
import { McpTokenRepo } from './mcp-token.repo';
import { McpTokenService } from './mcp-token.service';
import { McpToolRegistry } from './mcp-tool-registry';
import { McpPageMetaRepo } from './mcp-meta.repo';
import { McpOperationRepo } from './mcp-operation.repo';
import { CollaborationModule } from '../../collaboration/collaboration.module';

@Module({
  imports: [DatabaseModule, EnvironmentModule, AuthModule, PageModule, SearchModule, SpaceModule, CaslModule, PageAccessModule, CollaborationModule],
  controllers: [McpTokenController, McpController],
  providers: [
    McpTokenRepo,
    McpTokenService,
    McpAuthGuard,
    McpPageMetaRepo,
    McpOperationRepo,
    McpToolRegistry,
  ],
  exports: [McpTokenService],
})
export class McpModule {}
