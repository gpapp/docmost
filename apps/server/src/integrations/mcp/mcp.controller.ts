import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpToolRegistry } from './mcp-tool-registry';
import { McpTokenScope } from './mcp-token.service';

const JSON_RPC_VERSION = '2.0';
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const TOOL_ERROR = -32010;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

@Controller('mcp')
@SkipTransform()
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly logger = new Logger(McpController.name);

  constructor(private readonly mcpToolRegistry: McpToolRegistry) {}

  @Post()
  @SkipTransform()
  @HttpCode(HttpStatus.OK)
  async handle(@Req() req: any, @Body() body: unknown) {
    if (!isJsonRpcRequest(body)) {
      return jsonRpcError(INVALID_REQUEST, 'Invalid Request', null);
    }

    const request = body as JsonRpcRequest;
    const id = request.id ?? null;
    const isNotification = request.id === undefined;

    if (request.jsonrpc !== JSON_RPC_VERSION) {
      return jsonRpcError(INVALID_REQUEST, 'Invalid Request', id);
    }

    const method = request.method;
    if (typeof method !== 'string' || method.length === 0) {
      return jsonRpcError(INVALID_REQUEST, 'Invalid Request', id);
    }

    if (isNotification) {
      // JSON-RPC notifications never produce a response; dispatch failures
      // must not bubble up as error responses to the caller.
      try {
        await this.dispatch(method, request.params, req);
      } catch (err: any) {
        this.logger.warn(`Notification ${method} failed: ${err?.message ?? err}`);
      }
      return null;
    }

    try {
      const result = await this.dispatch(method, request.params, req);
      return { jsonrpc: JSON_RPC_VERSION, id, result };
    } catch (err: any) {
      if (err?.mcpCode) {
        return jsonRpcErrorWithData(
          TOOL_ERROR,
          err.message ?? 'Tool error',
          id,
          { code: err.mcpCode, details: err.details ?? null },
        );
      }
      if (err?.code === INVALID_PARAMS || err?.code === INVALID_REQUEST) {
        return jsonRpcError(err.code, err.message ?? 'Invalid params', id);
      }
      const status =
        typeof err?.getStatus === 'function' ? err.getStatus() : undefined;
      if (status === 400) {
        return jsonRpcErrorWithData(
          INVALID_PARAMS,
          err.message ?? 'Invalid params',
          id,
          { code: 'INVALID_ARGUMENT' },
        );
      }
      if (status === 409) {
        return jsonRpcErrorWithData(
          TOOL_ERROR,
          err.message ?? 'Conflict',
          id,
          { code: 'CONFLICT' },
        );
      }
      if (err?.name === 'NotFoundException') {
        return jsonRpcError(METHOD_NOT_FOUND, err.message ?? 'Not found', id);
      }
      if (err?.name === 'ForbiddenException') {
        return jsonRpcError(INVALID_REQUEST, err.message ?? 'Forbidden', id);
      }
      return jsonRpcError(INTERNAL_ERROR, err?.message ?? 'Internal error', id);
    }
  }

  private async dispatch(method: string, params: unknown, req: any): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'docmost-mcp-token-server', version: '0.1.0' },
        };
      case 'ping':
        return {};
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'tools/list':
        return { tools: this.mcpToolRegistry.listTools() };
      case 'tools/call':
        return this.handleToolCall(params, req);
      case 'resources/list':
        return { resources: [] };
      case 'prompts/list':
        return { prompts: [] };
      default:
        throw { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` };
    }
  }

  private async handleToolCall(params: unknown, req: any): Promise<unknown> {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw { code: INVALID_PARAMS, message: 'Invalid params' };
    }

    const p = params as {
      name?: unknown;
      arguments?: unknown;
      _meta?: unknown;
    };

    if (typeof p.name !== 'string' || p.name.length === 0) {
      throw { code: INVALID_PARAMS, message: 'Invalid params: name required' };
    }

    const args = normalizeArguments(p.arguments);
    if (args === null) {
      throw { code: INVALID_PARAMS, message: 'Invalid params: arguments must be an object' };
    }

    const scopes = getScopes(req);
    const result = await this.mcpToolRegistry.callTool(p.name, args, {
      request: req,
      scopes,
    });

    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
      isError: false,
    };
  }
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeArguments(value: unknown): Record<string, unknown> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function getScopes(req: any): McpTokenScope[] {
  const scopes = req.mcpScopes ?? req.user?.mcpToken?.scopes ?? [];
  return Array.isArray(scopes) ? scopes : [];
}

function jsonRpcError(code: number, message: string, id: string | number | null) {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message } };
}

function jsonRpcErrorWithData(
  code: number,
  message: string,
  id: string | number | null,
  data: unknown,
) {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message, data } };
}
