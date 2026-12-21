// Zero-dependency, cross-platform (Windows / macOS / Linux) POSIX ustar/PAX `.tgz` reader
// and safe extractor using Node's built-in `node:zlib` (`gunzipSync`).
// Avoids external `tar` binary dependencies and enforces strict path-traversal protection.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export interface TarEntry {
  /** Normalized POSIX path inside the archive (forward slashes, no leading `./`). */
  path: string;
  /** Type flag: "file" or "directory". */
  type: "file" | "directory";
  /** Raw file bytes (empty for directories). */
  data: Buffer;
}

const BLOCK_SIZE = 512;

function readCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf8");
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  const end = Math.min(offset + BLOCK_SIZE, buf.length);
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = readCString(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar octal size: "${raw}"`);
  }
  return parsed;
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8");
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp < 0) break;
    const len = Number.parseInt(text.slice(i, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(sp + 1, i + len - 1);
    if (record.startsWith("path=")) {
      return record.slice("path=".length);
    }
    i += len;
  }
  return undefined;
}

function validateAndSplitEntryPath(rawPath: string): string[] {
  if (rawPath.includes("\0")) {
    throw new Error(`Tar entry contains NUL byte: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Tar entry contains unsafe backslash separator: ${rawPath}`);
  }
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith("/")) {
    throw new Error(`Tar entry uses an absolute path: ${rawPath}`);
  }
  const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const parts = stripped.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0) {
    throw new Error(`Tar entry resolves to empty path: ${JSON.stringify(rawPath)}`);
  }
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Tar entry attempts path traversal (".."): ${rawPath}`);
    }
    if (/^[a-zA-Z]:/.test(part)) {
      throw new Error(`Tar entry contains Windows drive prefix: ${rawPath}`);
    }
  }
  return parts;
}

/** Parses an uncompressed POSIX ustar/PAX tar buffer into validated entries. */
export function parseTarBuffer(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let nextPaxPath: string | undefined;
  let nextGnuLongName: string | undefined;

  while (offset + BLOCK_SIZE <= tar.length) {
    if (isZeroBlock(tar, offset)) break;

    const name = readCString(tar, offset, 100);
    const size = parseOctal(tar, offset + 124, 12);
    const typeByte = tar[offset + 156] ?? 0;
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const prefix = readCString(tar, offset + 345, 155);

    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar entry "${name}" (declared ${size} bytes)`);
    }
    const data = Buffer.from(tar.subarray(dataStart, dataEnd));
    offset = dataStart + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;

    if (typeFlag === "x") {
      nextPaxPath = parsePaxPath(data);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      nextGnuLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawPath = nextPaxPath ?? nextGnuLongName ?? (prefix ? `${prefix}/${name}` : name);
    nextPaxPath = undefined;
    nextGnuLongName = undefined;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`Refusing unsafe link entry in tarball: ${rawPath}`);
    }
    if (typeFlag !== "0" && typeFlag !== "5") {
      throw new Error(`Unsupported tar entry type "${typeFlag}" for ${rawPath}`);
    }

    const parts = validateAndSplitEntryPath(rawPath);
    entries.push({
      path: parts.join("/"),
      type: typeFlag === "5" ? "directory" : "file",
      data: typeFlag === "5" ? Buffer.alloc(0) : data,
    });
  }

  return entries;
}

/** Reads and validates all entries from a `.tgz` (gzip-compressed tar) file. */
export function readTgzEntries(tgzPath: string): TarEntry[] {
  const gzipped = readFileSync(tgzPath);
  const tar = gunzipSync(gzipped);
  return parseTarBuffer(tar);
}

/** Returns the sorted POSIX paths of all regular files in a `.tgz` archive. */
export function listTgzEntries(tgzPath: string): string[] {
  return readTgzEntries(tgzPath)
    .filter((e) => e.type === "file")
    .map((e) => e.path)
    .sort();
}

/**
 * Safely extracts a `.tgz` archive into `destDir` with strict path-traversal checks
 * and Windows/POSIX path portability.
 */
export function extractTgz(
  tgzPath: string,
  destDir: string,
  options: { stripComponents?: number } = {},
): string[] {
  const strip = options.stripComponents ?? 0;
  const resolvedDest = resolve(destDir);
  mkdirSync(resolvedDest, { recursive: true });

  const entries = readTgzEntries(tgzPath);
  const written: string[] = [];

  for (const entry of entries) {
    const parts = validateAndSplitEntryPath(entry.path);
    const sliced = parts.slice(strip);
    if (sliced.length === 0) continue;

    const target = resolve(resolvedDest, ...sliced);
    if (target !== resolvedDest && !target.startsWith(`${resolvedDest}${sep}`)) {
      throw new Error(`Tar entry escapes destination directory: ${entry.path}`);
    }

    if (entry.type === "directory") {
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, entry.data);
      written.push(sliced.join("/"));
    }
  }

  return written.sort();
}
