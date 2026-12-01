import { runFilesSuite } from './run-files-suite.ts'

// Uploads, the file picker, downloads and popups through a whole run on Playwright's WebKit, which webkit-files.test.ts
// and webkit-popups.test.ts proved on Retest's own WebKit driver until it went.
runFilesSuite('webkit')
