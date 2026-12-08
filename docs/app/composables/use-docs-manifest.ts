import type { DocsManifest } from '~~/shared/docs-types';

function emptyManifest(version: string): DocsManifest {
  return {
    version,
    hasIndexPage: false,
    sections: [],
    pages: [],
  };
}

export function loadDocsManifest() {
  const version = String(useRuntimeConfig().public.version || '0.0.0');
  return useAsyncData<DocsManifest>(
    'docs-manifest',
    () => $fetch<DocsManifest>('/docs-manifest.json'),
    { default: () => emptyManifest(version) },
  );
}

export function useDocsManifest() {
  const version = String(useRuntimeConfig().public.version || '0.0.0');
  const { data } = useNuxtData<DocsManifest>('docs-manifest');
  return computed(() => data.value ?? emptyManifest(version));
}

export function useDocsSearchOpen() {
  return useState<boolean>('docs-search-open', () => false);
}
