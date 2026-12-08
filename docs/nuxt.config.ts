import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { getPrerenderRoutes, readPackageFacts } from './shared/docs-source.ts';

const currentDir = dirname(fileURLToPath(import.meta.url));
const STYLESHEET_LINK = /<link rel="stylesheet" href="(\/_nuxt\/[^"]+\.css)"[^>]*>/g;
const RELATIVE_CSS_URL = /url\((\.\.?\/[^)]+)\)/g;
const packageFacts = readPackageFacts();

export default defineNuxtConfig({
  devtools: {
    enabled: false,
  },

  runtimeConfig: {
    public: {
      version: packageFacts.version,
      nodeVersion: packageFacts.nodeVersion,
      playwrightVersion: packageFacts.playwrightVersion,
    },
  },

  experimental: {
    viteEnvironmentApi: true,
    typescriptPlugin: true,
  },

  typescript: {
    includeWorkspace: false,
  },

  future: {
    compatibilityVersion: 5,
  },

  // Every component is named by its file alone, the way the design system's
  // are: Button, DocsShell, RetestNav.
  components: [
    { path: join(currentDir, './app/components'), pathPrefix: false, extensions: ['.vue'] },
  ],

  app: {
    head: {
      htmlAttrs: { lang: 'en' },
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
        { rel: 'preload', as: 'font', type: 'font/woff2', href: '/fonts/geist-latin-wght-normal.woff2', crossorigin: 'anonymous' },
      ],
      script: [
        // Sections below the opening fade in as they come into view, but only
        // where scripts run: this arms the hidden starting state before first
        // paint, and without it the prerendered page reads settled.
        { innerHTML: 'document.documentElement.classList.add(\'reveal-armed\')', tagPriority: 'critical' },
      ],
    },
  },

  hooks: {
    'nitro:init': (nitro) => {
      const clientDir = join(nitro.options.buildDir, 'dist/client');
      nitro.hooks.hook('prerender:generate', (route) => {
        if (!route.fileName?.endsWith('.html') || !route.contents) return;
        route.contents = route.contents.replace(STYLESHEET_LINK, (_link, href: string) => {
          const css = readFileSync(join(clientDir, href), 'utf8');
          const rooted = css.replace(RELATIVE_CSS_URL, (_url, path: string) => `url(${join(dirname(href), path)})`);
          return `<style>${rooted}</style>`;
        });
      });
    },
  },

  nitro: {
    prerender: {
      crawlLinks: false,
      routes: getPrerenderRoutes(),
      autoSubfolderIndex: false,
    },
  },

  compatibilityDate: '2025-12-15',
  css: [join(currentDir, './app/assets/css/tailwind.css')],

  vite: {
    plugins: [
      tailwindcss(),
    ],
  },

  modules: [
    '@nuxtjs/color-mode',
    '@vueuse/nuxt',
    'motion-v/nuxt',
  ],

  colorMode: {
    classSuffix: '',
    preference: 'system',
    fallback: 'light',
  },
});
