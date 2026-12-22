/**
 * Zero-dependency strict YAML 1.2 subset parser, YAML emitter, and unified
 * `geometer.charter/1` (YAML or JSON) document loader.
 *
 * Security and correctness guarantees for public Worker inputs:
 * - Rejects duplicate mapping keys in both block and flow mappings.
 * - Rejects YAML anchors (`&`), aliases (`*`), and custom tags (`!`) to avoid
 *   alias-expansion attacks and ambiguous type coercion.
 * - Enforces a maximum nesting depth (`MAX_YAML_DEPTH = 64`, matching `canon.ts`).
 * - Uses prototype-free objects (`Object.create(null)`) for parsed mappings so
 *   keys such as `__proto__` cannot pollute prototypes and fail strict schema checks.
 * - Rejects floating-point literals (such as `7.0` or `1e2`) wherever the
 *   `geometer.charter/1` schema requires an integer, matching `parseCharter`.
 */

import {
  CharterValidationError,
  parseCharter,
  validateCharter,
  type Charter,
} from "../../typescript/src/charter.ts";
import { DecodeError } from "../../typescript/src/canon.ts";

/** Maximum permitted container nesting depth (aligned with `geo/2` `canon.ts`). */
export const MAX_YAML_DEPTH = 64;

/** Error thrown when a YAML document violates strict YAML 1.2 subset rules. */
export class YamlParseError extends Error {
  /** 1-based line number where the syntax error occurred, when known. */
  readonly line: number | undefined;

  constructor(message: string, line?: number) {
    super(line !== undefined ? `YAML line ${line}: ${message}` : `YAML: ${message}`);
    this.name = "YamlParseError";
    this.line = line;
  }
}

interface SourceLine {
  readonly lineNo: number;
  readonly raw: string;
  readonly indent: number;
  readonly content: string;
}

const INT_RE = /^-?(0|[1-9][0-9]*)$/;
const FLOAT_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+(?:[eE][+-]?[0-9]+)?|[eE][+-]?[0-9]+)$/;
const BLOCK_SCALAR_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:\s+#.*)?$/;

/**
 * Parses a YAML 1.2 subset document into plain JS values (prototype-free
 * objects, arrays, strings, booleans, numbers, or `null`).
 *
 * Throws {@link YamlParseError} on malformed syntax, duplicate keys, tabs in
 * indentation, anchors/aliases/tags, multiple documents, or excessive nesting.
 */
export function parseYaml(input: string): unknown {
  if (typeof input !== "string") {
    throw new YamlParseError("input must be a string");
  }

  // Strip optional UTF-8 BOM and normalize line endings.
  const normalized = (input.startsWith("\uFEFF") ? input.slice(1) : input)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  const rawLines = normalized.split("\n");
  const lines: SourceLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const lineNo = i + 1;
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent++;
    // Reject tab indentation on any non-blank, non-comment line.
    if (indent < raw.length && raw[indent] === "\t") {
      const restTrimmed = raw.slice(indent).trim();
      if (restTrimmed.length > 0 && !restTrimmed.startsWith("#")) {
        throw new YamlParseError("tabs are not allowed for indentation", lineNo);
      }
    }
    lines.push({
      lineNo,
      raw,
      indent,
      content: raw.slice(indent),
    });
  }

  const parser = new YamlParser(lines);
  return parser.parseDocument();
}

/**
 * Parses either a YAML or JSON `geometer.charter/1` document and validates it
 * against the normative TypeScript validator (`validateCharter` / `parseCharter`).
 *
 * JSON inputs starting with `{` use `parseCharter` directly (strict RFC 8259
 * decoding via `canon.ts`), falling back to `parseYaml` only when the input is
 * YAML flow syntax (for example unquoted keys `{spec: geometer.charter/1}`).
 */
export function parseCharterDocument(raw: string): Charter {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new CharterValidationError(["$: charter content must be a non-empty YAML or JSON string"]);
  }

  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      return parseCharter(raw);
    } catch (err) {
      // Preserve strict JSON errors (duplicate keys, depth limits, schema violations).
      // Only fall back to YAML flow parsing when JSON syntax itself failed.
      const cause = err instanceof CharterValidationError ? err.cause : undefined;
      const isJsonSyntaxOnly = cause instanceof DecodeError && cause.cls === "syntax";
      if (!isJsonSyntaxOnly) {
        throw err;
      }
    }
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CharterValidationError([msg], { cause: err });
  }
  return validateCharter(parsed);
}

