import { defineHandler } from 'nuxt/server';
import { getDocsManifest } from '../../shared/docs-source';

export default defineHandler(() => getDocsManifest());
