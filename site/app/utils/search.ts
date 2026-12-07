import type { SearchSection } from '~~/shared/docs-types';

export type SnippetPart = { text: string; match: boolean };
export type SearchResult = SearchSection & { snippet: SnippetPart[] };

function normalise(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

function words(query: string): string[] {
  return normalise(query).split(/\s+/).filter(Boolean);
}

function score(section: SearchSection, terms: string[], phrase: string): number {
  const title = normalise(section.pageTitle);
  const heading = normalise(section.heading ?? '');
  const text = normalise(section.text);
  let total = 0;
  for (const term of terms) {
    const inTitle = title.includes(term);
    const inHeading = heading.includes(term);
    const inText = text.includes(term);
    if (!inTitle && !inHeading && !inText) return 0;
    total += (inTitle ? 8 : 0) + (inHeading ? 5 : 0) + (inText ? 1 : 0);
  }
  if (terms.length > 1 && text.includes(phrase)) total += 3;
  return section.heading === null ? total + 0.5 : total;
}

const SNIPPET_BEFORE = 40;
const SNIPPET_LENGTH = 140;

function snippet(text: string, terms: string[]): SnippetPart[] {
  if (!text) return [];
  const lower = normalise(text);
  const first = Math.min(...terms.map(term => lower.indexOf(term)).filter(index => index >= 0));
  const anchor = Number.isFinite(first) ? first : 0;
  let start = Math.max(0, anchor - SNIPPET_BEFORE);
  if (start > 0) start = text.indexOf(' ', start) + 1 || start;
  const end = Math.min(text.length, start + SNIPPET_LENGTH);
  const excerpt = `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`;
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return excerpt.split(pattern).filter(Boolean).map(part => ({
    text: part,
    match: terms.includes(normalise(part)),
  }));
}

const RESULT_LIMIT = 12;

export function searchDocSections(sections: SearchSection[], query: string): SearchResult[] {
  const terms = words(query);
  if (!terms.length) return [];
  const phrase = terms.join(' ');
  return sections
    .map(section => ({ section, rank: score(section, terms, phrase) }))
    .filter(entry => entry.rank > 0)
    .sort((first, second) => second.rank - first.rank)
    .slice(0, RESULT_LIMIT)
    .map(({ section }) => ({ ...section, snippet: snippet(section.text, terms) }));
}
