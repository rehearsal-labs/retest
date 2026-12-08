import { defineHandler } from 'nuxt/server';
import { getLlmsFull } from '../../shared/docs-source';

export default defineHandler((event) => {
  event.res.headers.set('content-type', 'text/plain; charset=utf-8');
  return getLlmsFull();
});
