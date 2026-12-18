# The browser worker of @zelkovajs/adapter-browser. worker.mjs states its parts.
#
# The version of playwright-core has the same minor version as the playwright-core
# dependency of the package. A different minor version fails each connect with 428. A
# test of the package checks the two versions. That playwright-core installs the
# Chromium of the image, so the Chromium always agrees with it.
#
# The image starts its own init process, so `docker run --init` is not necessary (#763).
# Give the container ZELKOVA_BROWSER_WORKER_SECRET. Put it on a private network with the
# instances, and publish no port.
#
# The Chromium sandbox needs a user namespace, and the default seccomp profile of Docker
# refuses one. Give the container `--security-opt seccomp=seccomp.json`, with the file
# beside this Dockerfile (#765). Without it, the worker stops at its start, unless
# ZELKOVA_WORKER_ALLOW_NO_SANDBOX is 1 (#820).
FROM node:24-trixie-slim

ENV LANG=C.UTF-8 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /opt/zelkova-worker

# The image holds only the full Chromium of the channel `chromium`: no headless shell,
# no Firefox and no WebKit (#762). `--with-deps` installs the system libraries of
# Chromium and the fonts of the Playwright image, also the CJK fonts and the emoji font.
RUN npm install --no-fund --no-audit --omit=dev playwright-core@1.65.1 \
  && ./node_modules/.bin/playwright-core install --with-deps --no-shell chromium \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* /root/.npm \
  && useradd --uid 1001 --create-home pwuser \
  && useradd --uid 1002 --no-create-home --shell /usr/sbin/nologin gate

# WebRTC goes around the HTTP proxy of a context. This Chromium policy stops each UDP
# path that does not go through the proxy. The full Chromium of the channel
# `chromium` reads it. The gate of worker.mjs sets that channel.
RUN mkdir -p /etc/opt/chrome_for_testing/policies/managed \
  && printf '{"WebRtcIPHandling":"disable_non_proxied_udp"}\n' > /etc/opt/chrome_for_testing/policies/managed/zelkova.json

# The wrapper starts Chromium with one more `--disable-features` switch (#751).
# chrome-wrapper.sh states why.
COPY chrome-wrapper.sh ./
RUN chrome="$(node -p "require('playwright-core').chromium.executablePath()")" \
  && mv "$chrome" "$chrome.real" \
  && install -m 0755 chrome-wrapper.sh "$chrome"

COPY worker.mjs ./
# The image has no USER. The worker starts as root, and then it runs Chromium as
# `pwuser` and the gate as `gate` (#765). worker.mjs states why.
ENV NODE_ENV=production
EXPOSE 3000
# The health check sends a plain GET to the gate, and expects 404 (#764). The gate
# listens only after run-server listens. The check holds no secret, and the gate opens
# no browser for a plain request. A wildcard ZELKOVA_WORKER_HOST becomes 127.0.0.1.
HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "const h = process.env.ZELKOVA_WORKER_HOST; const host = !h || h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h; require('node:http').get({ host, port: process.env.ZELKOVA_WORKER_PORT || 3000, timeout: 2000 }, (r) => process.exit(r.statusCode === 404 ? 0 : 1)).on('timeout', () => process.exit(1)).on('error', () => process.exit(1));"]
# tini is PID 1. It collects each ended Chromium process and sends each signal to the
# worker. `-s` lets it collect them also under `docker run --init` (#763).
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/opt/zelkova-worker/worker.mjs"]