// ---------------------------------------------------------------------------
// Strict YAML 1.2 subset parser implementation
// ---------------------------------------------------------------------------

class YamlParser {
  private readonly lines: readonly SourceLine[];
  private idx = 0;

  constructor(lines: readonly SourceLine[]) {
    this.lines = lines;
  }

  parseDocument(): unknown {
    this.skipTrivia();
    if (this.idx >= this.lines.length) {
      throw new YamlParseError("document is empty");
    }

    // Handle optional leading `---` document start marker.
    const first = this.lines[this.idx];
    const firstNoComment = stripInlineComment(first.content);
    if (first.indent === 0 && (firstNoComment === "---" || firstNoComment.startsWith("--- "))) {
      const afterMarker = firstNoComment.slice(3).trim();
      this.idx++;
      if (afterMarker.length > 0) {
        const value = this.parseInlineValue(afterMarker, first.lineNo, 0);
        this.assertNoTrailingDocument();
        return value;
      }
      this.skipTrivia();
      if (this.idx >= this.lines.length) {
        return null;
      }
    }

    const startLine = this.lines[this.idx];
    if (this.isDocumentEnd(startLine)) {
      this.idx++;
      this.assertNoTrailingDocument();
      return null;
    }

    const value = this.parseBlockNode(startLine.indent, 0);
    this.assertNoTrailingDocument();
    return value;
  }

  private assertNoTrailingDocument(): void {
    this.skipTrivia();
    if (this.idx >= this.lines.length) return;

    const line = this.lines[this.idx];
    if (this.isDocumentEnd(line)) {
      this.idx++;
      this.skipTrivia();
    }
    if (this.idx < this.lines.length) {
      const extra = this.lines[this.idx];
      const text = stripInlineComment(extra.content);
      if (extra.indent === 0 && (text === "---" || text.startsWith("--- "))) {
        throw new YamlParseError("multiple YAML documents are not supported", extra.lineNo);
      }
      throw new YamlParseError(`unexpected trailing content: ${JSON.stringify(text)}`, extra.lineNo);
    }
  }

  private isBlankOrComment(line: SourceLine): boolean {
    const trimmed = line.content.trim();
    return trimmed.length === 0 || trimmed.startsWith("#");
  }

  private isDocumentStart(line: SourceLine): boolean {
    if (line.indent !== 0) return false;
    const text = stripInlineComment(line.content);
    return text === "---" || text.startsWith("--- ");
  }

  private isDocumentEnd(line: SourceLine): boolean {
    if (line.indent !== 0) return false;
    const text = stripInlineComment(line.content);
    return text === "...";
  }

  private skipTrivia(): void {
    while (this.idx < this.lines.length && this.isBlankOrComment(this.lines[this.idx])) {
      this.idx++;
    }
  }

  private peekSignificant(): SourceLine | undefined {
    let j = this.idx;
    while (j < this.lines.length && this.isBlankOrComment(this.lines[j])) {
      j++;
    }
    const line = this.lines[j];
    if (!line || this.isDocumentEnd(line) || this.isDocumentStart(line)) {
      return undefined;
    }
    return line;
  }

  private checkDepth(depth: number, lineNo: number): void {
    if (depth > MAX_YAML_DEPTH) {
      throw new YamlParseError(`nesting deeper than ${MAX_YAML_DEPTH}`, lineNo);
    }
  }

