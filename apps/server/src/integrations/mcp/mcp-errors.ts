export type McpErrorCode =
  | 'REVISION_CONFLICT'
  | 'DUPLICATE_STORY'
  | 'INVALID_TABLE_SCHEMA'
  | 'PAGE_NOT_FOUND'
  | 'SPACE_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'CONFLICT'
  | 'NOT_RESUMABLE'
  | 'OPERATION_NOT_FOUND';

export class McpToolError extends Error {
  constructor(
    readonly mcpCode: McpErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

export function revisionConflict(
  expectedRevision: string,
  actualRevision: string,
): McpToolError {
  return new McpToolError(
    'REVISION_CONFLICT',
    'The page changed since the revision supplied by the caller',
    { expectedRevision, actualRevision },
  );
}

export function pageNotFound(pageId: string): McpToolError {
  return new McpToolError('PAGE_NOT_FOUND', `Page not found: ${pageId}`, {
    pageId,
  });
}

export function invalidTableSchema(
  message: string,
  details?: Record<string, unknown>,
): McpToolError {
  return new McpToolError('INVALID_TABLE_SCHEMA', message, details);
}
