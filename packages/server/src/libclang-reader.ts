// Reads C, C++ and Objective-C with `libclang`, clang as a library, where there is no index to read: only Apple's and
// Swift's clang can write one (`compiler-index-reader.ts`), and the one Linux distributions ship can't. A small C
// program, kept here as text like that reader, parses one file as the project compiles it and prints the same facts.
// The declarations are copied from clang-c/Index.h, so no development package is needed. libclang keeps this interface stable.

import { hashText } from '@illuminate/facts';

/**
 * Usage: `reader <libclang> <repo>/ <output> <clang> <its arguments>…`, run where the file is compiled from. Writes one
 * line per fact to the output, each led by the file it is about (empty for `O`, which is about none), then the fact as
 * the index reader prints it. Errors in the code go to stderr. Ends with 0, 1 when clang found errors, 2 when it couldn't read.
 */
export const LIBCLANG_READER = String.raw`
#include <dlfcn.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { const void *data; unsigned flags; } CXString;
typedef struct { int kind; int xdata; const void *data[3]; } CXCursor;
typedef struct { int kind; void *data[2]; } CXType;
typedef struct { const void *ptr_data[2]; unsigned int_data; } CXSourceLocation;
typedef struct { void *ptr_data[2]; unsigned int_data; } CXIdxLoc;
typedef struct { int kind, templateKind, lang; const char *name; const char *USR; CXCursor cursor; const void *attributes; unsigned numAttributes; } EntityInfo;
typedef struct {
  const EntityInfo *entityInfo; CXCursor cursor; CXIdxLoc loc; const void *semanticContainer, *lexicalContainer;
  int isRedeclaration, isDefinition, isContainer; const void *declAsContainer; int isImplicit; const void *attributes; unsigned numAttributes, flags;
} DeclInfo;
typedef struct { int kind; CXCursor cursor; CXIdxLoc loc; const EntityInfo *referencedEntity, *parentEntity; const void *container; int role; } RefInfo;
typedef struct {
  void *abortQuery, *diagnostic, *enteredMainFile, *ppIncludedFile, *importedASTFile, *startedTranslationUnit;
  void (*indexDeclaration)(void *, const DeclInfo *);
  void (*indexEntityReference)(void *, const RefInfo *);
} IndexerCallbacks;

#define EACH_FUNCTION(F) \
  F(const char *, getCString, (CXString)) \
  F(void, disposeString, (CXString)) \
  F(void *, createIndex, (int, int)) \
  F(void *, IndexAction_create, (void *)) \
  F(int, indexSourceFileFullArgv, (void *, void *, IndexerCallbacks *, unsigned, unsigned, const char *, const char *const *, int, void *, unsigned, void **, unsigned)) \
  F(void, indexLoc_getFileLocation, (CXIdxLoc, void **, void **, unsigned *, unsigned *, unsigned *)) \
  F(int, Location_isInSystemHeader, (CXSourceLocation)) \
  F(void, getFileLocation, (CXSourceLocation, void **, unsigned *, unsigned *, unsigned *)) \
  F(CXString, getFileName, (void *)) \
  F(CXSourceLocation, getCursorLocation, (CXCursor)) \
  F(int, getCursorKind, (CXCursor)) \
  F(CXString, getCursorUSR, (CXCursor)) \
  F(void, getOverriddenCursors, (CXCursor, CXCursor **, unsigned *)) \
  F(void, disposeOverriddenCursors, (CXCursor *)) \
  F(CXType, Cursor_getReceiverType, (CXCursor)) \
  F(unsigned, getNumDiagnostics, (void *)) \
  F(void *, getDiagnostic, (void *, unsigned)) \
  F(int, getDiagnosticSeverity, (void *)) \
  F(CXString, formatDiagnostic, (void *, unsigned)) \
  F(unsigned, defaultDiagnosticDisplayOptions, (void)) \
  F(void, disposeDiagnostic, (void *))

#define DECLARE(ret, name, args) static ret (*name) args;
EACH_FUNCTION(DECLARE)

enum { ROLE_CALL = 1 << 5, ROLE_DYNAMIC = 1 << 6, OBJC_MESSAGE = 104, TYPE_INVALID = 0, TYPE_OBJC_ID = 27, SEVERITY_ERROR = 3 };
static const char *root;
static FILE *out;

/** libclang's kinds of symbol, as the index numbers them. */
static int kind_of(int kind) {
  static const int kinds[] = { 0, 11, 12, 13, 14, 15, 7, 8, 9, 16, 17, 19, 14, 5, 6, 10, 7, 2, 3, 21, 18, 16, 22, 23, 24, 11, 7, 0 };
  return kind >= 0 && kind < (int)(sizeof kinds / sizeof *kinds) ? kinds[kind] : 0;
}

static int in_repo(void *handle, char *file) {
  CXString name = getFileName(handle);
  const char *text = getCString(name);
  int found = text && realpath(text, file) && !strncmp(file, root, strlen(root));
  disposeString(name);
  return found;
}

/**
 * Where it is, when that is in a file of the repo. Whatever the project's build calls a system header: some add their
 * own folders that way.
 */
static int placed(CXIdxLoc loc, char *file, unsigned *line, unsigned *column) {
  void *handle = 0;
  indexLoc_getFileLocation(loc, 0, &handle, line, column, 0);
  return handle && in_repo(handle, file);
}

/** Declared in a system header that isn't the repo's: the index leaves uses of these out. */
static int of_the_system(CXCursor cursor) {
  CXSourceLocation at = getCursorLocation(cursor);
  if (!Location_isInSystemHeader(at)) return 0;
  void *handle = 0;
  char file[PATH_MAX];
  getFileLocation(at, &handle, 0, 0, 0);
  return !handle || !in_repo(handle, file);
}

static void put(const char *text) { for (; text && *text; text++) fputc(*text == '\t' || *text == '\n' ? ' ' : *text, out); }
static void row(const char *file, char what, unsigned line, unsigned column, int kind, const EntityInfo *entity) {
  fprintf(out, "%s\t%c\t%u\t%u\t%d\t", file, what, line, column, kind);
  put(entity->USR);
  fputc('\t', out);
  // libclang names a class template's constructor \`Tray<T>\`, and the index \`Tray\`.
  const char *angle = kind == 22 || kind == 23 ? strchr(entity->name, '<') : 0;
  if (angle) fwrite(entity->name, 1, (size_t)(angle - entity->name), out);
  else put(entity->name);
  fputc('\n', out);
}

static void declared(void *context, const DeclInfo *info) {
  const EntityInfo *entity = info->entityInfo;
  char file[PATH_MAX];
  unsigned line, column, count = 0;
  if (info->isImplicit || !entity->USR || !entity->name || !placed(info->loc, file, &line, &column)) return;
  row(file, info->isDefinition ? 'D' : 'C', line, column, kind_of(entity->kind), entity);
  CXCursor *over = 0;
  getOverriddenCursors(info->cursor, &over, &count);
  for (unsigned i = 0; i < count; i++) {
    CXString usr = getCursorUSR(over[i]);
    fputs("\tO\t", out);
    put(entity->USR);
    fputc('\t', out);
    put(getCString(usr));
    fputc('\n', out);
    disposeString(usr);
  }
  if (over) disposeOverriddenCursors(over);
}

static void used(void *context, const RefInfo *info) {
  const EntityInfo *entity = info->referencedEntity;
  char file[PATH_MAX];
  unsigned line, column;
  if (!entity || !entity->USR || !entity->name || !placed(info->loc, file, &line, &column)) return;
  if (of_the_system(entity->cursor)) return;
  int kind = kind_of(entity->kind), call = info->role & ROLE_CALL, function = kind == 12 || (kind >= 16 && kind <= 18);
  char what = 'R';
  // What an Objective-C message reaches is decided while the app runs. Where the code gives the receiver no class,
  // clang names the first method it knows of that name.
  if (call && kind == 16 && !strncmp(entity->USR, "c:objc(", 7) && getCursorKind(info->cursor) == OBJC_MESSAGE) {
    int receiver = Cursor_getReceiverType(info->cursor).kind;
    // Nor is a message to \`super\` one the index gives a receiver: it alone, of these, isn't dynamic.
    if (receiver == TYPE_OBJC_ID || receiver == TYPE_INVALID || !(info->role & ROLE_DYNAMIC)) what = 'G';
  }
  if (what == 'R' && function && !call) what = 'U';
  else if (what == 'R' && info->role & ROLE_DYNAMIC && !strncmp(entity->USR, "c:@", 3)) what = 'V';
  row(file, what, line, column, kind, entity);
}

int main(int argc, char **argv) {
  if (argc < 6) return 2;
  void *library = dlopen(argv[1], RTLD_LAZY);
  if (!library) { fprintf(stderr, "error: %s\n", dlerror()); return 2; }
#define LOAD(ret, name, args) \
  if (!(*(void **)&name = dlsym(library, "clang_" #name))) { fprintf(stderr, "error: this libclang has no clang_" #name "\n"); return 2; }
  EACH_FUNCTION(LOAD)
  root = argv[2];
  out = fopen(argv[3], "w");
  if (!out) return 2;
  IndexerCallbacks calls = { 0 };
  calls.indexDeclaration = declared;
  calls.indexEntityReference = used;
  void *unit = 0;
  int failed = indexSourceFileFullArgv(IndexAction_create(createIndex(0, 0)), 0, &calls, sizeof calls, 0, 0, (const char *const *)argv + 4, argc - 4, 0, 0, &unit, 0);
  int errors = 0;
  for (unsigned i = 0, n = unit ? getNumDiagnostics(unit) : 0; i < n; i++) {
    void *diagnostic = getDiagnostic(unit, i);
    if (getDiagnosticSeverity(diagnostic) >= SEVERITY_ERROR) {
      CXString text = formatDiagnostic(diagnostic, defaultDiagnosticDisplayOptions());
      fprintf(stderr, "%s\n", getCString(text));
      disposeString(text);
      errors++;
    }
    disposeDiagnostic(diagnostic);
  }
  if (fclose(out)) return 2;
  if (failed || !unit) { fprintf(stderr, "error: clang couldn't read %s\n", argv[argc - 1]); return 2; }
  return errors ? 1 : 0;
}
`;

/**
 * What the readers of all files wrote, as one index in the form `parseCompilerIndex` reads. A header is read with every
 * file that includes it: what comes out the same is kept once.
 */
export function joinedIndex(read: readonly { text: string; /** When reading began (epoch ms). */ at: number }[]): string {
  const out: string[] = [];
  const records = new Set<string>();
  for (const { text, at } of read) {
    const files = new Map<string, string[]>();
    for (const line of text.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab === 0) out.push(line.slice(1));
      else if (tab > 0) (files.get(line.slice(0, tab)) ?? files.set(line.slice(0, tab), []).get(line.slice(0, tab))!).push(line.slice(tab + 1));
    }
    for (const [file, rows] of files) {
      const record = hashText(rows.join('\n'));
      out.push(`F\t${at}\t${record}\t${file}`);
      if (!records.has(`${record}\t${file}`)) out.push(...rows);
      records.add(`${record}\t${file}`);
    }
  }
  return out.join('\n');
}