  private parseBlockNode(expectedIndent: number, depth: number): unknown {
    this.skipTrivia();
    const line = this.lines[this.idx];
    this.checkDepth(depth, line.lineNo);

    if (line.indent !== expectedIndent) {
      throw new YamlParseError(
        `expected indentation ${expectedIndent}, got ${line.indent}`,
        line.lineNo,
      );
    }

    const cleaned = stripInlineComment(line.content);
    rejectUnsupportedPrefix(cleaned, line.lineNo);

    if (isSequenceMarker(line.content)) {
      return this.parseSequence(expectedIndent, depth);
    }
    if (cleaned.startsWith("[") || cleaned.startsWith("{")) {
      return this.parseFlowFromCurrentLine(line.content, depth);
    }
    if (BLOCK_SCALAR_RE.test(line.content.trim())) {
      this.idx++;
      return this.parseBlockScalar(line.content.trim(), expectedIndent - 1, line.lineNo);
    }
    if (findMappingColon(line.content) !== undefined) {
      return this.parseMapping(expectedIndent, depth);
    }

    // Standalone scalar value.
    this.idx++;
    return parseScalar(cleaned, line.lineNo);
  }

  private parseMapping(mapIndent: number, depth: number): Record<string, unknown> {
    this.checkDepth(depth, this.lines[this.idx].lineNo);
    const obj: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();

    while (true) {
      this.skipTrivia();
      if (this.idx >= this.lines.length) break;

      const line = this.lines[this.idx];
      if (this.isDocumentEnd(line) || this.isDocumentStart(line)) break;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new YamlParseError(
          `unexpected indentation ${line.indent} inside mapping at indent ${mapIndent}`,
          line.lineNo,
        );
      }
      if (isSequenceMarker(line.content)) {
        break;
      }

      this.parseMappingEntry(line, line.content, mapIndent, depth, obj, seen);
    }

