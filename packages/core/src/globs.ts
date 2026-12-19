/** Repository-relative glob matching shared by lifecycle policy and project rules. */

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${out}$`);
}

/** Whether a repository-relative path matches a relative glob. */
export function matchesGlob(pattern: string, path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return globToRegExp(pattern).test(normalized);
}
