// Reads the index that the Swift compiler and its clang write as they build. Apple's library for it (`libIndexStore`,
// part of every Swift toolchain) has only a C interface, which Node can't call, so this is a small C program, compiled
// once per toolchain with the clang beside that library. It is kept here as text so that the published package needs no file of its own.
// The declarations are from indexstore_functions.h in swiftlang/indexstore-db.

/**
 * Usage: `reader <libIndexStore> <index store> <repo>/`. Prints one tab-separated line per fact:
 *   F <when it was indexed, epoch ms> <record> <file>   what follows is about this file
 *   D <line> <column> <kind> <id> <name>                a declaration with its code
 *   C <line> <column> <kind> <id> <name>                a declaration without it (in a header, a protocol)
 *   R <line> <column> <kind> <id> <name>                a use of one
 *   G <line> <column> <kind> <id> <name>                a use it may have only guessed: a message to an `id` or \`super\`
 *   U <line> <column> <kind> <id> <name>                a function's name without a call: one handed over (\`every(ring)\`)
 *   V <line> <column> <kind> <id> <name>                a call of a virtual C++ method
 *   O <id> <id>                                         the first overrides or implements the second
 * Only what the index's units name is read: records left behind by an older build are not. A header is in the unit of
 * every file that includes it: its record is printed the first time, and after that only the line that names it.
 */
