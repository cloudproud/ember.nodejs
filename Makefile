EMBER_DIR ?= ../ember-v1

.PHONY: core sql test
# Refresh both inputs together from the same Ember checkout. Ordinary package
# builds consume the checked-in inputs and need neither Rust nor Docker.
core: sql
	$(MAKE) -C "$(EMBER_DIR)/edge/sdk/go" wasm
	node refresh.mjs "$(EMBER_DIR)"

# Resolve the path dependency against the selected Ember checkout and reuse its lock.
sql:
	mkdir -p target/sql
	cp "$(EMBER_DIR)/Cargo.lock" target/sql/
	printf '%s\n' '[package]' 'name = "ember-sql"' 'version = "0.1.0"' 'edition = "2024"' \
		'[lib]' 'path = "../../sql.rs"' 'crate-type = ["cdylib"]' \
		'[dependencies]' 'detect = { path = "$(abspath $(EMBER_DIR))/detect" }' \
		'[profile.release]' 'opt-level = "s"' 'lto = true' 'strip = true' >target/sql/Cargo.toml
	cargo build --release --target wasm32-wasip1 --target-dir target --manifest-path target/sql/Cargo.toml
	cp target/wasm32-wasip1/release/ember_sql.wasm src/sql.wasm

test:
	npm test