    return obj;
  }

  private parseMappingEntry(
    line: SourceLine,
    entryText: string,
    mapIndent: number,
    depth: number,
    obj: Record<string, unknown>,
    seen: Set<string>,
  ): void {
    const split = findMappingColon(entryText);
    if (!split) {
      throw new YamlParseError("expected mapping key followed by ':'", line.lineNo);
    }

    const { key, rest } = split;
    if (seen.has(key)) {
      throw new YamlParseError(`duplicate key ${JSON.stringify(key)}`, line.lineNo);
    }
    seen.add(key);

    this.idx++;
    obj[key] = this.parseMappingValue(rest, mapIndent, line.lineNo, depth);
  }

  private parseMappingValue(
    rawRest: string,
    parentIndent: number,
    lineNo: number,
    depth: number,
  ): unknown {
    const trimmedRest = rawRest.trim();
    const cleanedRest = stripInlineComment(trimmedRest);

    if (cleanedRest.length === 0) {
      const next = this.peekSignificant();
      if (!next || next.indent < parentIndent) {
        return null;
      }
      if (next.indent === parentIndent) {
        // YAML permits block sequence items at the same indent as their parent mapping key.
        if (isSequenceMarker(next.content)) {
          return this.parseSequence(parentIndent, depth + 1);
        }
        return null;
      }
      return this.parseBlockNode(next.indent, depth + 1);
    }

    rejectUnsupportedPrefix(cleanedRest, lineNo);

    if (BLOCK_SCALAR_RE.test(trimmedRest)) {
      return this.parseBlockScalar(trimmedRest, parentIndent, lineNo);
    }
    if (cleanedRest.startsWith("[") || cleanedRest.startsWith("{")) {
      return this.parseFlowInlineOrMultiline(trimmedRest, lineNo, depth + 1);
    }
    return parseScalar(cleanedRest, lineNo);
  }

  private parseSequence(seqIndent: number, depth: number): unknown[] {
    this.checkDepth(depth, this.lines[this.idx].lineNo);
    const items: unknown[] = [];

    while (true) {
      this.skipTrivia();
      if (this.idx >= this.lines.length) break;

      const line = this.lines[this.idx];
      if (this.isDocumentEnd(line) || this.isDocumentStart(line)) break;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new YamlParseError(
          `unexpected indentation ${line.indent} inside sequence at indent ${seqIndent}`,
          line.lineNo,
        );
      }
      if (!isSequenceMarker(line.content)) {
        break;
      }

      // Advance past `-` and any spaces immediately following it to compute item column.
      let afterDash = 1;
      while (afterDash < line.content.length && line.content[afterDash] === " ") {
        afterDash++;
      }
      if (afterDash < line.content.length && line.content[afterDash] === "\t") {
        throw new YamlParseError("tabs are not allowed after '-'", line.lineNo);
      }

      const itemIndent = seqIndent + afterDash;
      const itemRaw = line.content.slice(afterDash);
      const itemCleaned = stripInlineComment(itemRaw);

      if (itemCleaned.length === 0) {
        this.idx++;
        const next = this.peekSignificant();
        if (!next || next.indent <= seqIndent) {
          items.push(null);
        } else {
          items.push(this.parseBlockNode(next.indent, depth + 1));
        }
        continue;
      }

      rejectUnsupportedPrefix(itemCleaned, line.lineNo);

      if (BLOCK_SCALAR_RE.test(itemRaw.trim())) {
        this.idx++;
        items.push(this.parseBlockScalar(itemRaw.trim(), seqIndent, line.lineNo));
        continue;
      }

      if (itemCleaned.startsWith("[") || itemCleaned.startsWith("{")) {
        this.idx++;
        items.push(this.parseFlowInlineOrMultiline(itemRaw.trim(), line.lineNo, depth + 1));
        continue;
      }

      // Compact nested mapping inside a sequence item: `- key: value` followed by
      // sibling keys aligned at `itemIndent`.
      if (findMappingColon(itemRaw) !== undefined) {
        items.push(this.parseInlineSequenceMapping(line, itemRaw, itemIndent, depth + 1));
        continue;
      }

      this.idx++;
      items.push(parseScalar(itemCleaned, line.lineNo));
    }

    return items;
  }

  private parseInlineSequenceMapping(
    firstLine: SourceLine,
    firstEntryText: string,
    itemIndent: number,
    depth: number,
  ): Record<string, unknown> {
    this.checkDepth(depth, firstLine.lineNo);
    const obj: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();

    this.parseMappingEntry(firstLine, firstEntryText, itemIndent, depth, obj, seen);

    // Consume additional keys belonging to the same mapping item at `itemIndent`.
    while (true) {
      this.skipTrivia();
      if (this.idx >= this.lines.length) break;

      const line = this.lines[this.idx];
      if (this.isDocumentEnd(line) || this.isDocumentStart(line)) break;
      if (line.indent < itemIndent) break;
      if (line.indent > itemIndent) {
        throw new YamlParseError(
          `unexpected indentation ${line.indent} inside sequence mapping`,
          line.lineNo,
        );
      }
      if (isSequenceMarker(line.content)) break;

      this.parseMappingEntry(line, line.content, itemIndent, depth, obj, seen);
    }

    return obj;
  }

  private parseBlockScalar(header: string, parentIndent: number, headerLineNo: number): string {
    const m = BLOCK_SCALAR_RE.exec(header);
    if (!m) {
      throw new YamlParseError(`invalid block scalar header ${JSON.stringify(header)}`, headerLineNo);
    }

    const style = m[1] as "|" | ">";
    const chomp = (m[2] ?? m[5] ?? "clip") as "-" | "+" | "clip";
    const explicitIndentDigit = m[3] ?? m[4];

    let contentIndent =
      explicitIndentDigit !== undefined ? parentIndent + Number(explicitIndentDigit) : -1;

    const collected: Array<{ blank: boolean; raw: string; indent: number }> = [];

    while (this.idx < this.lines.length) {
      const line = this.lines[this.idx];
      const isBlank = line.raw.trim().length === 0;
      if (isBlank) {
        collected.push({ blank: true, raw: line.raw, indent: line.raw.length });
        this.idx++;
        continue;
      }

      if (line.indent <= parentIndent) {
        break;
      }

      if (contentIndent === -1) {
        contentIndent = line.indent;
      }
      if (line.indent < contentIndent) {
        break;
      }

      collected.push({ blank: false, raw: line.raw, indent: line.indent });
      this.idx++;
    }

    // Separate trailing blank lines for chomping behavior.
    let trailingBlanks = 0;
    while (collected.length > 0 && collected[collected.length - 1].blank) {
      collected.pop();
      trailingBlanks++;
    }

    if (collected.length === 0) {
      return chomp === "+" ? "\n".repeat(trailingBlanks) : "";
    }

    const bodyLines = collected.map((entry) =>
      entry.blank ? "" : entry.raw.slice(contentIndent),
    );

    let result: string;
    if (style === "|") {
      result = bodyLines.join("\n");
    } else {
      // Folded block scalar (`>`): fold single newlines between non-blank,
      // non-indented lines into a single space while preserving blank lines
      // and more-indented lines.
      let out = "";
      for (let i = 0; i < bodyLines.length; i++) {
        const cur = bodyLines[i];
        if (i === 0) {
          out += cur;
          continue;
        }
        const prev = bodyLines[i - 1];
        const prevMoreIndented = prev.startsWith(" ") || prev.startsWith("\t");
        const curMoreIndented = cur.startsWith(" ") || cur.startsWith("\t");
        if (cur === "") {
          out += "\n";
        } else if (prev === "") {
          // Each preceding blank line already emitted a newline.
          out += cur;
        } else if (prevMoreIndented || curMoreIndented) {
          out += "\n" + cur;
        } else {
          out += " " + cur;
        }
      }
      result = out;
    }

    if (chomp === "-") {
      return result;
    }
    if (chomp === "+") {
      return result + "\n" + "\n".repeat(trailingBlanks);
    }
    return result + "\n";
  }

  private parseFlowFromCurrentLine(firstText: string, depth: number): unknown {
    const lineNo = this.lines[this.idx].lineNo;
    this.idx++;
    return this.parseFlowInlineOrMultiline(firstText.trim(), lineNo, depth);
  }

  private parseFlowInlineOrMultiline(firstChunk: string, lineNo: number, depth: number): unknown {
    let combined = firstChunk;
    while (!flowBracketsBalanced(combined) && this.idx < this.lines.length) {
      combined += "\n" + this.lines[this.idx].raw;
      this.idx++;
    }
    return parseFlowValue(combined, lineNo, depth);
  }

  private parseInlineValue(text: string, lineNo: number, depth: number): unknown {
    rejectUnsupportedPrefix(text, lineNo);
    if (text.startsWith("[") || text.startsWith("{")) {
      return this.parseFlowInlineOrMultiline(text, lineNo, depth);
    }
    return parseScalar(text, lineNo);
  }
}

