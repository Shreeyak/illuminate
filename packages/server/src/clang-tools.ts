// Finding a clang with its `libclang`, which reads C, C++ and Objective-C where no Swift toolchain does. Only looks at
// files: nothing found here is run.
import * as fs from 'node:fs';
import * as path from 'node:path';

export type ClangTools = { clang: string; library: string };

const names = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
const real = (file: string) => { try { return fs.realpathSync(file); } catch { return null; } };
const newestFirst = (a: string, b: string) => b.localeCompare(a, undefined, { numeric: true });

/** Where a clang could be: each on the PATH, then each LLVM a distribution installed. On a Mac only Homebrew's LLVM. */
export function clangPlaces(platform: NodeJS.Platform = process.platform, env = process.env.PATH ?? ''): string[] {
  // Apple's `/usr/bin/clang` opens a window offering developer tools where there are none, and where there are, the
  // Swift toolchain is found instead.
  if (platform === 'darwin') return ['/opt/homebrew/opt/llvm/bin/clang', '/usr/local/opt/llvm/bin/clang'];
  return [
    ...env.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'clang')),
    ...names('/usr/lib').filter((n) => /^llvm-\d+$/.test(n)).sort(newestFirst).map((n) => `/usr/lib/${n}/bin/clang`),
  ];
}

/** The first of these that is a clang with a `libclang` beside it. */
export function clangWithLibclang(places: readonly string[]): ClangTools | null {
  for (const place of places) {
    const clang = real(place);
    // swiftly's launcher stands in for whichever toolchain is selected: it is no clang to look beside.
    if (!clang || path.basename(clang) === 'swiftly') continue;
    const lib = path.join(path.dirname(path.dirname(clang)), 'lib');
    // `libclang.so`, `libclang-21.so.1`, `libclang.dylib`; not `libclang-cpp`, which has no C interface.
    const library = names(lib).filter((n) => /^libclang(?:-\d+)?\.(?:dylib|so(?:\.\d+)*)$/.test(n)).sort(newestFirst)[0];
    if (library) return { clang, library: path.join(lib, library) };
  }
  return null;
}
