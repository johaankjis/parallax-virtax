#!/usr/bin/env bash
# Requires the pinned Rust, musl std and clang 14 toolchain on the process PATH.
set -euo pipefail
if [ "$#" != 2 ]; then
    echo "usage: $0 BUILD_DIRECTORY OUTPUT.oci.tar" >&2
    exit 2
fi
source_dir=$(cd "$(dirname "$0")/../.." && pwd -P)
export CARGO_TARGET_DIR=$(realpath -m "$1")
cargo_cache=$(realpath -m "${CARGO_HOME:-$HOME/.cargo}")
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
# Avoid embedding machine-local file paths in panic locations, including generated tonic code.
export CARGO_ENCODED_RUSTFLAGS
printf -v CARGO_ENCODED_RUSTFLAGS '%s\x1f%s\x1f%s' \
    "--remap-path-prefix=$CARGO_TARGET_DIR=/parallax-build" \
    "--remap-path-prefix=$source_dir=/parallax-src" \
    "--remap-path-prefix=$cargo_cache/registry/src=/cargo-registry"
target=x86_64-unknown-linux-musl
cargo build --locked --offline --release --features guest-service \
    --manifest-path "$source_dir/agent/Cargo.toml" --target "$target"
python3 "$source_dir/agent/oci/package.py" "$CARGO_TARGET_DIR/$target/release/parallax-agent" "$2"