// ---------------------------------------------------------------------------
// Line & scalar helpers
// ---------------------------------------------------------------------------

function isSequenceMarker(content: string): boolean {
  if (!content.startsWith("-")) return false;
  if (content.length === 1) return true;
  const next = content[1];
  return next === " " || next === "\t";
}

function rejectUnsupportedPrefix(text: string, lineNo: number): void {
  if (text.startsWith("&")) {
    throw new YamlParseError("YAML anchors ('&') are not supported", lineNo);
  }
  if (text.startsWith("*")) {
    throw new YamlParseError("YAML aliases ('*') are not supported", lineNo);
  }
  if (text.startsWith("!")) {
    throw new YamlParseError("YAML custom tags ('!') are not supported", lineNo);
  }
}

/** Strips a trailing `# ...` comment outside quotes when preceded by whitespace or start-of-line. */
function stripInlineComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === "\\") {
        i++; // Skip escaped character.
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") {
        i++; // Skip escaped single quote.
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

/**
 * Splits a single mapping line into `{ key, rest }` on the first unquoted `:`
 * followed by whitespace or end-of-line. Returns `undefined` when the line is
 * not a mapping entry.
 */
function findMappingColon(content: string): { key: string; rest: string } | undefined {
  if (content.startsWith("[") || content.startsWith("{")) {
    return undefined;
  }

  // Quoted key (`"key": value` or `'key': value`).
  if (content.startsWith('"') || content.startsWith("'")) {
    const { value: key, nextIndex } = readQuotedString(content, 0, 0);
    let pos = nextIndex;
    while (pos < content.length && (content[pos] === " " || content[pos] === "\t")) pos++;
    if (content[pos] !== ":") return undefined;
    const afterColon = content[pos + 1];
    if (afterColon !== undefined && afterColon !== " " && afterColon !== "\t") {
      return undefined;
    }
    return { key, rest: content.slice(pos + 1) };
  }

  // Unquoted key: scan until `:` followed by whitespace or EOL.
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === "#" && (i === 0 || content[i - 1] === " " || content[i - 1] === "\t")) {
      return undefined;
    }
    if (ch === ":") {
      const next = content[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = content.slice(0, i).trim();
        if (key.length === 0) return undefined;
        return { key, rest: content.slice(i + 1) };
      }
    }
  }
  return undefined;
}

