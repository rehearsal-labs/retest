import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

const ROOT_AGENTS_MAX_BYTES = 20_000;
const SCOPED_AGENTS_MAX_BYTES = 10_000;

const IGNORED_DIRS = new Set([
  '.git',
  '.claude',
  '.retest',
  'node_modules',
  '.nuxt',
  '.output',
  '.wrangler',
  'dist',
  'coverage',
  'supervisor',
  'fixtures',
  'examples',
]);

const LINK_PATTERN = /\[[^\]]*\]\(([^)]+)\)/g;

type Problem = {
  readonly file: string;
  readonly message: string;
};

function stripCodeBlocks(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
}

function walkFiles(directory: string, root: string, predicate: (relativePath: string) => boolean): string[] {
  if (!existsSync(directory)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      results.push(...walkFiles(full, root, predicate));
    }
    else if (entry.isFile() && predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
}

function checkSizeBudget(root: string, rel: string, maxBytes: number, problems: Problem[]): void {
  const bytes = Buffer.byteLength(readFileSync(join(root, rel), 'utf8'), 'utf8');
  if (bytes > maxBytes) {
    problems.push({
      file: rel,
      message: `Size is ${bytes} bytes (budget is ${maxBytes}). Move detailed specs into docs/ or tests.`,
    });
  }
}

function checkEmDashes(root: string, rel: string, problems: Problem[]): void {
  const text = readFileSync(join(root, rel), 'utf8');
  const count = (text.match(/\u2014/g) ?? []).length;
  if (count > 0) {
    problems.push({
      file: rel,
      message: `Contains ${count} em dash character(s). Use plain punctuation instead.`,
    });
  }
}

// Whether the package ships a file: npm always ships README.md, and `files` in package.json names the rest.
function shippedFiles(root: string): (rel: string) => boolean {
  const { files } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] };
  const patterns = files.map(pattern => new RegExp(`^${pattern.replace(/[.]/g, '\\.').replace('*', '[^/]*')}(/.*)?$`));
  return rel => rel === 'README.md' || patterns.some(pattern => pattern.test(rel));
}

function checkLinks(root: string, rel: string, problems: Problem[], shipped: (rel: string) => boolean): void {
  const full = join(root, rel);
  const text = stripCodeBlocks(readFileSync(full, 'utf8'));
  for (const match of text.matchAll(LINK_PATTERN)) {
    const rawTarget = (match[1] ?? '').trim();
    if (
      rawTarget.length === 0
      || rawTarget.startsWith('http://')
      || rawTarget.startsWith('https://')
      || rawTarget.startsWith('mailto:')
      || rawTarget.startsWith('#')
    ) {
      continue;
    }
    const pathPart = rawTarget.split('#')[0]?.split('?')[0] ?? '';
    if (pathPart.length === 0) continue;
    const resolved = normalize(resolve(dirname(full), pathPart));
    if (!existsSync(resolved)) {
      problems.push({
        file: rel,
        message: `Broken markdown link: ${rawTarget}`,
      });
    }
    else if (shipped(rel) && !shipped(relative(root, resolved).replace(/\\/g, '/'))) {
      problems.push({ file: rel, message: `The package ships this page but not ${rawTarget}: link to it on https://github.com/rehearsal-labs/retest/blob/main/ instead.` });
    }
  }
}

function checkClaudeSymlink(root: string, problems: Problem[]): void {
  const full = join(root, 'CLAUDE.md');
  if (!existsSync(full)) {
    problems.push({ file: 'CLAUDE.md', message: 'Expected symlink CLAUDE.md -> AGENTS.md is missing.' });
    return;
  }
  const stat = lstatSync(full);
  if (!stat.isSymbolicLink()) {
    problems.push({ file: 'CLAUDE.md', message: 'Must be a symlink to AGENTS.md, not a copied file.' });
    return;
  }
  const target = readlinkSync(full);
  if (target !== 'AGENTS.md') {
    problems.push({ file: 'CLAUDE.md', message: `Points to ${target}, expected AGENTS.md.` });
  }
}

function main(): void {
  const root = process.cwd();
  const problems: Problem[] = [];

  const agentFiles = walkFiles(root, root, rel => rel === 'AGENTS.md' || rel.endsWith('/AGENTS.md')).toSorted();
  const docFiles = walkFiles(join(root, 'docs'), root, rel => rel.endsWith('.md')).toSorted();
  const skillFiles = walkFiles(join(root, 'skill'), root, rel => rel.endsWith('.md')).toSorted();
  const internalSkillFiles = walkFiles(join(root, '.agents/skills'), root, rel => rel.endsWith('.md')).toSorted();
  const rootDocs = ['README.md', 'CONTRIBUTING.md', 'CHANGELOG.md'].filter(name => existsSync(join(root, name)));

  for (const rel of agentFiles) {
    const budget = rel === 'AGENTS.md' ? ROOT_AGENTS_MAX_BYTES : SCOPED_AGENTS_MAX_BYTES;
    checkSizeBudget(root, rel, budget, problems);
    checkEmDashes(root, rel, problems);
  }
  for (const rel of [...skillFiles, ...internalSkillFiles]) {
    checkEmDashes(root, rel, problems);
  }

  const shipped = shippedFiles(root);
  for (const rel of [...new Set([...agentFiles, ...docFiles, ...skillFiles, ...internalSkillFiles, ...rootDocs])]) {
    checkLinks(root, rel, problems, shipped);
  }

  checkClaudeSymlink(root, problems);

  if (problems.length > 0) {
    for (const problem of problems) {
      process.stderr.write(`${problem.file}: ${problem.message}\n`);
    }
    process.stderr.write(`Agent docs check failed with ${problems.length} issue(s).\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Agent docs check passed (${agentFiles.length} AGENTS.md, ${docFiles.length} docs, ${skillFiles.length} shipped skill files, ${internalSkillFiles.length} repo skills).\n`,
  );
}

main();
