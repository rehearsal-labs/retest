import { defineHandler } from 'nuxt/server';
import { getSitemapXml } from '../../shared/docs-source';

export default defineHandler((event) => {
  event.res.headers.set('content-type', 'application/xml; charset=utf-8');
  return getSitemapXml();
});