function readQuotedString(
  src: string,
  start: number,
  lineNo: number,
): { value: string; nextIndex: number } {
  const quote = src[start];
  if (quote === "'") {
    let out = "";
    let i = start + 1;
    while (i < src.length) {
      if (src[i] === "'") {
        if (src[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, nextIndex: i + 1 };
      }
      out += src[i];
      i++;
    }
    throw new YamlParseError("unterminated single-quoted string", lineNo || undefined);
  }

  // Double-quoted string with strict YAML 1.2 / JSON escape decoding.
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      return { value: out, nextIndex: i + 1 };
    }
    if (ch === "\\") {
      i++;
      if (i >= src.length) {
        throw new YamlParseError("unterminated escape sequence", lineNo || undefined);
      }
      const esc = src[i++];
      switch (esc) {
        case '"': out += '"'; break;
        case "\\": out += "\\"; break;
        case "/": out += "/"; break;
        case "b": out += "\b"; break;
        case "f": out += "\f"; break;
        case "n": out += "\n"; break;
        case "r": out += "\r"; break;
        case "t": out += "\t"; break;
        case "0": out += "\0"; break;
        case " ": out += " "; break;
        case "x": {
          const code = readHex(src, i, 2, lineNo);
          i += 2;
          out += String.fromCodePoint(code);
          break;
        }
        case "u": {
          const hi = readHex(src, i, 4, lineNo);
          i += 4;
          if (hi >= 0xd800 && hi < 0xdc00) {
            if (src[i] !== "\\" || src[i + 1] !== "u") {
              throw new YamlParseError("lone high surrogate in string", lineNo || undefined);
            }
            i += 2;
            const lo = readHex(src, i, 4, lineNo);
            i += 4;
            if (lo < 0xdc00 || lo >= 0xe000) {
              throw new YamlParseError("invalid low surrogate in string", lineNo || undefined);
            }
            out += String.fromCodePoint(0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00));
          } else if (hi >= 0xdc00 && hi < 0xe000) {
            throw new YamlParseError("lone low surrogate in string", lineNo || undefined);
          } else {
            out += String.fromCodePoint(hi);
          }
          break;
        }
        case "U": {
          const code = readHex(src, i, 8, lineNo);
          i += 8;
          if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
            throw new YamlParseError("invalid Unicode scalar escape", lineNo || undefined);
          }
          out += String.fromCodePoint(code);
          break;
        }
        default:
          throw new YamlParseError(`unsupported escape sequence '\\${esc}'`, lineNo || undefined);
      }
      continue;
    }
    out += ch;
    i++;
  }
  throw new YamlParseError("unterminated double-quoted string", lineNo || undefined);
}

function readHex(src: string, start: number, digits: number, lineNo: number): number {
  const slice = src.slice(start, start + digits);
  if (slice.length !== digits || !/^[0-9a-fA-F]+$/.test(slice)) {
    throw new YamlParseError("invalid hexadecimal escape sequence", lineNo || undefined);
  }
  return Number.parseInt(slice, 16);
}

function parseScalar(raw: string, lineNo: number): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  rejectUnsupportedPrefix(trimmed, lineNo);

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const { value, nextIndex } = readQuotedString(trimmed, 0, lineNo);
    const trailing = trimmed.slice(nextIndex).trim();
    if (trailing.length > 0) {
      throw new YamlParseError(
        `unexpected trailing characters after quoted string: ${JSON.stringify(trailing)}`,
        lineNo,
      );
    }
    return value;
  }

  return parsePlainScalar(trimmed);
}

