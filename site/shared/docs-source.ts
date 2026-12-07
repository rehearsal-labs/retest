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

const GROUP_TITLES: Record<string, string> = {
  'get-started': 'Get started',
  'documentation': 'Documentation',
  'essentials': 'Essentials',
  'guides': 'Guides',
  'platforms': 'Platforms',
  'scaling-up': 'Scaling up',
  'reference': 'Reference',
  'compatibility': 'Compatibility',
  'project': 'Project',
};

const GROUP_ORDER = [
  'get-started',
  'documentation',
  'essentials',
  'guides',
  'platforms',
  'scaling-up',
  'reference',
  'compatibility',
  'project',
];

const DEFAULT_SLUG_ORDER: Record<string, number> = {
  '': 0,
  'guide': 10,
  'rules': 20,
  'architecture': 30,
  'migrating-to-0.6': 40,
  'releasing': 50,
  'naming': 60,
};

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

type Frontmatter = {
  title?: string;
  navTitle?: string;
  description?: string;
  group?: string;
  order?: number;
  draft?: boolean;
};

type LoadedDoc = {
  filePath: string;
  meta: DocMeta;
  headings: DocHeading[];
  html: string;
  markdown: string;
  searchSections: SearchSection[];
};

type LoadedSite = {
  signature: string;
  version: string;
  hasIndexPage: boolean;
  sections: DocSectionGroup[];
  pages: LoadedDoc[];
  bySlug: Map<string, LoadedDoc>;
  byMdPath: Map<string, LoadedDoc>;
};

let cachedSite: LoadedSite | null = null;

function findRepoRoot(): string {
  let current = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    const pkgPath = join(current, 'package.json');
    const docsPath = join(current, 'docs');
    if (existsSync(pkgPath) && existsSync(docsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (parsed.name === '@rehearsal-labs/retest') return current;
      }
      catch {
        // Keep searching upward.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(process.cwd(), '..');
}

function walkMarkdown(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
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

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseFrontmatter(source: string): { data: Frontmatter; body: string } {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { data: {}, body: source };
  const data: Frontmatter = {};
  for (const rawLine of (match[1] ?? '').split(/\r?\n/)) {
    const colon = rawLine.indexOf(':');
    if (colon <= 0) continue;
    const key = rawLine.slice(0, colon).trim();
    const value = unquote(rawLine.slice(colon + 1));
    if (!value) continue;
    if (key === 'title') data.title = value;
    else if (key === 'navTitle' || key === 'nav_title') data.navTitle = value;
    else if (key === 'description') data.description = value;
    else if (key === 'group') data.group = value.toLowerCase().replace(/\s+/g, '-');
    else if (key === 'order') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) data.order = parsed;
    }
    else if (key === 'draft') data.draft = value === 'true';
  }
  return { data, body: source.slice(match[0].length) };
}

/** Strips HTML comments outside fenced code blocks so internal review tables never leak. */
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
  if (!last) return 'Documentation';
  const words = last.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function groupTitleOf(groupId: string): string {
  return GROUP_TITLES[groupId] ?? humanizeSlug(groupId);
}

function groupRank(groupId: string): number {
  const index = GROUP_ORDER.indexOf(groupId);
  return index === -1 ? GROUP_ORDER.length : index;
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
    `<span class="min-w-0 truncate font-mono">${escapeHtml(label)}</span>`,
    `<button type="button" class="docs-code-copy" data-copy-code="${copyPayload}" aria-label="Copy code">Copy</button>`,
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
  const repoRoot = findRepoRoot();
  const pkgPath = join(repoRoot, 'package.json');
  const docsDir = join(repoRoot, 'docs');
  const files = walkMarkdown(docsDir);

  const sigParts = [
    `${pkgPath}:${statSync(pkgPath).mtimeMs}`,
    ...files.map(file => `${file}:${statSync(file).mtimeMs}`),
  ];
  const signature = sigParts.join('|');
  if (cachedSite && cachedSite.signature === signature) return cachedSite;

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
  const version = pkg.version || '0.0.0';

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
    const rawSlug = rel.replace(/\.md$/, '');
    const slug = rawSlug === 'index' ? '' : rawSlug.replace(/\/index$/, '');
    const source = readFileSync(filePath, 'utf8');
    const { data, body: afterFrontmatter } = parseFrontmatter(source);
    if (data.draft) continue;

    slugByFile.set(filePath, slug);
    const cleaned = stripHtmlComments(afterFrontmatter);
    const { h1, rest } = extractH1AndBody(cleaned);
    const title = data.title ?? h1 ?? humanizeSlug(slug);
    const description = data.description ?? extractDescription(rest);
    const folder = slug.includes('/') ? slug.split('/')[0] ?? 'documentation' : 'documentation';
    const group = data.group ?? (slug === '' ? 'get-started' : folder);
    const groupTitle = groupTitleOf(group);
    const order = data.order ?? DEFAULT_SLUG_ORDER[slug] ?? 1000;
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
        navTitle: data.navTitle,
        description,
        group,
        groupTitle,
        order,
      },
      bodyWithoutH1: rest,
      plainSource: cleaned,
    });
  }

  rawEntries.sort((a, b) => {
    const groupDiff = groupRank(a.meta.group) - groupRank(b.meta.group);
    if (groupDiff !== 0) return groupDiff;
    if (a.meta.group !== b.meta.group) return a.meta.group.localeCompare(b.meta.group);
    if (a.meta.order !== b.meta.order) return a.meta.order - b.meta.order;
    return a.slug.localeCompare(b.slug);
  });

  const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (!token) return '';
    return renderCodeBlock(token.content, token.info);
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

  const pages: LoadedDoc[] = [];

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

    const html = md.renderer.render(tokens, md.options, {});
    const resolvedMarkdown = rewriteMarkdownLinks(entry.plainSource, entry.filePath, docsDir, repoRoot, slugByFile).trimEnd();
    const markdown = `${resolvedMarkdown}\n`;

    pages.push({
      filePath: entry.filePath,
      meta: entry.meta,
      headings,
      html,
      markdown,
      searchSections,
    });
  }

  const sections: DocSectionGroup[] = [];
  const sectionMap = new Map<string, DocSectionGroup>();
  for (const page of pages) {
    let section = sectionMap.get(page.meta.group);
    if (!section) {
      const group: DocGroup = { id: page.meta.group, title: page.meta.groupTitle };
      section = { group, pages: [] };
      sectionMap.set(page.meta.group, section);
      sections.push(section);
    }
    section.pages.push(page.meta);
  }

  cachedSite = {
    signature,
    version,
    hasIndexPage: pages.some(page => page.meta.slug === ''),
    sections,
    pages,
    bySlug: new Map(pages.map(page => [page.meta.slug, page])),
    byMdPath: new Map(pages.map(page => [page.meta.mdPath, page])),
  };
  return cachedSite;
}

