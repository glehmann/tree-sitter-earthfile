#!/bin/bash
# Parse the Earthfiles of the Earthly sources, and fail on any error. A single
# call of tree-sitter prints its warnings once, rather than once per file.
set -e
cd "$(dirname "$0")/.."
find test/earthly -name Earthfile -o -name '*.earth' | tree-sitter parse -q -p . --paths /dev/stdin
