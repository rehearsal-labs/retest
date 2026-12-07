import type { DocsManifest } from '~~/shared/docs-types';

const EMPTY_MANIFEST: DocsManifest = {
  version: '0.0.0',
  hasIndexPage: false,
  sections: [],
  pages: [],
};

export function loadDocsManifest() {
  return useAsyncData<DocsManifest>(
    'docs-manifest',
    () => $fetch<DocsManifest>('/api/docs-manifest'),
    { default: () => EMPTY_MANIFEST },
  );
}

export function useDocsManifest() {
  const { data } = useNuxtData<DocsManifest>('docs-manifest');
  return computed(() => data.value ?? EMPTY_MANIFEST);
}

export function useDocsSearchOpen() {
  return useState<boolean>('docs-search-open', () => false);
}