export const INDEX_READER = String.raw`
#include <dlfcn.h>
#include <limits.h>
#include <search.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { const char *data; size_t length; } str;
typedef void *ref;

#define EACH_FUNCTION(F) \
  F(ref, store_create, (const char *, ref *)) \
  F(bool, store_units_apply_f, (ref, unsigned, void *, bool (*)(void *, str))) \
  F(bool, store_get_unit_modification_time, (ref, const char *, int64_t *, int64_t *, ref *)) \
  F(ref, unit_reader_create, (ref, const char *, ref *)) \
  F(void, unit_reader_dispose, (ref)) \
  F(str, unit_reader_get_working_dir, (ref)) \
  F(bool, unit_reader_dependencies_apply_f, (ref, void *, bool (*)(void *, ref))) \
  F(unsigned, unit_dependency_get_kind, (ref)) \
  F(bool, unit_dependency_is_system, (ref)) \
  F(str, unit_dependency_get_name, (ref)) \
  F(str, unit_dependency_get_filepath, (ref)) \
  F(ref, record_reader_create, (ref, const char *, ref *)) \
  F(void, record_reader_dispose, (ref)) \
  F(bool, record_reader_occurrences_apply_f, (ref, void *, bool (*)(void *, ref))) \
  F(ref, occurrence_get_symbol, (ref)) \
  F(uint64_t, occurrence_get_roles, (ref)) \
  F(void, occurrence_get_line_col, (ref, unsigned *, unsigned *)) \
  F(bool, occurrence_relations_apply_f, (ref, void *, bool (*)(void *, ref))) \
  F(uint64_t, symbol_relation_get_roles, (ref)) \
  F(ref, symbol_relation_get_symbol, (ref)) \
  F(unsigned, symbol_get_kind, (ref)) \
  F(str, symbol_get_name, (ref)) \
  F(str, symbol_get_usr, (ref))

#define DECLARE(ret, name, args) static ret (*name) args;
EACH_FUNCTION(DECLARE)

enum { DECLARATION = 1 << 0, DEFINITION = 1 << 1, REFERENCE = 1 << 2, CALL = 1 << 5, DYNAMIC = 1 << 6, OVERRIDE_OF = 1 << 11, RECEIVED_BY = 1 << 12 };
enum { DEPENDS_ON_RECORD = 2, KIND_MODULE = 1, KIND_FUNCTION = 12, KIND_INSTANCE_METHOD = 16, KIND_STATIC_METHOD = 18, KIND_PARAMETER = 25 };
static ref store;
static const char *root;
static void *printed;
typedef struct { long long time; str directory; } unit_facts;

static void put(str s) { fwrite(s.data, 1, s.length, stdout); }
static bool copy(char *out, size_t size, str s) {
  if (s.length >= size) return false;
  memcpy(out, s.data, s.length);
  out[s.length] = 0;
  return true;
}

static bool each_relation(void *symbol, ref relation) {
  if (symbol_relation_get_roles(relation) & OVERRIDE_OF) {
    printf("O\t");
    put(symbol_get_usr(symbol));
    printf("\t");
    put(symbol_get_usr(symbol_relation_get_symbol(relation)));
    printf("\n");
  }
  return true;
}

static bool each_receiver(void *received, ref relation) {
  if (symbol_relation_get_roles(relation) & RECEIVED_BY) *(bool *)received = true;
  return true;
}

// What an Objective-C message reaches is decided while the app runs. Where the code gives the receiver no class, clang
// names the first method it knows of that name, and says nothing of who receives it.
static bool guessed(ref occurrence, ref symbol, uint64_t roles, unsigned kind) {
  str usr = symbol_get_usr(symbol);
  bool received = false;
  if (!(roles & CALL) || kind != KIND_INSTANCE_METHOD || usr.length < 7 || strncmp(usr.data, "c:objc(", 7)) return false;
  occurrence_relations_apply_f(occurrence, &received, each_receiver);
  return !received;
}

static bool is_function(unsigned kind) { return kind == KIND_FUNCTION || (kind >= KIND_INSTANCE_METHOD && kind <= KIND_STATIC_METHOD); }

static bool is_cpp(ref symbol) { str usr = symbol_get_usr(symbol); return usr.length > 3 && !strncmp(usr.data, "c:@", 3); }

static bool each_occurrence(void *context, ref occurrence) {
  uint64_t roles = occurrence_get_roles(occurrence);
  ref symbol = occurrence_get_symbol(occurrence);
  unsigned kind = symbol_get_kind(symbol), line, column;
  if (!(roles & (DECLARATION | DEFINITION | REFERENCE)) || kind == KIND_MODULE || kind == KIND_PARAMETER) return true;
  occurrence_get_line_col(occurrence, &line, &column);
  printf("%c\t%u\t%u\t%u\t", roles & DEFINITION ? 'D' : roles & DECLARATION ? 'C' : guessed(occurrence, symbol, roles, kind) ? 'G' : is_function(kind) && !(roles & CALL) ? 'U' : roles & DYNAMIC && is_cpp(symbol) ? 'V' : 'R', line, column, kind);
  put(symbol_get_usr(symbol));
  printf("\t");
  put(symbol_get_name(symbol));
  printf("\n");
  if (roles & (DECLARATION | DEFINITION)) occurrence_relations_apply_f(occurrence, symbol, each_relation);
  return true;
}

static bool each_dependency(void *context, ref dependency) {
  unit_facts *unit = context;
  char name[4096], named[8192], file[PATH_MAX], line[4096 + PATH_MAX + 1];
  ref error = 0;
  if (unit_dependency_get_kind(dependency) != DEPENDS_ON_RECORD || unit_dependency_is_system(dependency) || !copy(name, sizeof name, unit_dependency_get_name(dependency))) return true;
  str path = unit_dependency_get_filepath(dependency);
  size_t start = 0;
  if (path.length && path.data[0] != '/' && copy(named, sizeof named / 2, unit->directory)) {
    start = strlen(named);
    named[start++] = '/';
  }
  // Xcode names a file in /private/tmp as /tmp, so what a path leads to is compared, not how it is written.
  if (!copy(named + start, sizeof named - start, path) || !realpath(named, file) || strncmp(file, root, strlen(root))) return true;
  snprintf(line, sizeof line, "%s\t%s", name, file);
  printf("F\t%lld\t%s\n", unit->time, line);
  if (tfind(line, &printed, (int (*)(const void *, const void *))strcmp)) return true;
  tsearch(strdup(line), &printed, (int (*)(const void *, const void *))strcmp);
  ref reader = record_reader_create(store, name, &error);
  if (!reader) return true;
  record_reader_occurrences_apply_f(reader, 0, each_occurrence);
  record_reader_dispose(reader);
  return true;
}

static bool each_unit(void *context, str unit) {
  char name[4096];
  ref error = 0;
  int64_t seconds = 0, nanoseconds = 0;
  if (!copy(name, sizeof name, unit)) return true;
  ref reader = unit_reader_create(store, name, &error);
  if (!reader) return true;
  store_get_unit_modification_time(store, name, &seconds, &nanoseconds, &error);
  unit_facts facts = { (long long)seconds * 1000 + nanoseconds / 1000000, unit_reader_get_working_dir(reader) };
  unit_reader_dependencies_apply_f(reader, &facts, each_dependency);
  unit_reader_dispose(reader);
  return true;
}

int main(int argc, char **argv) {
  if (argc != 4) return 2;
  void *library = dlopen(argv[1], RTLD_LAZY);
  if (!library) { fprintf(stderr, "%s\n", dlerror()); return 1; }
#define LOAD(ret, name, args) \
  if (!(*(void **)&name = dlsym(library, "indexstore_" #name))) { fprintf(stderr, "this toolchain's index library has no indexstore_" #name "\n"); return 1; }
  EACH_FUNCTION(LOAD)
  ref error = 0;
  root = argv[3];
  store = store_create(argv[2], &error);
  if (!store) { fprintf(stderr, "the index can't be opened\n"); return 1; }
  store_units_apply_f(store, 1, 0, each_unit);
  return 0;
}
`;
