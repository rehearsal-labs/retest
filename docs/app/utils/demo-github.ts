// The GitHub demonstration's types, from the product's Deployments page
// (apps/web `components/github/*`): the merge box and its marks.

/** The states a mark in this demo can carry, from the product's own table. */
export type DemoGithubStatus = 'passed' | 'failed' | 'running' | 'queued';

/** One line of the merge box: what a service reported on the commit. */
export type DemoGithubCheck = {
  key: 'vercel' | 'rehearsal';
  name: string;
  summary: string;
  /** The sentence the check itself wrote, where it wrote one. */
  detail: string | null;
};
