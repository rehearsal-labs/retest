export type DocCodeLanguage = 'shell' | 'typescript' | 'json' | 'text';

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
  html: string;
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
