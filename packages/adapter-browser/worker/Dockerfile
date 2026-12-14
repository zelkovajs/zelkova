# The browser worker of @zelkovajs/adapter-browser. worker.mjs states its parts.
#
# The tag of the image and the version of playwright-core have the same minor version
# as the playwright-core dependency of the package. A different minor version fails
# each connect with 428. A test of the package checks the three versions.
#
# Run the container with an init process, for example `docker run --init` or
# `init: true` in Compose. Give it ZELKOVA_BROWSER_WORKER_SECRET. Put it on a private
# network with the instances, and publish no port.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

WORKDIR /opt/zelkova-worker
RUN npm install --no-fund --no-audit --omit=dev playwright-core@1.65.1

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
USER pwuser
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "/opt/zelkova-worker/worker.mjs"]
