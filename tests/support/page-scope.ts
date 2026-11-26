import type { DiagnosticScope } from '../../src/protocol/diagnostics.ts'

/**
 * What a fake page's records cover: the page and its frames in the same process, its dedicated workers for console
 * messages, and no other worker. A fixed scope, so the tests of the policy, the report and the view read one they know.
 */
export const pageScope: DiagnosticScope = {
  engine: 'chromium',
  source: 'page_target',
  console: {
    covered: ['top_level_document', 'same_process_frames', 'dedicated_workers'],
    notCovered: ['out_of_process_frames', 'shared_workers', 'service_workers'],
  },
  network: {
    covered: ['top_level_document', 'same_process_frames'],
    notCovered: ['out_of_process_frames', 'dedicated_workers', 'shared_workers', 'service_workers'],
  },
}
