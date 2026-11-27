import { randomBytes } from 'node:crypto';

export type TableKind = 'backlog' | 'topic';

export const BACKLOG_COLUMNS = [
  'Dátum',
  'Téma',
  'Döntés',
  'Miért / ZO szög',
] as const;

export const TOPIC_COLUMNS = [
  'Dátum',
  'Cím',
  'Döntés',
  'Miért / ZO szög',
  'Forrás',
] as const;

export interface TableCellValue {
  text: string;
  href?: string | null;
}

export interface TableRowValue {
  key?: string;
  date?: string;
  topic?: string;
  title?: string;
  decision?: string;
  reason?: string;
  pageId?: string;
  url?: string;
  sourceUrl?: string;
  sourceLabel?: string;
}

export function columnsFor(kind: TableKind): readonly string[] {
  return kind === 'backlog' ? BACKLOG_COLUMNS : TOPIC_COLUMNS;
}

export function findFirstTable(node: any): any | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (node.type === 'table') return node;
  if (!Array.isArray(node.content)) return undefined;
  for (const child of node.content) {
    const found = findFirstTable(child);
    if (found) return found;
  }
  return undefined;
}

export function replaceFirstTable(node: any, replacement: any): any {
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'table') return replacement;
  if (!Array.isArray(node.content)) return node;

  let changed = false;
  const content = node.content.map((child: any) => {
    const next = replaceFirstTable(child, replacement);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, content } : node;
}

export function readTable(table: any): {
  headers: string[];
  rows: TableCellValue[][];
} {
  const rowNodes = Array.isArray(table?.content) ? table.content : [];
  const headerRow = rowNodes[0];
  const headers = Array.isArray(headerRow?.content)
    ? headerRow.content.map((cell: any) => cellText(cell))
    : [];
  const rows = rowNodes
    .slice(1)
    .filter((row: any) => Array.isArray(row?.content))
    .map((row: any) => row.content.map((cell: any) => cellValue(cell)));
  return { headers, rows };
}

export function cellText(cell: any): string {
  if (!cell || typeof cell !== 'object') return '';
  return collectText(cell).trim();
}

function collectText(node: any): string {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  if (!Array.isArray(node.content)) return '';
  return node.content.map((child: any) => collectText(child)).join('');
}

export function cellValue(cell: any): TableCellValue {
  const text = cellText(cell);
  let href: string | null = null;
  walk(cell, (node) => {
    if (href || !Array.isArray(node.marks)) return;
    for (const mark of node.marks) {
      if (mark?.type === 'link' && typeof mark.attrs?.href === 'string') {
        href = mark.attrs.href;
        return;
      }
    }
  });
  return { text, href };
}

function walk(node: any, visit: (node: any) => void): void {
  if (!node || typeof node !== 'object') return;
  visit(node);
  if (Array.isArray(node.content)) {
    for (const child of node.content) walk(child, visit);
  }
}

export function tableKindColumns(kind: TableKind): readonly string[] {
  return columnsFor(kind);
}

export function assertTableSchema(
  kind: TableKind,
  headers: string[],
): void {
  const expected = columnsFor(kind);
  const actual = headers.map((header) => header.trim().toLowerCase());
  const wanted = expected.map((header) => header.trim().toLowerCase());
  if (actual.length !== wanted.length || actual.some((value, index) => value !== wanted[index])) {
    throw new Error(
      `Unexpected ${kind} table schema: expected ${expected.join(' | ')}, got ${headers.join(' | ')}`,
    );
  }
}

export function urlRowKey(url: string): string {
  return `url:${normalizeUrl(url)}`;
}

function textRowKey(
  kind: TableKind,
  cells: TableCellValue[],
  includeDate = true,
): string {
  const titleIndex = 1;
  const title = (cells[titleIndex]?.text ?? '').trim().toLowerCase();
  const date = includeDate
    ? (cells[0]?.text ?? '').trim().toLowerCase()
    : '';
  return `text:${date}|${title}`;
}

export function rowKey(
  kind: TableKind,
  cells: TableCellValue[],
): string {
  const titleIndex = 1;
  // The title link identifies a row (backlog Téma / topic Cím). Topic rows can
  // also be identified by their Forrás link when no title link is present.
  const link =
    cells[titleIndex]?.href ??
    (kind === 'topic' ? cells[4]?.href : undefined);
  if (link) return urlRowKey(link);
  return textRowKey(kind, cells);
}

/**
 * Every key an existing row can be addressed by. Used so that partial upserts
 * and removals that only carry a pageId/sourceUrl still find the right row.
 */
