/**
 * A shared sub-MCP keeps the folder of whoever called it first. A relative path from another project
 * would then be read or written there, so the reply says which folder that is.
 */
const PATH_WORDS = new Set(['path', 'paths', 'file', 'files', 'filename', 'filepath', 'dir', 'dirs', 'directory', 'folder', 'folders', 'output']);
const FOLDER_WORDS = new Set(['dir', 'directory', 'folder']);
const PATH_IN_TEXT = /\b(?:path|file|filename|dir|directory|folder|output)s?\b/i;
const MIME = /^(?:audio|video|image|text|application|font|model|multipart)\/[\w.+-]+$/i;
const EXTENSION = /[^\\/.]\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const MAX_PATH_CHARS = 500;
const MAX_VALUES = 500;

/** `outputDir`, `output_dir` and `output-dir` -> ["output", "dir"] */
const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function looksRelative(value: string, name: string, description: string): boolean {
  if (!value || value.length > MAX_PATH_CHARS || /[\r\n]/.test(value)) return false;
  // Absolute, home, drive letter and every URL scheme.
  if (/^(?:[\\/~]|[A-Za-z][A-Za-z0-9+.-]*:)/.test(value) || MIME.test(value)) return false;
  if (/^\.{1,2}[\\/]/.test(value)) return true;
  const separated = /[^\s\\/][\\/][^\s\\/]/.test(value);
  const words = wordsOf(name);
  if (words.some((w) => PATH_WORDS.has(w)) || PATH_IN_TEXT.test(description)) {
    return separated || EXTENSION.test(value) || (FOLDER_WORDS.has(words.at(-1) ?? '') && /^[\w.-]+$/.test(value));
  }
  // Nothing says that it is a path: "owner/repo" and "example.com" are none.
  return separated && EXTENSION.test(value) && !/\s/.test(value);
}

/** True when an argument holds what looks like a relative file path. */
export function hasRelativePath(schema: Record<string, unknown> | undefined, args: Record<string, unknown>): boolean {
  let left = MAX_VALUES;
  const walk = (value: unknown, name: string, description: string, at: unknown): boolean => {
    if (left-- <= 0) return false;
    if (typeof value === 'string') return looksRelative(value, name, description);
    if (!value || typeof value !== 'object') return false;
    const s = (at ?? {}) as { properties?: Record<string, unknown>; items?: unknown };
    if (Array.isArray(value)) return value.some((v) => walk(v, name, description, s.items));
    return Object.entries(value).some(([key, v]) => {
      const child = s.properties?.[key] as { description?: unknown } | undefined;
      return walk(v, key, typeof child?.description === 'string' ? child.description : '', child);
    });
  };
  return walk(args, '', '', schema);
}

export function sharedCwdNote(mcp: string, folder: string, fixedFolder: boolean): string {
  return (
    `[${mcp} is shared and runs in ${folder}, so relative paths are resolved there. Use absolute paths` +
    `${fixedFolder ? '' : `, or set sessionMode: "per-session" for ${mcp} to start it in the folder of each caller`}.]`
  );
}
