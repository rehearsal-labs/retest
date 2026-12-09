import type { CodeTone } from './highlight.ts';
import type {
  DocCodeLanguage,
  DocGroup,
  DocHeading,
  DocMeta,
  DocPageData,
  DocSectionGroup,
  DocsManifest,
  SearchSection,
} from './docs-types.ts';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import MarkdownIt from 'markdown-it';
import { codeToCopy, highlight } from './highlight.ts';

type MarkdownToken = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];

export const SITE_ORIGIN = 'https://retest.rehearsal.dev';
export const RETEST_REPOSITORY_URL = 'https://github.com/rehearsal-labs/retest';

const USER_PAGE_ORDER = [
  'start',
  'write',
  'run',
  'verify',
  'score',
  'fix',
  'ci',
  'rules',
  'from-playwright',
  'phones-and-desktop',
  'coding-agents',
  'reference/README',
  'reference/cli',
  'reference/config',
  'reference/test-api',
  'reference/matchers',
  'reference/artifacts-and-events',
  'reference/host-api',
  'reference/support-matrix',
  'guide',
  'migrating-to-0.6',
  'compatibility/playwright',
  'compatibility/firefox',
  'compatibility/webkit',
  'compatibility/conformance',
  'compatibility/workflow-cases',
  'changelog',
] as const;

const USER_PAGE_RANK = new Map<string, number>(
  USER_PAGE_ORDER.map((slug, index) => [slug, index]),
);

const TONE_CLASS: Record<CodeTone, string> = {
  plain: '',
  keyword: 'text-code-keyword',
  string: 'text-code-string',
  function: 'text-code-function',
  property: 'text-code-property',
  number: 'text-code-number',
  type: 'text-code-type',
  comment: 'text-code-comment',
  punctuation: 'text-code-punctuation',
  command: 'text-code-function',
  flag: 'text-code-property',
  prompt: 'select-none text-code-comment',
};

const LANGUAGE_LABEL: Record<DocCodeLanguage, string> = {
  shell: 'Terminal',
  typescript: 'TypeScript',
  json: 'JSON',
  yaml: 'YAML',
  text: 'Output',
};

// Lucide's icons, drawn as the docs components draw them.
const icon = (paths: string, extra = ''): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-3.5 shrink-0${extra}" aria-hidden="true">${paths}</svg>`;
const TERMINAL_ICON = icon('<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>');
const FILE_ICON = icon('<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/>');
const COPY_ICON = icon('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>', ' docs-copy-idle');
const CHECK_ICON = icon('<path d="M20 6 9 17l-5-5"/>', ' docs-copy-done');

// Inline code this short stays on one line, as the docs components keep it.
const UNBROKEN_CODE_LENGTH = 32;

export type PackageFacts = {
  version: string;
  nodeVersion: string;
  playwrightVersion: string;
};

type LoadedDoc = {
  filePath: string;
  meta: DocMeta;
  headings: DocHeading[];
  lead: string;
  html: string;
  markdown: string;
  searchSections: SearchSection[];
};

type LoadedSite = {
  signature: string;
  version: string;
  nodeVersion: string;
  playwrightVersion: string;
  hasIndexPage: boolean;
  sections: DocSectionGroup[];
  allPages: LoadedDoc[];
  listedPages: LoadedDoc[];
  listedIndexBySlug: Map<string, number>;
  bySlug: Map<string, LoadedDoc>;
  byMdPath: Map<string, LoadedDoc>;
};

let cachedSite: LoadedSite | null = null;

// Nuxt runs from docs/, so the repository is the folder above.
const REPO_ROOT = resolve(process.cwd(), '..');

export function readPackageFacts(): PackageFacts {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
    version?: string;
    engines?: { node?: string };
    dependencies?: { playwright?: string };
  };
  return {
    version: pkg.version || '0.0.0',
    nodeVersion: (pkg.engines?.node ?? '').replace(/^[>=^~\s]+/, ''),
    playwrightVersion: pkg.dependencies?.playwright ?? '',
  };
}

// The site's own Nuxt project shares the docs folder with the pages.
const SITE_FOLDERS = new Set(['node_modules', 'app', 'server', 'shared', 'public']);