export function candidateRowKeys(
  kind: TableKind,
  cells: TableCellValue[],
): string[] {
  const keys = new Set<string>([
    rowKey(kind, cells),
    textRowKey(kind, cells),
    textRowKey(kind, cells, false),
  ]);
  for (const cell of cells) {
    if (cell?.href) keys.add(urlRowKey(cell.href));
  }
  return [...keys];
}

export function explicitRowKey(
  kind: TableKind,
  input: TableRowValue,
  resolvedPageUrl?: string | null,
): string {
  if (input.key) return input.key;
  const link = input.url ?? input.sourceUrl ?? resolvedPageUrl ?? undefined;
  if (link) return urlRowKey(link);
  const title = (kind === 'backlog' ? input.topic : input.title) ?? '';
  const cells: TableCellValue[] = [
    { text: input.date ?? '' },
    { text: title },
  ];
  return textRowKey(kind, cells);
}

export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

export function buildTable(
  kind: TableKind,
  existingTable: any,
  rows: TableCellValue[][],
): any {
  const headers = columnsFor(kind);
  const tableAttrs =
    existingTable?.attrs && typeof existingTable.attrs === 'object'
      ? existingTable.attrs
      : { dir: 'auto' };
  const headerCells = headers.map((header) => makeCell(header, true));
  const content = [
    { type: 'tableRow', attrs: { dir: 'auto' }, content: headerCells },
    ...rows.map((cells) => ({
      type: 'tableRow',
      attrs: { dir: 'auto' },
      content: cells.map((cell) => makeCell(cell.text, false, cell.href)),
    })),
  ];
  return { ...(existingTable ?? {}), type: 'table', attrs: tableAttrs, content };
}

export function makeCell(
  text: string,
  header: boolean,
  href?: string | null,
): any {
  const node: any = {
    type: 'text',
    text: text ?? '',
  };
  if (href) {
    node.marks = [linkMark(href)];
  }
  const paragraph: any = {
    type: 'paragraph',
    attrs: { id: paragraphId(), dir: 'auto', indent: 0 },
  };
  if (text) paragraph.content = [node];
  return {
    type: header ? 'tableHeader' : 'tableCell',
    attrs: { dir: 'auto', colspan: 1, rowspan: 1 },
    content: [paragraph],
  };
}

export function linkMark(href: string): any {
  return {
    type: 'link',
    attrs: {
      rel: 'noopener noreferrer nofollow',
      href,
      class: null,
      title: null,
      target: '_blank',
      internal: false,
      integrationProvider: null,
    },
  };
}

function paragraphId(): string {
  return randomBytes(7).toString('hex').slice(0, 12);
}

export function expectedColumns(kind: TableKind): readonly string[] {
  return columnsFor(kind);
}

export function mergeRows(
  kind: TableKind,
  existing: TableCellValue[][],
  upserts: Array<{ key: string; cells: TableCellValue[] }>,
  removes: string[],
  sort: 'date_asc' | 'date_desc' | 'none',
): TableCellValue[][] {
  const merged = new Map<string, TableCellValue[]>();
  const primaryByCandidate = new Map<string, string>();
  for (const cells of existing) {
    const key = rowKey(kind, cells);
    merged.set(key, cells.map((cell) => ({ ...cell })));
    for (const candidate of candidateRowKeys(kind, cells)) {
      primaryByCandidate.set(candidate, key);
    }
  }

  for (const remove of removes) {
    const normalized = normalizeRemoveKey(remove);
    const primary = primaryByCandidate.get(normalized);
    if (primary) {
      merged.delete(primary);
      continue;
    }
    for (const [key, cells] of merged) {
      if (
        candidateRowKeys(kind, cells).some(
          (candidate) => normalizeRemoveKey(candidate) === normalized,
        )
      ) {
        merged.delete(key);
      }
    }
  }

  for (const upsert of upserts) {
    // A row addressed by a url/text alias must replace the existing row rather
    // than creating a duplicate with a different primary key.
    const primary = primaryByCandidate.get(upsert.key);
    merged.set(
      primary ?? upsert.key,
      upsert.cells.map((cell) => ({ ...cell })),
    );
  }

  const rows = [...merged.values()];
  if (sort !== 'none') {
    rows.sort((a, b) => {
      const left = (a[0]?.text ?? '').trim();
      const right = (b[0]?.text ?? '').trim();
      const comparison = left.localeCompare(right);
      return sort === 'date_desc' ? -comparison : comparison;
    });
  }
  return rows;
}

function normalizeRemoveKey(value: string): string {
  if (value.startsWith('text:') || value.startsWith('url:')) {
    return value.startsWith('url:')
      ? `url:${normalizeUrl(value.slice(4))}`
      : value;
  }
  return value;
}
