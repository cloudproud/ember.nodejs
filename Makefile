.DEFAULT_GOAL := build
RUNTIME_ASSETS := edge_core.wasm ember_sql.wasm ember-proto.tar.gz
include runtime.mk

.PHONY: build package core check-runtime lint test test-install

build:
	npm run build

# The installable tarball. On a tag, its version has to match.
package: build
	@test "$${GITHUB_REF_TYPE:-}" != tag || test "$$GITHUB_REF_NAME" = "v$$(node -p 'require("./package.json").version')" || \
	  { echo "$$GITHUB_REF_NAME is not the version in package.json" >&2; exit 1; }
	rm -rf data/dist && mkdir -p data/dist
	npm pack --ignore-scripts --pack-destination data/dist

# Refresh the checked-in inputs from the pinned runtime. Ordinary builds and Git installs use the copies.
core: runtime
	node refresh.mjs "$(RUNTIME_DIR)"

check-runtime: core
	git diff --exit-code --stat -- src/worker/schema.json src/worker/edge_core.wasm src/sql.wasm

lint:
	node_modules/.bin/tsc --noEmit

test: runtime
	npm test

# The tarball installs and loads with every package manager on an image without Git, without running build scripts.
INSTALLERS := 'npm install' 'yarn add' 'npx -y pnpm@10 add' 'npx -y bun@1 add'
LOAD := import { register, traceJob } from '@cloudproud/ember.nodejs'; import '@cloudproud/ember.nodejs/register'; if (!register || !traceJob) process.exit(1)
test-install: package
	@set -e; for add in $(INSTALLERS); do echo "== $$add"; \
	  docker run --rm -v "$(CURDIR)/data/dist:/dist:ro" -w /app node:22-alpine sh -ec \
	    'echo "{\"name\":\"app\",\"private\":true}" > package.json; '"$$add"' /dist/*.tgz; echo "$$0" > load.mjs; node load.mjs' "$(LOAD)"; \
	done
