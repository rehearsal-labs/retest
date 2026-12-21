import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { DOCS_REDIRECTS, getPrerenderRoutes, readPackageFacts } from './shared/docs-source.ts';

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
        // Retest's mark at the sizes rehearsal.dev serves its own: a browser
        // fetches the one nearest the size it draws, a 1 to 3 KB file for a
        // tab. favicon.ico stays for clients that ask for it by name.
        { rel: 'icon', type: 'image/png', href: '/favicon-16.png', sizes: '16x16' },
        { rel: 'icon', type: 'image/png', href: '/favicon-32.png', sizes: '32x32' },
        { rel: 'icon', type: 'image/png', href: '/favicon-48.png', sizes: '48x48' },
        { rel: 'icon', type: 'image/png', href: '/favicon-192.png', sizes: '192x192' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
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

  // `/docs` opens the first guide, and the old addresses lead to the pages
  // that took their place. A generated site writes each as a page that moves on.
  routeRules: Object.fromEntries(Object.entries(DOCS_REDIRECTS).map(([from, to]) => [
    from,
    { redirect: { to, statusCode: 301 as const } },
  ])),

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
