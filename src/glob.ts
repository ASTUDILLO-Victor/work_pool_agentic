// Minimal glob matching for scope rules: `**` (any depth), `*` (within one segment) and `?`.
// Paths are compared relative, with forward slashes, and case-insensitively on Windows.

const WINDOWS = process.platform === 'win32';

export function normalizeRelative(relativePath: string): string {
  const forward = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return WINDOWS ? forward.toLowerCase() : forward;
}

export function globToRegExp(glob: string): RegExp {
  const source = normalizeRelative(glob);
  let pattern = '';
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === '*' && source[i + 1] === '*') {
      const slashAfter = source[i + 2] === '/';
      const atStart = i === 0 || source[i - 1] === '/';
      if (atStart && slashAfter) {
        pattern += '(?:.*/)?'; // "**/" matches zero or more directories
        i += 2;
      } else if (atStart && i + 2 === source.length && i > 0) {
        pattern = `${pattern.slice(0, -1)}(?:/.*)?`; // "dir/**" matches the directory and everything under it
        i += 1;
      } else {
        pattern += '.*';
        i += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

export function matchesAny(relativePath: string, globs: string[]): boolean {
  const target = normalizeRelative(relativePath);
  return globs.some((glob) => globToRegExp(glob).test(target));
}
