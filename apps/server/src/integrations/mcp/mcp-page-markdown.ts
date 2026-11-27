import { htmlToMarkdown } from '@docmost/editor-ext';
import { generateHTML } from '../../common/helpers/prosemirror/html';
import { templateExtensions } from '../../collaboration/collaboration.util';
import { getProsemirrorContent } from '../../common/helpers/prosemirror/utils';

export function prosemirrorToMarkdown(content: unknown): string {
  const prosemirrorJson = getProsemirrorContent(content);
  const html = generateHTML(prosemirrorJson, templateExtensions);
  return htmlToMarkdown(html.replace(/<colgroup[^>]*>[\s\S]*?<\/colgroup>/gim, ''));
}
