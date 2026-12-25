# Grammars kept here

Python's, Go's and C++'s (which also reads C and Objective-C) come with `@vscode/tree-sitter-wasm`. Swift's isn't in it, and the npm package `tree-sitter-swift`
has no `.wasm` file, so the released file is kept here.

- `tree-sitter-swift.wasm`: version 0.7.3, the file attached to that release of
  https://github.com/alex-pinkus/tree-sitter-swift (MIT, see `tree-sitter-swift.LICENSE`). SHA-256
  `0258a7ef17303a8079ffe0748b3583d59656b5c3e8653fca7b6451b3e6689eb2`, which `test/swift.test.ts` checks.

To update it, replace the file, then change the version here and in `scripts/release.mjs`, and the hash here and in the
test.
