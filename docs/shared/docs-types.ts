export type DocCodeLanguage = 'shell' | 'typescript' | 'json' | 'yaml' | 'text';

export type DocHeading = {
  level: 2 | 3;
  id: string;
  text: string;
};

export type DocGroup = {
  id: string;
  title: string;
};

export type DocMeta = {
  slug: string;
  path: string;
  mdPath: string;
  title: string;
  description: string;
  group: string;
  groupTitle: string;
};

export type DocSectionGroup = {
  group: DocGroup;
  pages: DocMeta[];
};

export type DocsManifest = {
  version: string;
  hasIndexPage: boolean;
  sections: DocSectionGroup[];
  pages: DocMeta[];
};

export type DocPageData = {
  meta: DocMeta;
  headings: DocHeading[];
  /** The first paragraph, shown under the title as the page's summary. */
  lead: string;
  html: string;
  /** The page as its .md twin has it, for the copy action. */
  markdown: string;
  previous?: DocMeta;
  next?: DocMeta;
};

export type SearchSection = {
  to: string;
  pageTitle: string;
  groupTitle: string;
  heading: string | null;
  text: string;
};
