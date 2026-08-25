
# ===========================================================================
# ONE image for all nine Node processes.
#
# Every service in this monorepo has identical runtime needs -- same Node
# version, same dependency tree (npm workspaces hoists them all to the root),
# same tsx runner. Building nine near-identical images would mean nine copies
# of the same node_modules on disk and nine rebuilds when a shared package
# changes.
#
# So: one image, and each container picks which workspace to run via its
# `command:` in docker-compose.yml. Docker builds it once and all nine
# containers share the layers.
#
# In production you would usually build a slimmer image PER service (only that
# service's dependencies, no dev tooling, no tsx) so that a compromised
# payment-service does not also contain the shipping code. Here, one image
# keeps the lab fast and the Dockerfile readable.
# ===========================================================================
FROM node:22-alpine

# tini gives us a real PID 1 that forwards signals. Without it, Ctrl-C and
# `docker stop` do not reach Node, so the graceful shutdown in
# packages/shared/src/http.ts never runs and containers take 10s to die.
RUN apk add --no-cache tini curl

WORKDIR /app

# ---- dependency layer -----------------------------------------------------
# Copy ONLY the manifests first. Docker caches this layer, so editing source
# code does not trigger a reinstall -- only a changed package.json does.
COPY package.json package-lock.json ./
COPY apps/control-panel/package.json        apps/control-panel/
COPY apps/storefront/package.json           apps/storefront/
COPY packages/events/package.json           packages/events/
COPY packages/observability/package.json    packages/observability/
COPY packages/shared/package.json           packages/shared/
COPY services/api-gateway/package.json      services/api-gateway/
COPY services/inventory-service/package.json services/inventory-service/
COPY services/notification-service/package.json services/notification-service/
COPY services/order-service/package.json    services/order-service/
COPY services/payment-service/package.json  services/payment-service/
COPY services/saga-orchestrator/package.json services/saga-orchestrator/
COPY services/shipping-service/package.json services/shipping-service/
COPY tools/lab/package.json                 tools/lab/

# devDependencies included on purpose: tsx runs the TypeScript directly, so
# there is no build step and no dist/ folder. Keeping source in the image is
# exactly what we want for a lab you are meant to read.
RUN npm ci

# ---- source layer ---------------------------------------------------------
COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY services services
COPY apps apps
COPY tools tools

ENTRYPOINT ["/sbin/tini", "--"]

# Overridden per-service in docker-compose.yml.
CMD ["npm", "run", "start", "-w", "@saga/api-gateway"]
