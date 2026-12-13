# The operator's application container. It holds the checks and the clients:
# Node.js with pg, smbclient, and mount.cifs for the mount check.
FROM node:24-alpine
RUN apk add --no-cache samba-client cifs-utils iproute2
WORKDIR /trial
COPY package.json pnpm-lock.yaml ./
RUN npx -y pnpm@11.28.5 install --frozen-lockfile --ignore-workspace --prod
COPY checks.mjs socks.mjs ./
CMD ["node", "checks.mjs"]
