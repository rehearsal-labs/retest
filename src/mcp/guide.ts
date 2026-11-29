import { readTopic, topicNames } from '../cli/init/skill.ts'

// The guide `retest mcp` serves: the skill's own files, read as `retest guide` reads them. The main text, the part
// that says to fix the app and never change a check, is the server's instructions; it and each topic are resources,
// at `retest://guide` and `retest://guide/<topic>`. No text of the skill is written here.

/** A resource as `resources/list` gives it. */
export type GuideResource = { readonly uri: string; readonly name: string; readonly title?: string; readonly description?: string; readonly mimeType: 'text/markdown' }

/** What the server reads of the guide. Each read throws, with a sentence, when the skill cannot be read. */
export type Guide = {
  /** The skill's main text, as `retest guide` prints it. */
  instructions(): string
  /** The main text and each topic, in the order `retest guide` lists them. */
  resources(): GuideResource[]
  /** A resource's text, or undefined when there is no resource at `uri`. */
  read(uri: string): string | undefined
}

/** The address of the skill's main text. A topic is at this address, a slash, and its name. */
export const guideUri = 'retest://guide'

const mimeType = 'text/markdown'

/**
 * The guide from the skill's folder in the package, or from `folder`.
 *
 * @example skillGuide().read('retest://guide/fix') // '# Fix a red test\n...'
 */
export function skillGuide(folder?: string): Guide {
  const topic = (name: string | undefined): string => readTopic(name, folder)
  const names = (): string[] => topicNames(folder)
  return {
    instructions: () => topic(undefined),
    resources() {
      const main = topic(undefined)
      const listed = listedTopics(main)
      const topics = names().map((name) => resource(`${guideUri}/${name}`, name, topic(name), listed.get(name)))
      return [resource(guideUri, 'guide', main, undefined), ...topics]
    },
    read(uri) {
      if (uri === guideUri) return topic(undefined)
      const name = uri.startsWith(`${guideUri}/`) ? uri.slice(guideUri.length + 1) : undefined
      return name !== undefined && names().includes(name) ? topic(name) : undefined
    },
  }
}

// A resource named after its topic, titled by the text's first heading, described by its line in the main text's list.
function resource(uri: string, name: string, text: string, description: string | undefined): GuideResource {
  const title = /^# (.+)$/m.exec(text)?.[1]
  return { uri, name, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }), mimeType }
}

// The line each topic has in the main text's list, `- [fix](references/fix.md): A test is red. ...`.
function listedTopics(main: string): Map<string, string> {
  const listed = new Map<string, string>()
  for (const match of main.matchAll(/^- \[([a-z-]+)\]\(references\/[a-z-]+\.md\): (.+)$/gm)) {
    const [, name, line] = match
    if (name !== undefined && line !== undefined) listed.set(name, line)
  }
  return listed
}
