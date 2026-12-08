import { defineHandler } from 'nuxt/server';
import { getDocMarkdownByPath } from '../../shared/docs-source';

export default defineHandler((event) => {
  const path = event.url.pathname;
  if (!path.endsWith('.md')) return;
  const markdown = getDocMarkdownByPath(path);
  if (!markdown) return;
  event.res.headers.set('content-type', 'text/markdown; charset=utf-8');
  return markdown;
});
