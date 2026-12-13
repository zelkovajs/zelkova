# The container image of this project. The deploy guide of the Zelkova documentation
# states each part. Build the image, apply the migrations, then start an instance:
#
#   docker build -t my-app .
#   docker run --rm <variables> my-app migrate
#   docker run -d -p 127.0.0.1:8080:8080 <variables> my-app
#
# Build an image for each platform on that platform, because @swc/core installs the
# native binary of the platform that runs the install.

# The build stage installs the dependencies from the lockfile, with the package
# manager that made the project. It runs the build script. Then it installs the
# dependencies again, without the dev dependencies. npm and Yarn 1 keep an optional
# peer dependency, such as vitest, when a dev dependency supplies it. So for them, the
# stage removes devDependencies from package.json before the second install.
FROM node:24-trixie-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY . .
RUN set -eu; \
    if [ -f package-lock.json ]; then \
      npm ci; npm run build; rm -rf node_modules; \
      npm pkg delete devDependencies; npm install --omit=dev --no-audit --no-fund; \
    elif [ -f pnpm-lock.yaml ]; then \
      corepack enable pnpm; \
      pnpm install --frozen-lockfile; pnpm run build; rm -rf node_modules; pnpm install --frozen-lockfile --prod; \
    elif [ -f yarn.lock ] && [ -f .yarnrc.yml ]; then \
      corepack enable yarn; \
      yarn install --immutable; yarn run build; rm -rf node_modules; yarn workspaces focus --all --production; \
    elif [ -f yarn.lock ]; then \
      corepack enable yarn; \
      yarn install --frozen-lockfile; yarn run build; rm -rf node_modules; \
      npm pkg delete devDependencies; yarn install --production --pure-lockfile; \
    else \
      echo 'The project has no lockfile of npm, pnpm or yarn. Commit the lockfile. For bun, write a build stage of your own.' >&2; exit 1; \
    fi

# The runtime stage holds Node.js, the build output and the production dependencies.
# It has no shell and no package manager. Root owns /app, and the process runs as
# the user nonroot (UID 65532), so the process cannot change its own code.
FROM gcr.io/distroless/nodejs24-debian13:nonroot
WORKDIR /app
COPY --from=build /app/package.json /app/zelkova*.config.ts ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/nodejs/bin/node", "/app/node_modules/@zelkovajs/cli/dist/bin.js"]
CMD ["start"]
