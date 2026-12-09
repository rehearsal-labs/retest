import { defineHandler } from 'nuxt/server';
import { getDocsManifest } from '../../shared/docs-source';

export default defineHandler((event) => {
  event.res.headers.set('content-type', 'application/json; charset=utf-8');
  return getDocsManifest();
});
