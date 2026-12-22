.DEFAULT_GOAL := build
RUNTIME_ASSETS := edge_core.wasm ember_sql.wasm ember-proto.tar.gz
include runtime.mk

.PHONY: build package core check-runtime lint test

build:
	npm run build

# The installable tarball. On a tag, its version has to match.
package: build
	@test "$${GITHUB_REF_TYPE:-}" != tag || test "$$GITHUB_REF_NAME" = "v$$(node -p 'require("./package.json").version')" || \
	  { echo "$$GITHUB_REF_NAME is not the version in package.json" >&2; exit 1; }
	mkdir -p data/dist
	npm pack --ignore-scripts --pack-destination data/dist

# Refresh the checked-in inputs from the pinned runtime. Ordinary builds and Git installs use the copies.
core: runtime
	node refresh.mjs "$(RUNTIME_DIR)"

check-runtime: core
	git diff --exit-code --stat -- src/worker/schema.json src/worker/edge_core.wasm src/sql.wasm

lint:
	node_modules/.bin/tsc --noEmit

test:
	npm test
