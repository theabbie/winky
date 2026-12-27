#!/bin/sh
# Builds quiz.wasm (freestanding, no libc). Needs clang with the wasm32 target and wasm-ld (e.g. Homebrew llvm).
cd "$(dirname "$0")"
CLANG="${CLANG:-/opt/homebrew/opt/llvm/bin/clang}"
"$CLANG" -Os --target=wasm32 -nostdlib -mbulk-memory -Wall \
  -Wl,--no-entry -Wl,--strip-all -Wl,--export-dynamic \
  -Wl,--initial-memory=2097152 -o quiz.wasm quiz.c
