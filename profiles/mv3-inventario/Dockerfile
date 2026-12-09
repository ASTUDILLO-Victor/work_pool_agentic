# syntax=docker/dockerfile:1
# Harness build of Murano V3 inventario for its QA environment. Unlike the team's
# docker/inventario.Dockerfile it installs exactly what package-lock.json says and compiles with the
# project's own TypeScript, so the same commit always yields the same image. The npm token arrives as
# a BuildKit secret: the npmrc written here only references ${NPM_TOKEN}, is deleted in the same step
# and never reaches a layer.
# The base is pinned by digest: the node:22.23.4 tag was republished upstream, and resolving the tag
# made every build download ~1 GB at ~56 KB/s on this network. This digest is the image already here.
FROM node:22.23.4@sha256:63538dfe497cc29dfafdda25ada09b46db68a3f4cc205abf1f5d6bf0913f3384
WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npm_token,env=NPM_TOKEN \
    printf '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n' > /tmp/npmrc \
    && npm ci --userconfig /tmp/npmrc --no-audit --no-fund \
    && rm -f /tmp/npmrc

COPY tsconfig.json ./
COPY src ./src
RUN node node_modules/typescript/bin/tsc

ARG COMMIT=unknown
LABEL org.opencontainers.image.revision=$COMMIT
EXPOSE 5003
CMD ["node", "./dist/server.js"]
