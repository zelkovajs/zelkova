# The container image of the example project. The example is a member of the pnpm
# workspace, and it has no lockfile of its own. So the build runs from the root of
# the repository:
#
#   docker build -t monthly-sales-report -f examples/monthly-sales-report/Dockerfile .
#
# Its runtime stage is the same as the runtime stage of the Dockerfile that
# create-zelkova writes. A test checks that the two stay equal.

# The build stage installs the workspace from its lockfile and builds the example
# and its workspace packages. Then pnpm deploy writes the example to /app with only
# its production dependencies. The first install runs no script, because the prepare
# script of the root needs git.
FROM node:24-trixie-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
COPY . .
RUN set -eu; \
    corepack enable pnpm; \
    pnpm install --frozen-lockfile --ignore-scripts --filter monthly-sales-report...; \
    pnpm --filter monthly-sales-report... run build; \
    pnpm --filter monthly-sales-report deploy --prod /app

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