export function getDocsManifest(): DocsManifest {
  const site = loadSite();
  return {
    version: site.version,
    hasIndexPage: site.hasIndexPage,
    sections: site.sections,
    pages: site.pages.map(page => page.meta),
  };
}

export function getDocPage(slug: string): DocPageData | null {
  const site = loadSite();
  const normalized = slug.replace(/^\/+|\/+$/g, '');
  const index = site.pages.findIndex(page => page.meta.slug === normalized);
  if (index === -1) return null;
  const page = site.pages[index]!;
  return {
    meta: page.meta,
    headings: page.headings,
    html: page.html,
    markdown: page.markdown,
    previous: site.pages[index - 1]?.meta,
    next: site.pages[index + 1]?.meta,
  };
}

export function getDocMarkdownByPath(mdPath: string): string | null {
  return loadSite().byMdPath.get(mdPath)?.markdown ?? null;
}

export function getSearchIndex(): SearchSection[] {
  return loadSite().pages.flatMap(page => page.searchSections);
}

export function getPrerenderRoutes(): string[] {
  const site = loadSite();
  const routes = new Set<string>([
    '/',
    '/docs',
    '/llms.txt',
    '/llms-full.txt',
    '/sitemap.xml',
    '/search-index.json',
  ]);
  for (const page of site.pages) {
    routes.add(page.meta.path);
    routes.add(page.meta.mdPath);
  }
  return [...routes];
}

export function getLlmsIndex(): string {
  const site = loadSite();
  const sections = site.sections.map(({ group, pages }) => {
    const lines = pages.map(page => `- [${page.title}](${SITE_ORIGIN}${page.mdPath}): ${page.description}`);
    return `## ${group.title}\n\n${lines.join('\n')}`;
  });
  sections.push(
    `## Optional\n\n- [Every docs page in one file](${SITE_ORIGIN}/llms-full.txt): All Retest docs pages in reading order as plain markdown.`,
  );

  return [
    `# Retest (${site.version})`,
    '> Open-source test runner for browsers, iOS simulators, macOS apps and Electron.',
    `Retest is \`@rehearsal-labs/retest\` under the Apache-2.0 licence. It runs on Node.js 24.12 or later with Playwright 1.65.1. Docs live at ${SITE_ORIGIN}.`,
    ...sections,
  ].join('\n\n') + '\n';
}

export function getLlmsFull(): string {
  const site = loadSite();
  const header = [
    `# Retest docs (${site.version})`,
    '> Open-source test runner for browsers, iOS simulators, macOS apps and Electron.',
  ].join('\n\n');
  const pages = site.pages.map(page => `Source: ${SITE_ORIGIN}${page.meta.path}\n\n${page.markdown.trimEnd()}`);
  return `${[header, ...pages].join('\n\n---\n\n')}\n`;
}

export function getSitemapXml(): string {
  const site = loadSite();
  const paths = new Set<string>(['/', '/docs', ...site.pages.map(page => page.meta.path)]);
  const urls = [...paths].map(path => `  <url><loc>${SITE_ORIGIN}${path}</loc></url>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}