function walkMarkdown(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SITE_FOLDERS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkMarkdown(full));
    }
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files.toSorted();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Strips HTML comments outside fenced code blocks. */
function stripHtmlComments(markdown: string): string {
  const parts = markdown.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/<!--[\s\S]*?-->/g, '')))
    .join('')
    .trimStart();
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function humanizeSlug(slug: string): string {
  const last = slug.split('/').at(-1) ?? slug;
  if (!last) return 'Docs';
  const words = last.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function stripInlineSyntax(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractH1AndBody(body: string): { h1?: string; rest: string } {
  const match = body.match(/^#\s+(.+?)\r?\n+/);
  if (!match) return { rest: body };
  return {
    h1: stripInlineSyntax(match[1] ?? ''),
    rest: body.slice(match[0].length),
  };
}

function extractDescription(body: string): string {
  const lines = body.split(/\r?\n/);
  const paragraph: string[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      if (paragraph.length) break;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (paragraph.length) break;
      continue;
    }
    if (/^(?:#|>|\||[-*+]\s|\d+\.\s|---)/.test(trimmed)) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(trimmed);
  }
  const plain = stripInlineSyntax(paragraph.join(' '));
  if (plain.length <= 180) return plain;
  const firstSentence = plain.match(/^.+?[.!?](?=\s|$)/);
  if (firstSentence && firstSentence[0].length >= 24 && firstSentence[0].length <= 220) {
    return firstSentence[0];
  }
  return `${plain.slice(0, 177).replace(/\s+\S*$/, '')}...`;
}

function normalizeLanguage(info: string): { lang: DocCodeLanguage; label: string } {
  const raw = info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (raw === 'ts' || raw === 'typescript' || raw === 'js' || raw === 'javascript') {
    return { lang: 'typescript', label: raw === 'js' || raw === 'javascript' ? 'JavaScript' : LANGUAGE_LABEL.typescript };
  }
  if (raw === 'sh' || raw === 'bash' || raw === 'shell' || raw === 'zsh') {
    return { lang: 'shell', label: LANGUAGE_LABEL.shell };
  }
  if (raw === 'json' || raw === 'jsonc') {
    return { lang: 'json', label: LANGUAGE_LABEL.json };
  }
  if (raw === 'yaml' || raw === 'yml') {
    return { lang: 'yaml', label: LANGUAGE_LABEL.yaml };
  }
  if (raw && raw !== 'text' && raw !== 'txt') {
    return { lang: 'text', label: raw.toUpperCase() };
  }
  return { lang: 'text', label: LANGUAGE_LABEL.text };
}

function renderCodeBlock(source: string, info: string): string {
  const { lang, label } = normalizeLanguage(info);
  const trimmed = source.trimEnd();
  const lines = highlight(trimmed, lang);
  const copyPayload = encodeURIComponent(codeToCopy(trimmed, lang));
  const renderedLines = lines.map((line) => {
    const spans = line.map((token) => {
      const cls = TONE_CLASS[token.tone];
      const aria = token.tone === 'prompt' ? ' aria-hidden="true"' : '';
      const classAttr = cls ? ` class="${cls}"` : '';
      return `<span${aria}${classAttr}>${escapeHtml(token.text)}</span>`;
    }).join('');
    return `<span class="docs-code-line">${spans}</span>`;
  }).join('');

  return [
    '<figure class="docs-code-block">',
    '<figcaption class="docs-code-head">',
    lang === 'shell' ? TERMINAL_ICON : FILE_ICON,
    `<span class="min-w-0 flex-1 truncate font-mono">${escapeHtml(label)}</span>`,
    `<button type="button" class="docs-code-copy" data-copy-code="${copyPayload}" aria-label="${lang === 'shell' ? 'Copy the commands' : 'Copy the code'}">`,
    `${COPY_ICON}${CHECK_ICON}<span aria-live="polite">Copy</span></button>`,
    '</figcaption>',
    `<pre class="docs-code-pre"><code>${renderedLines}</code></pre>`,
    '</figure>',
  ].join('');
}

function inlinePlainText(children: MarkdownToken['children']): string {
  if (!children) return '';
  let out = '';
  for (const child of children) {
    if (child.type === 'text' || child.type === 'code_inline') out += child.content;
    else if (child.type === 'softbreak' || child.type === 'hardbreak') out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function resolveDocHref(
  rawHref: string,
  filePath: string,
  docsDir: string,
  repoRoot: string,
  slugByFile: Map<string, string>,
): { href: string; external: boolean } {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return { href: trimmed, external: false };
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('mailto:')) {
    return { href: trimmed, external: !trimmed.startsWith('mailto:') };
  }
  if (trimmed.startsWith('/')) return { href: trimmed, external: false };

  const hashIndex = trimmed.indexOf('#');
  const pathPart = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : trimmed.slice(hashIndex);
  const candidate = resolve(dirname(filePath), pathPart);

  const directSlug = slugByFile.get(candidate) ?? slugByFile.get(`${candidate}.md`);
  if (directSlug !== undefined) {
    const docUrl = directSlug ? `/docs/${directSlug}` : '/docs';
    return { href: `${docUrl}${hash}`, external: false };
  }

  const relToRepo = relative(repoRoot, candidate).replace(/\\/g, '/');
  if (!relToRepo.startsWith('..') && existsSync(candidate)) {
    const kind = statSync(candidate).isDirectory() ? 'tree' : 'blob';
    return { href: `${RETEST_REPOSITORY_URL}/${kind}/main/${relToRepo}${hash}`, external: true };
  }

  const relToDocs = relative(docsDir, candidate).replace(/\\/g, '/');
  if (!relToDocs.startsWith('..')) {
    const cleaned = relToDocs.replace(/\.md$/, '').replace(/^index$/, '');
    const docUrl = cleaned ? `/docs/${cleaned}` : '/docs';
    return { href: `${docUrl}${hash}`, external: false };
  }

  return { href: trimmed, external: false };
}

function rewriteMarkdownLinks(
  markdown: string,
  filePath: string,
  docsDir: string,
  repoRoot: string,
  slugByFile: Map<string, string>,
): string {
  const parts = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts.map((part, index) => {
    if (index % 2 === 1) return part;
    return part.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_whole, label: string, href: string) => {
      const resolved = resolveDocHref(href, filePath, docsDir, repoRoot, slugByFile);
      if (resolved.href.startsWith('/docs')) {
        const [pathOnly = '', fragment] = resolved.href.split('#');
        const mdUrl = `${SITE_ORIGIN}${pathOnly}.md${fragment ? `#${fragment}` : ''}`;
        return `[${label}](${mdUrl})`;
      }
      return `[${label}](${resolved.href})`;
    });
  }).join('');
}

function loadSite(): LoadedSite {
  const repoRoot = REPO_ROOT;
  const pkgPath = join(repoRoot, 'package.json');
  const docsDir = join(repoRoot, 'docs');
  // The changelog sits at the repository's root and is served as a docs page.
  const changelogPath = join(repoRoot, 'CHANGELOG.md');
  const files = [...walkMarkdown(docsDir), changelogPath];

  const sigParts = [
    `${pkgPath}:${statSync(pkgPath).mtimeMs}`,
    ...files.map(file => `${file}:${statSync(file).mtimeMs}`),
  ];
  const signature = sigParts.join('|');
  if (cachedSite && cachedSite.signature === signature) return cachedSite;

  const { version, nodeVersion, playwrightVersion } = readPackageFacts();

  type RawEntry = {
    filePath: string;
    slug: string;
    meta: DocMeta;
    bodyWithoutH1: string;
    plainSource: string;
  };

  const slugByFile = new Map<string, string>();
  const rawEntries: RawEntry[] = [];

  for (const filePath of files) {
    const rel = relative(docsDir, filePath).replace(/\\/g, '/');
    const rawSlug = filePath === changelogPath ? 'changelog' : rel.replace(/\.md$/, '');
    const slug = rawSlug === 'index' ? '' : rawSlug.replace(/\/index$/, '');
    const cleaned = stripHtmlComments(readFileSync(filePath, 'utf8'));

    slugByFile.set(filePath, slug);
    const { h1, rest } = extractH1AndBody(cleaned);
    const title = h1 ?? humanizeSlug(slug);
    const description = extractDescription(rest);
    const folder = slug === 'changelog' ? 'project' : slug.includes('/') ? slug.split('/')[0] ?? '' : '';
    const groupTitle = folder ? humanizeSlug(folder) : 'Guides';
    const path = slug ? `/docs/${slug}` : '/docs';
    const mdPath = slug ? `/docs/${slug}.md` : '/docs.md';

    rawEntries.push({
      filePath,
      slug,
      meta: {
        slug,
        path,
        mdPath,
        title,
        description,
        group: folder,
        groupTitle,
      },
      bodyWithoutH1: rest,
      plainSource: cleaned,
    });
  }

  const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (!token) return '';
    return renderCodeBlock(token.content, token.info);
  };
  md.renderer.rules.code_inline = (tokens, idx) => {
    const content = tokens[idx]?.content ?? '';
    const unbroken = content.length <= UNBROKEN_CODE_LENGTH ? ' class="whitespace-nowrap"' : '';
    return `<code${unbroken}>${escapeHtml(content)}</code>`;
  };
  md.renderer.rules.table_open = () => '<div class="docs-table-wrap"><table>';
  md.renderer.rules.table_close = () => '</table></div>';
  md.renderer.rules.heading_close = (tokens, idx, options, _env, self) => {
    const token = tokens[idx];
    const meta = token?.meta as { id: string; text: string } | undefined;
    const anchor = meta
      ? `<a class="docs-anchor" href="#${escapeHtml(meta.id)}"><span aria-hidden="true">#</span><span class="sr-only">Link to ${escapeHtml(meta.text)}</span></a>`
      : '';
    return `${anchor}${self.renderToken(tokens, idx, options)}`;
  };

  const allPages: LoadedDoc[] = [];

  for (const entry of rawEntries) {
    const tokens = md.parse(entry.bodyWithoutH1, {});
    const headings: DocHeading[] = [];
    const headingCounts = new Map<string, number>();
    const searchSections: SearchSection[] = [
      {
        to: entry.meta.path,
        pageTitle: entry.meta.title,
        groupTitle: entry.meta.groupTitle,
        heading: null,
        text: entry.meta.description,
      },
    ];

    const rewriteInlineLinks = (children: MarkdownToken['children']) => {
      if (!children) return;
      for (const child of children) {
        if (child.type !== 'link_open') continue;
        const rawHref = String(child.attrGet('href') ?? '');
        const resolved = resolveDocHref(rawHref, entry.filePath, docsDir, repoRoot, slugByFile);
        child.attrSet('href', resolved.href);
        if (resolved.external) {
          child.attrSet('target', '_blank');
          child.attrSet('rel', 'noopener');
        }
      }
    };

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (!token) continue;

      if (token.type === 'inline') {
        rewriteInlineLinks(token.children);
        const prev = tokens[index - 1];
        if (prev?.type !== 'heading_open') {
          const text = inlinePlainText(token.children);
          const currentSection = searchSections.at(-1);
          if (text && currentSection) {
            currentSection.text = currentSection.text ? `${currentSection.text} ${text}` : text;
          }
        }
        continue;
      }

      if (token.type === 'fence' || token.type === 'code_block') {
        const currentSection = searchSections.at(-1);
        const snippet = token.content.trim().slice(0, 300);
        if (snippet && currentSection) {
          currentSection.text = currentSection.text ? `${currentSection.text} ${snippet}` : snippet;
        }
        continue;
      }

      if (token.type === 'heading_open') {
        const inline = tokens[index + 1];
        if (!inline || inline.type !== 'inline') continue;
        const level = Number(token.tag.slice(1));
        const text = inlinePlainText(inline.children);
        const base = slugifyHeading(text) || 'section';
        const seen = headingCounts.get(base) ?? 0;
        headingCounts.set(base, seen + 1);
        const id = seen === 0 ? base : `${base}-${seen}`;
        token.attrSet('id', id);

        if (level === 2 || level === 3) {
          headings.push({ level, id, text });
          searchSections.push({
            to: `${entry.meta.path}#${id}`,
            pageTitle: entry.meta.title,
            groupTitle: entry.meta.groupTitle,
            heading: text,
            text: '',
          });
        }

        const close = tokens[index + 2];
        if (close?.type === 'heading_close') {
          close.meta = { id, text };
        }
      }
    }

    // The first paragraph is the page's summary, shown under its title.
    const lead = tokens[0]?.type === 'paragraph_open' ? tokens.splice(0, 3)[1]?.children ?? [] : [];
    const html = md.renderer.render(tokens, md.options, {});
    const resolvedMarkdown = rewriteMarkdownLinks(entry.plainSource, entry.filePath, docsDir, repoRoot, slugByFile).trimEnd();
    const markdown = `${resolvedMarkdown}\n`;

    allPages.push({
      filePath: entry.filePath,
      meta: entry.meta,
      // The changelog repeats the same section names under every version, so its page list names the versions only.
      headings: entry.filePath === changelogPath ? headings.filter(heading => heading.level === 2) : headings,
      lead: md.renderer.renderInline(lead, md.options, {}),
      html,
      markdown,
      searchSections,
    });
  }

  const bySlug = new Map(allPages.map(page => [page.meta.slug, page]));
  const listedRaw = allPages
    .filter(page => USER_PAGE_RANK.has(page.meta.slug))
    .sort((a, b) => (USER_PAGE_RANK.get(a.meta.slug) ?? 0) - (USER_PAGE_RANK.get(b.meta.slug) ?? 0));

  const sections: DocSectionGroup[] = [];
  const sectionMap = new Map<string, DocSectionGroup>();
  for (const page of listedRaw) {
    let section = sectionMap.get(page.meta.group);
    if (!section) {
      const group: DocGroup = { id: page.meta.group, title: page.meta.groupTitle };
      section = { group, pages: [] };
      sectionMap.set(page.meta.group, section);
      sections.push(section);
    }
    section.pages.push(page.meta);
  }

  const listedPages = sections.flatMap(section => section.pages.map(meta => bySlug.get(meta.slug)!));
  const listedIndexBySlug = new Map(listedPages.map((page, index) => [page.meta.slug, index]));

  cachedSite = {
    signature,
    version,
    nodeVersion,
    playwrightVersion,
    hasIndexPage: bySlug.has(''),
    sections,
    allPages,
    listedPages,
    listedIndexBySlug,
    bySlug,
    byMdPath: new Map(allPages.map(page => [page.meta.mdPath, page])),
  };
  return cachedSite;
}

export function getDocsManifest(): DocsManifest {
  const site = loadSite();
  return {
    version: site.version,
    hasIndexPage: site.hasIndexPage,
    sections: site.sections,
    pages: site.listedPages.map(page => page.meta),
  };
}

export function getDocPage(slug: string): DocPageData | null {
  const site = loadSite();
  const normalized = slug.replace(/^\/+|\/+$/g, '');
  const page = site.bySlug.get(normalized);
  if (!page) return null;
  const listedIndex = site.listedIndexBySlug.get(normalized);
  return {
    meta: page.meta,
    headings: page.headings,
    lead: page.lead,
    html: page.html,
    markdown: page.markdown,
    previous: listedIndex !== undefined ? site.listedPages[listedIndex - 1]?.meta : undefined,
    next: listedIndex !== undefined ? site.listedPages[listedIndex + 1]?.meta : undefined,
  };
}

export function getDocMarkdownByPath(mdPath: string): string | null {
  return loadSite().byMdPath.get(mdPath)?.markdown ?? null;
}

export function getSearchIndex(): SearchSection[] {
  return loadSite().listedPages.flatMap(page => page.searchSections);
}

export function getPrerenderRoutes(): string[] {
  const site = loadSite();
  const routes = new Set<string>([
    '/',
    '/docs',
    '/docs-manifest.json',
    '/llms.txt',
    '/llms-full.txt',
    '/sitemap.xml',
    '/search-index.json',
  ]);
  for (const page of site.allPages) {
    routes.add(page.meta.path);
    routes.add(page.meta.mdPath);
  }
  return [...routes];
}

export function getLlmsIndex(): string {
  const site = loadSite();
  const sections = site.sections.map(({ group, pages }) => {
    const lines = pages.map(page => `- [${page.title}](${SITE_ORIGIN}${page.mdPath}): ${page.description}`);
    return `## ${group.title || 'Docs'}\n\n${lines.join('\n')}`;
  });
  sections.push(
    `## Optional\n\n- [Every docs page in one file](${SITE_ORIGIN}/llms-full.txt): All Retest docs pages in reading order as plain markdown.`,
  );

  return [
    `# Retest (${site.version})`,
    '> Open-source test runner for browsers, iOS simulators, macOS apps and Electron.',
    `Retest is \`retest\` under the Apache-2.0 licence. It runs on Node.js ${site.nodeVersion} or later with Playwright ${site.playwrightVersion}. Docs live at ${SITE_ORIGIN}.`,
    ...sections,
  ].join('\n\n') + '\n';
}

export function getLlmsFull(): string {
  const site = loadSite();
  const header = [
    `# Retest docs (${site.version})`,
    '> Open-source test runner for browsers, iOS simulators, macOS apps and Electron.',
  ].join('\n\n');
  const pages = site.listedPages.map(page => `Source: ${SITE_ORIGIN}${page.meta.path}\n\n${page.markdown.trimEnd()}`);
  return `${[header, ...pages].join('\n\n---\n\n')}\n`;
}

export function getSitemapXml(): string {
  const site = loadSite();
  const paths = new Set<string>(['/', '/docs', ...site.listedPages.map(page => page.meta.path)]);
  const urls = [...paths].map(path => `  <url><loc>${SITE_ORIGIN}${path}</loc></url>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}
