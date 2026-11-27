import { createHash } from 'node:crypto';
import { Page } from '../../database/types/entity.types';

export interface PageRevision {
  revision: string;
  contentHash: string;
}

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function contentHash(content: unknown): string {
  return sha256(content ?? null);
}

export function pageRevision(
  page: Pick<
    Page,
    'id' | 'title' | 'icon' | 'parentPageId' | 'position' | 'spaceId'
  >,
  content: unknown,
): PageRevision {
  const hash = contentHash(content);
  return {
    contentHash: hash,
    revision: sha256({
      id: page.id,
      spaceId: page.spaceId,
      title: page.title,
      icon: page.icon,
      parentPageId: page.parentPageId,
      position: page.position,
      contentHash: hash,
    }),
  };
}

export function pagePublicUrl(
  appUrl: string,
  spaceSlug: string | undefined,
  slugId: string,
): string | null {
  if (!spaceSlug || !slugId) return null;
  return `${appUrl.replace(/\/+$/, '')}/s/${spaceSlug}/p/${slugId}`;
}
