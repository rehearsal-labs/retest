import { defineHandler } from 'nuxt/server';
import { getSearchIndex } from '../../shared/docs-source';

export default defineHandler((event) => {
  event.res.headers.set('content-type', 'application/json; charset=utf-8');
  return getSearchIndex();
});
