// Path anonymization: replaces the identifying root of an absolute path with a short name such as `<project>/`.
//
// The mapping must stay one-to-one: Perfetto finds the source of a slice by looking up its name in
// `viztracer_file_info.functions` and the resulting path in `files`, so two files must never end up with one name.
// Every distinct root therefore gets its own name, numbered by first appearance (`<python>/`, `<python-2>/`, ...).

const ABSOLUTE = /^(?:\/|\\\\|[A-Za-z]:[\\/])/;
const PACKAGES = /[\\/](?:site|dist)-packages[\\/]/;
const STDLIB = /[\\/](?:lib(?:64)?[\\/](?:python|pypy)\d[^\\/]*|Lib)[\\/]/;
/** `/home/X/`, `/Users/X/`, `/root/`, `C:\Users\X\`, the same drive seen from WSL, and homes on a network share. */
const HOME =
  /^(?:(?:\/var)?\/(?:home|Users)\/+[^/]+\/|\/root\/|(?:[A-Z]:|\/(?:mnt\/|cygdrive\/)?[A-Z]|[\\/]{2}(?:\?[\\/]UNC[\\/])?[^\\/]+(?:[\\/][^\\/]+)?)[\\/]+(?:home|Users)[\\/]+[^\\/]+[\\/])/i;
const SHARE = /^[\\/]{2}(?:\?[\\/]UNC[\\/])?[^\\/]+[\\/][^\\/]+[\\/]/i;
/** Names from an earlier scrub are numbered like any other root, so they cannot clash with new ones. */
const PLACEHOLDER = /^(?:<(project|site-packages|python|share)(?:-\d+)?>|(~)(?:-\d+)?)\//;

/** Absolute path outside installed packages and the standard library: a hint for where the project lives. */
export const isUserPath = (path: string): boolean =>
  ABSOLUTE.test(path) && !PACKAGES.test(path) && !STDLIB.test(path);

const rootEnd = (folder: RegExp, path: string): number => {
  const m = folder.exec(path);
  return m === null ? 0 : m.index + m[0].length;
};

export class PathAnonymizer {
  private readonly names = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  constructor(private readonly project: string | null) {
    if (project !== null) this.nameOf("project", project);
  }

  /** The anonymized path, or null when it stays as it is. */
  rewrite(path: string): string | null {
    const placeholder = PLACEHOLDER.exec(path);
    if (placeholder !== null) {
      return this.replace(path, placeholder[1] ?? "~", placeholder[0].length);
    }
    if (!ABSOLUTE.test(path)) return null;
    const home = HOME.exec(path)?.[0].length ?? 0;
    const share = SHARE.exec(path)?.[0].length ?? 0;
    // Any other root has to cover these: a project at `/mnt/c/Users/` would leave the user name behind.
    const required = Math.max(home, share);
    if (this.project !== null && path.startsWith(this.project) && this.project.length >= required) {
      return this.replace(path, "project", this.project.length);
    }
    const packages = rootEnd(PACKAGES, path);
    if (packages > 0 && packages >= required) return this.replace(path, "site-packages", packages);
    const stdlib = rootEnd(STDLIB, path);
    if (stdlib > 0 && stdlib >= required) return this.replace(path, "python", stdlib);
    if (home > 0) return this.replace(path, "~", home);
    return share > 0 ? this.replace(path, "share", share) : null;
  }

  private replace(path: string, kind: string, rootLength: number): string | null {
    const result = this.nameOf(kind, path.slice(0, rootLength)) + path.slice(rootLength);
    return result === path ? null : result;
  }

  private nameOf(kind: string, root: string): string {
    let name = this.names.get(root);
    if (name === undefined) {
      const n = (this.counts.get(kind) ?? 0) + 1;
      this.counts.set(kind, n);
      const label = n === 1 ? kind : `${kind}-${n}`;
      name = kind === "~" ? `${label}/` : `<${label}>/`;
      this.names.set(root, name);
    }
    return name;
  }
}