function parsePlainScalar(token: string): unknown {
  if (token === "null" || token === "Null" || token === "NULL" || token === "~") {
    return null;
  }
  if (token === "true" || token === "True" || token === "TRUE") {
    return true;
  }
  if (token === "false" || token === "False" || token === "FALSE") {
    return false;
  }
  if (token === "-0") {
    return Number.NaN;
  }
  if (INT_RE.test(token)) {
    const n = Number(token);
    if (Number.isSafeInteger(n)) return n;
  }
  if (FLOAT_RE.test(token)) {
    const f = Number(token);
    // Reject float literals (such as `7.0` or `1e2`) where schema integers are required,
    // matching `geometer-sdk/typescript/src/charter.ts`.
    return Number.isInteger(f) ? Number.NaN : f;
  }
  return token;
}

// ---------------------------------------------------------------------------
// Flow collection parser (`[...]` and `{...}`)
// ---------------------------------------------------------------------------

function flowBracketsBalanced(src: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let inComment = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && src[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      inComment = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth <= 0) return true;
    }
  }
  return depth <= 0 && quote === null;
}

function parseFlowValue(src: string, lineNo: number, initialDepth: number): unknown {
  let pos = 0;

  const skipWsAndComments = (): void => {
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        pos++;
      } else if (ch === "#") {
        while (pos < src.length && src[pos] !== "\n") pos++;
      } else {
        break;
      }
    }
  };

  const readNode = (depth: number): unknown => {
    if (depth > MAX_YAML_DEPTH) {
      throw new YamlParseError(`nesting deeper than ${MAX_YAML_DEPTH}`, lineNo);
    }
    skipWsAndComments();
    if (pos >= src.length) {
      throw new YamlParseError("unexpected end of flow collection", lineNo);
    }

    const ch = src[pos];
    if (ch === "&" || ch === "*" || ch === "!") {
      throw new YamlParseError(`unsupported YAML indicator '${ch}' in flow collection`, lineNo);
    }
    if (ch === "[") return readFlowArray(depth);
    if (ch === "{") return readFlowObject(depth);
    if (ch === '"' || ch === "'") {
      const { value, nextIndex } = readQuotedString(src, pos, lineNo);
      pos = nextIndex;
      return value;
    }

    const start = pos;
    while (pos < src.length) {
      const c = src[pos];
      if (c === "," || c === "]" || c === "}" || c === "\n" || c === "\r") break;
      if (c === "#" && pos > start && (src[pos - 1] === " " || src[pos - 1] === "\t")) break;
      pos++;
    }
    const token = src.slice(start, pos).trim();
    if (token.length === 0) {
      throw new YamlParseError("expected value in flow collection", lineNo);
    }
    return parsePlainScalar(token);
  };

  const readFlowArray = (depth: number): unknown[] => {
    pos++; // consume '['
    const arr: unknown[] = [];
    skipWsAndComments();
    if (src[pos] === "]") {
      pos++;
      return arr;
    }
    while (true) {
      arr.push(readNode(depth + 1));
      skipWsAndComments();
      if (src[pos] === ",") {
        pos++;
        skipWsAndComments();
        if (src[pos] === "]") {
          pos++;
          return arr;
        }
      } else if (src[pos] === "]") {
        pos++;
        return arr;
      } else {
        throw new YamlParseError("expected ',' or ']' in flow array", lineNo);
      }
    }
  };

  const readFlowKey = (): string => {
    skipWsAndComments();
    if (pos >= src.length) {
      throw new YamlParseError("unexpected end of flow mapping", lineNo);
    }
    const ch = src[pos];
    if (ch === '"' || ch === "'") {
      const { value, nextIndex } = readQuotedString(src, pos, lineNo);
      pos = nextIndex;
      return value;
    }
    const start = pos;
    while (pos < src.length) {
      const c = src[pos];
      if (c === ":" || c === "," || c === "}" || c === "\n" || c === "\r") break;
      pos++;
    }
    const key = src.slice(start, pos).trim();
    if (key.length === 0) {
      throw new YamlParseError("expected key in flow mapping", lineNo);
    }
    return key;
  };

  const readFlowObject = (depth: number): Record<string, unknown> => {
    pos++; // consume '{'
    const obj: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();
    skipWsAndComments();
    if (src[pos] === "}") {
      pos++;
      return obj;
    }
    while (true) {
      const key = readFlowKey();
      skipWsAndComments();
      if (src[pos] !== ":") {
        throw new YamlParseError("expected ':' after key in flow mapping", lineNo);
      }
      pos++;
      const value = readNode(depth + 1);
      if (seen.has(key)) {
        throw new YamlParseError(`duplicate key ${JSON.stringify(key)}`, lineNo);
      }
      seen.add(key);
      obj[key] = value;

      skipWsAndComments();
      if (src[pos] === ",") {
        pos++;
        skipWsAndComments();
        if (src[pos] === "}") {
          pos++;
          return obj;
        }
      } else if (src[pos] === "}") {
        pos++;
        return obj;
      } else {
        throw new YamlParseError("expected ',' or '}' in flow mapping", lineNo);
      }
    }
  };

  const result = readNode(initialDepth);
  skipWsAndComments();
  if (pos < src.length) {
    throw new YamlParseError(
      `unexpected trailing content after flow collection: ${JSON.stringify(src.slice(pos).trim())}`,
      lineNo,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Strict YAML 1.2 emitter
// ---------------------------------------------------------------------------

const AMBIGUOUS_SCALAR_RE =
  /^(?:null|true|false|yes|no|on|off|y|n|~|[+-]?(?:\.inf|\.nan)|[+-]?(?:0x[0-9a-f]+|0o[0-7]+|0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/i;

const UNSAFE_LEADING_CHARS = new Set([
  "-",
  "?",
  ":",
  ",",
  "[",
  "]",
  "{",
  "}",
  "#",
  "&",
  "*",
  "!",
  "|",
  ">",
  "'",
  '"',
  "%",
  "@",
  "`",
]);

function needsQuotes(s: string): boolean {
  if (s.length === 0) return true;
  if (s.trim() !== s) return true;
  if (UNSAFE_LEADING_CHARS.has(s[0])) return true;
  if (s === "---" || s === "...") return true;
  if (AMBIGUOUS_SCALAR_RE.test(s)) return true;
  if (s.includes(": ") || s.endsWith(":") || s.includes(" #")) return true;
  if (s.includes('"') || s.includes("'") || s.includes("\\")) return true;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Cannot emit non-finite YAML number: ${String(value)}`);
    }
    return String(value);
  }
  if (typeof value === "string") {
    return needsQuotes(value) ? JSON.stringify(value) : value;
  }
  throw new TypeError(`Unsupported YAML scalar type: ${typeof value}`);
}

function formatYamlKey(key: string): string {
  return needsQuotes(key) ? JSON.stringify(key) : key;
}

function emitYamlNode(value: unknown, indent: number): string {
  const pad = " ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const lines: string[] = [];
    for (const item of value) {
      if (item !== null && typeof item === "object") {
        if (Array.isArray(item) && item.length === 0) {
          lines.push(`${pad}- []`);
        } else if (!Array.isArray(item) && Object.keys(item).length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          lines.push(`${pad}-\n${emitYamlNode(item, indent + 2)}`);
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines.join("\n");
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return "{}";
    const lines: string[] = [];
    for (const [k, v] of entries) {
      const keyText = formatYamlKey(k);
      if (Array.isArray(v)) {
        if (v.length === 0) {
          lines.push(`${pad}${keyText}: []`);
        } else {
          lines.push(`${pad}${keyText}:\n${emitYamlNode(v, indent + 2)}`);
        }
      } else if (v !== null && typeof v === "object") {
        const subEntries = Object.entries(v as Record<string, unknown>).filter(
          ([, sv]) => sv !== undefined,
        );
        if (subEntries.length === 0) {
          lines.push(`${pad}${keyText}: {}`);
        } else {
          lines.push(`${pad}${keyText}:\n${emitYamlNode(v, indent + 2)}`);
        }
      } else {
        lines.push(`${pad}${keyText}: ${formatYamlScalar(v)}`);
      }
    }
    return lines.join("\n");
  }

  return `${pad}${formatYamlScalar(value)}`;
}

/**
 * Serializes a JSON-compatible value (such as a validated `geometer.charter/1`
 * object) into clean, deterministic YAML 1.2 text ending with a newline.
 */
export function stringifyYaml(value: unknown): string {
  return emitYamlNode(value, 0) + "\n";
}
