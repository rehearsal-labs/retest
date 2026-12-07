import { defineHandler } from 'nuxt/server';
import { getDocPage } from '../../shared/docs-source';

export default defineHandler((event) => {
  const slug = event.url.searchParams.get('slug') ?? '';
  const page = getDocPage(slug);
  if (!page) {
    event.res.status = 404;
    return { error: 'Page not found' };
  }
  return page;
});
