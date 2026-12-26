// @illuminate/facts: what the code says, read deterministically. Imports, symbols, calls, routes, table reads and writes,
// and fetch → route links for TS/JS (oxc) and Python, Go, Swift, C, C++, Objective-C and Metal (tree-sitter).
// No model calls.
export type * from './contracts/facts';
export { carryResolver } from './facts/context';
export { diffSymbols } from './facts/diff';
export { extract, extractFacts, settleCalls, type ExtractContext, type PackageEntry, type Resolve } from './facts/extract';
export { hashText, squash } from './facts/hash';
export { normalizeRoutePath, routeId } from './facts/routes';
export { namesAcross } from './facts/swift-objc';
export { calledAs, compiledCalls, parseCompilerIndex, type CompiledCalls, type CompiledFile, type CompilerIndex } from './facts/compiler-index';
export { findReads, parseSqlTables } from './facts/tables';
export { holdsMetal, isMetal } from './facts/metal';
export { diskLangContext, extractTreeSitter, initTreeSitter, isCompiled, shaderTexts, treeSitterLang, treeSitterReady } from './facts/treesitter';
export { globMatcher, matchesAny } from './glob';
export { normalizePath, parseImports, resolveImport, resolveSpecifier } from './imports';
export { findFetchSites, matchRoute, urlPath, type FetchSite, type SourceFile } from './journeys/fetches';
export {
  CODE_EXTENSIONS,
  DEFAULT_IGNORE,
  createFactsIndex,
  fileExistsIn,
  isCodeFile,
  isTreeSitterFile,
  listRepoFiles,
  scanRepoFacts,
  symbolNames,
  withExtra,
  type Exists,
  type ImportEdge,
  type RepoScan,
  type RoutePattern,
  type ScanOptions,
  type WriteFact,
} from './scan';
