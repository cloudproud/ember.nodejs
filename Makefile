.PHONY: build core check-runtime lint test package
build:
	npm run build

RUNTIME_ASSETS := edge_core.wasm ember_sql.wasm ember-proto.tar.gz
include runtime.mk

# Git installs use the committed inputs. Only maintainers and CI fetch releases.
core: runtime
	node refresh.mjs "$(RUNTIME_DIR)"

check-runtime: core
	git diff --exit-code -- src/worker/schema.json src/worker/edge_core.wasm src/sql.wasm

lint:
	node_modules/.bin/tsc --noEmit

test: build
	node --test test/*.test.mjs

package: build
	@if [ "$$GITHUB_REF_TYPE" = tag ]; then test "$$GITHUB_REF_NAME" = "v$$(node -p 'require("./package.json").version')"; fi
	npm pack --ignore-scripts
