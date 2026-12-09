# Retest's own test image, for Retest's checks on Linux: Node.js 24 on Debian 13 with Google Chrome, Debian's Chromium
# and Playwright's builds, run as a non-root user with Chrome's sandbox on. It is not a base for a project's tests; the
# Dockerfile for those is in docs/ci.md, "Run in a Docker container", which also explains the seccomp profile, --init
# and --cap-drop ALL. In Retest's repository, docker/linux/run.sh builds this image and starts it with those three.
FROM node:24-trixie-slim

# Google Chrome is the browser chrome() finds, and Debian's Chromium is the second, plain Chromium build the
# integration tests need. procps gives the tests ps; fonts-liberation gives pages a real font. ffmpeg and ffprobe
# read recordings back for independent video inspection.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates chromium curl ffmpeg fonts-liberation gnupg procps unzip \
  && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor --output /usr/share/keyrings/google-chrome.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
  && apt-get update \
  && apt-get install --yes --no-install-recommends google-chrome-stable \
  && rm -rf /var/lib/apt/lists/*

USER node
WORKDIR /home/node/retest
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Playwright's own Chromium, Firefox and WebKit builds and the system libraries they need, as retest install --headed
# installs them. A chromium() target with no executablePath runs Playwright's Chromium, and its headless shell when headless;
# both are linked at fixed paths for the tests that compare the shell with Chromium.
USER root
RUN npx playwright install-deps chromium firefox webkit && rm -rf /var/lib/apt/lists/*
USER node
RUN npx playwright install chromium firefox webkit \
  && mkdir -p /home/node/playwright-browsers \
  && ln -s "$(node -e "import('playwright').then(({ chromium }) => console.log(chromium.executablePath()))")" /home/node/playwright-browsers/chromium \
  && ln -s "$(find /home/node/.cache/ms-playwright -path '*chromium_headless_shell-*' -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -n 1)" /home/node/playwright-browsers/headless-shell \
  && /home/node/playwright-browsers/chromium --version \
  && /home/node/playwright-browsers/headless-shell --version
COPY --chown=node:node . .
RUN ffmpeg -version && ffprobe -version

# The browsers the integration tests run on. /opt/google/chrome/chrome is where Playwright's chrome channel finds Google
# Chrome, and Playwright's headless shell is compared with Playwright's Chromium of the same release.
ENV RETEST_TEST_BROWSER=/opt/google/chrome/chrome \
  RETEST_TEST_SECOND_BROWSER=/usr/bin/chromium \
  RETEST_TEST_HEADLESS_SHELL=/home/node/playwright-browsers/headless-shell \
  RETEST_TEST_PLAYWRIGHT_CHROMIUM=/home/node/playwright-browsers/chromium \
  RETEST_TEST_FFMPEG=/usr/bin/ffmpeg \
  RETEST_TEST_FFPROBE=/usr/bin/ffprobe
CMD ["sh", "-c", "npm run build && npm run typecheck && npm test"]
