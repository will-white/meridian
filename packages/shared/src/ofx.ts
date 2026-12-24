import type { RowChoice, TradeKind } from "./api.js";
import { csvIdText, type MappedRow } from "./csv.js";
import { sha256Hex } from "./crypto.js";
import type { IsoDate } from "./dates.js";
import { amountMismatch, centsToFixed8, FIXED8_SCALE, formatFixed8, impliedPrice, mulToCents, parseFixed8, valueMismatch, type Fixed8 } from "./decimal.js";
import type { InvestmentTxnType, TransferDirection } from "./enums.js";
import { guessSecurityHints, isCashKey, normalizeCusip, normalizeTicker, tradeSecurityKey } from "./investments.js";
import type { ImportRowError, MappedPosition, MappedTrade } from "./investmentsCsv.js";
import { formatDollars } from "./money.js";
import { sanitizeText } from "./sanitize.js";
import { isInputDate, MAX_INPUT_CENTS, MAX_SPLIT_TERM } from "./wire.js";

/**
 * The OFX and QFX parser (docs/design/phase-6/polish.md §2): pure, no dependency, one forward
 * scan. QFX is OFX with vendor elements, which are ignored. `parseOfx` reads the bytes of a file
 * into its statements; `mapOfxBankRows`, `mapOfxTrades` and `mapOfxPositions` turn one statement
 * into the shapes the CSV import already uses (`MappedRow`, `MappedTrade`, `MappedPosition`), so
 * duplicates, securities, lots and ledger links work the same for both kinds of file. Everything
 * in a file is untrusted: limits on every dimension, no entities but the predefined ones, and
 * every text goes through `sanitizeText`.
 */

export const OFX_LIMITS = {
  bytes: 5_000_000,
  depth: 32,
  elements: 1_000_000,
  statements: 50,
  rows: 20_000,
  leafChars: 2_000,
  fitIdChars: 255,
} as const;

export type OfxErrorCode = "too_large" | "malformed" | "unsupported_encoding" | "unsupported_security" | "ofx_request" | "not_ofx" | "no_statement";

/** A refusal of the whole file. */
export class OfxError extends Error {
  constructor(
    readonly code: OfxErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OfxError";
  }
}

const TOO_LARGE = "The file is too large to read; download a shorter date range";
const malformed = (what: string) => new OfxError("malformed", `The file is damaged: ${what}`);

// ---- Encoding (§2.2) ----

export type OfxEncoding = "utf-8" | "utf-16le" | "utf-16be" | "windows-1252" | "iso-8859-1";

/** Bytes 0x80 to 0x9F of windows-1252 (WHATWG: the five unassigned bytes are the control characters of the same number). */
const WINDOWS_1252 = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161,
  0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
];

/** One byte, one character. (`TextDecoder` has no true Latin-1: its "iso-8859-1" is windows-1252.) */
function decodeSingleByte(bytes: Uint8Array, windows1252: boolean): string {
  const parts: string[] = [];
  const codes = new Uint16Array(8192);
  for (let i = 0; i < bytes.length; i += codes.length) {
    const n = Math.min(codes.length, bytes.length - i);
    for (let j = 0; j < n; j++) {
      const b = bytes[i + j]!;
      codes[j] = windows1252 && b >= 0x80 && b <= 0x9f ? WINDOWS_1252[b - 0x80]! : b;
    }
    parts.push(String.fromCharCode(...codes.subarray(0, n)));
  }
  return parts.join("");
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

interface Decoded {
  text: string;
  encoding: OfxEncoding;
  version: 1 | 2 | null;
  warnings: string[];
}

const HEADER_KEYS = /(OFXHEADER|DATA|VERSION|SECURITY|ENCODING|CHARSET|COMPRESSION|OLDFILEUID|NEWFILEUID)\s*:/gi;

/** The keys of a 1.x header, whatever separates them: line ends, spaces, or nothing at all. */
function readSgmlHeader(header: string): Map<string, string> {
  const out = new Map<string, string>();
  const found = [...header.matchAll(HEADER_KEYS)];
  found.forEach((m, i) => {
    const key = m[1]!.toUpperCase();
    const value = header.slice(m.index + m[0].length, found[i + 1]?.index ?? header.length).trim();
    if (!out.has(key)) out.set(key, (value.split(/\s/)[0] ?? "").toUpperCase());
  });
  return out;
}

const UTF8_FALLBACK = "The file says it is UTF-8 but is not; it was read as Windows-1252. Check accented letters in the preview.";

function decodeAs(bytes: Uint8Array, encoding: "utf-8" | "windows-1252" | "iso-8859-1" | "guess", warnings: string[]): { text: string; encoding: OfxEncoding } {
  if (encoding === "windows-1252") return { text: decodeSingleByte(bytes, true), encoding };
  if (encoding === "iso-8859-1") return { text: decodeSingleByte(bytes, false), encoding };
  const text = decodeUtf8(bytes);
  if (text !== undefined) return { text, encoding: "utf-8" };
  if (encoding === "utf-8") warnings.push(UTF8_FALLBACK);
  return { text: decodeSingleByte(bytes, true), encoding: "windows-1252" };
}

function charsetOf(name: string): "utf-8" | "windows-1252" | "iso-8859-1" {
  switch (name.toUpperCase()) {
    case "UTF-8":
    case "UTF8":
    case "US-ASCII":
      return "utf-8";
    case "WINDOWS-1252":
    case "CP1252":
    case "1252":
      return "windows-1252";
    case "ISO-8859-1":
    case "8859-1":
    case "LATIN1":
      return "iso-8859-1";
    default:
      throw new OfxError("unsupported_encoding", `The file uses the character set "${sanitizeText(name, 40)}", which is not supported`);
  }
}

function decodeOfx(bytes: Uint8Array): Decoded {
  const warnings: string[] = [];
  let bom: { text: string; encoding: OfxEncoding } | undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bom = decodeAs(bytes.subarray(3), "utf-8", warnings);
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) bom = { text: new TextDecoder("utf-16le").decode(bytes), encoding: "utf-16le" };
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) bom = { text: new TextDecoder("utf-16be").decode(bytes), encoding: "utf-16be" };
  let head = bom ? bom.text.slice(0, 2048) : decodeSingleByte(bytes.subarray(0, 2048), false);
  const body = head.search(/<OFX\s*>/i);
  if (body >= 0) head = head.slice(0, body);

  const refuseProtected = (security: string | undefined, compression: string | undefined) => {
    for (const v of [security, compression]) if (v !== undefined && v !== "" && v.toUpperCase() !== "NONE") throw new OfxError("unsupported_security", "The file is encrypted or compressed; download it again without protection");
  };

  const xml = /<\?xml\b[^>]*>/i.exec(head);
  const ofx2 = /<\?OFX\b[^>]*>/i.exec(head);
  if (xml || (ofx2 && /OFXHEADER\s*=\s*["']?2/i.test(ofx2[0]))) {
    refuseProtected(ofx2 ? /\bSECURITY\s*=\s*["']([^"']*)["']/i.exec(ofx2[0])?.[1] : undefined, undefined);
    const declared = xml ? /\bencoding\s*=\s*["']([^"']*)["']/i.exec(xml[0])?.[1] : undefined;
    return { ...(bom ?? decodeAs(bytes, declared === undefined ? "utf-8" : charsetOf(declared), warnings)), version: 2, warnings };
  }
  const keys = readSgmlHeader(head);
  if (keys.has("OFXHEADER")) {
    refuseProtected(keys.get("SECURITY"), keys.get("COMPRESSION"));
    if (bom) return { ...bom, version: 1, warnings };
    const encoding = keys.get("ENCODING") ?? "";
    const charset = keys.get("CHARSET") ?? "";
    let as: Parameters<typeof decodeAs>[1];
    if (encoding === "USASCII" || encoding === "") as = charset === "" ? "windows-1252" : charset === "NONE" ? "guess" : charsetOf(charset);
    else as = charsetOf(encoding);
    return { ...decodeAs(bytes, as, warnings), version: 1, warnings };
  }
  warnings.push("The file has no OFX header; its character set was guessed.");
  return { ...(bom ?? decodeAs(bytes, "guess", warnings)), version: null, warnings };
}

// ---- Tokenizer (§2.3) ----

type OfxNode = string | OfxAggregate;
/** An element with children. Children are kept in a Map (a tag named `__PROTO__` is only a name); `seq` is the file order. */
export interface OfxAggregate {
  name: string;
  seq: number;
  children: Map<string, OfxNode[]>;
}

/** Leaves that banks leave empty: `<MEMO>` followed by another tag is an empty memo, not an element with children. */
const KNOWN_LEAVES = new Set(
  (
    "ACCTID ACCTTYPE AVAILCASH AVGCOSTBASIS BALAMT BANKID BRANCHID BROKERID BUYTYPE BUYPOWER CHECKNUM CODE COMMISSION CORRECTACTION CORRECTFITID CURDEF CURRATE CURSYM DENOMINATOR " +
    "DTASOF DTAVAIL DTEND DTPOSTED DTPRICEASOF DTPURCHASE DTSERVER DTSETTLE DTSTART DTTRADE DTUSER FEES FID FITID HELDINACCT INCOMETYPE INV401KSOURCE LANGUAGE LOAD MARGINBALANCE MARKDOWN MARKUP " +
    "MEMO MESSAGE MKTGINFO MKTVAL NAME NEWUNITS NUMERATOR OLDUNITS ORG PAYEEID POSTYPE REFNUM SECNAME SELLTYPE SERVERTID SEVERITY SHORTBALANCE SIC SRVRTID SUBACCTFROM SUBACCTFUND SUBACCTSEC " +
    "SUBACCTTO TAXES TFERACTION TICKER TOTAL TRNAMT TRNTYPE TRNUID UNIQUEID UNIQUEIDTYPE UNITPRICE UNITS WITHHOLDING"
  ).split(" "),
);
/** Elements that hold the ones we read, so that one the file never closes (a file cut short) still holds them. */
const KNOWN_AGGREGATES = new Set(
  (
    "OFX SIGNONMSGSRSV1 SIGNONMSGSRQV1 SONRS STATUS BANKMSGSRSV1 CREDITCARDMSGSRSV1 INVSTMTMSGSRSV1 SECLISTMSGSRSV1 STMTTRNRS CCSTMTTRNRS INVSTMTTRNRS STMTRS CCSTMTRS INVSTMTRS " +
    "BANKACCTFROM CCACCTFROM INVACCTFROM BANKTRANLIST STMTTRN PAYEE CURRENCY ORIGCURRENCY LEDGERBAL INVTRANLIST INVPOSLIST INVBAL INVPOS SECID SECLIST SECINFO INVTRAN INVBUY INVSELL"
  ).split(" "),
);

/** Text kept for one leaf before it is decoded and cut: enough for `leafChars` characters of entities. */
const LEAF_RAW_MAX = 20_000;
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The predefined and numeric entities, once; anything else stays as text ("AT&T"). */
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,4}));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
    if (code > 0x10ffff) return whole;
    return code === 0 || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
  });
}

const isNameChar = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95;

/** The end of the tag name that starts at `from` (at most 65 characters are looked at). */
function nameEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && i - from <= 64 && isNameChar(text.charCodeAt(i))) i++;
  return i;
}

/** Every name the file closes somewhere: an empty element never closed is an empty value, not a parent. */
function closedNames(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = text.indexOf("</"); i >= 0; i = text.indexOf("</", i + 2)) {
    const end = nameEnd(text, i + 2);
    if (end > i + 2 && end - i - 2 <= 64) out.add(text.slice(i + 2, end).toUpperCase());
  }
  return out;
}

/**
 * One forward scan; each character is looked at a fixed number of times. `cut` holds the elements
 * still open where the file ends, which may lack children; a value the file ends in is dropped.
 */
function readTree(text: string): { root: OfxAggregate; cut: ReadonlySet<OfxAggregate> } {
  const root: OfxAggregate = { name: "", seq: 0, children: new Map() };
  const stack: OfxAggregate[] = [root];
  const closed = closedNames(text);
  let elements = 0;
  /** The start tag whose text is being read. */
  let open: { name: string; seq: number; parts: string[]; length: number } | null = null;
  /** The leaf just stored: its own end tag, if one comes next, closes nothing else. */
  let lastLeaf: string | null = null;

  const append = (name: string, node: OfxNode) => {
    const children = stack[stack.length - 1]!.children;
    const list = children.get(name);
    if (list) list.push(node);
    else children.set(name, [node]);
  };
  const addText = (from: number, to: number, raw = false) => {
    if (open === null || from >= to || open.length >= LEAF_RAW_MAX) return;
    const part = text.slice(from, Math.min(to, from + LEAF_RAW_MAX - open.length));
    open.length += part.length;
    open.parts.push(raw ? part : decodeEntities(part));
  };
  /** The text of the open start tag is complete: it is a leaf, or an element with children. */
  const settle = (atEnd = false) => {
    if (open === null) return;
    const { name, seq, parts } = open;
    open = null;
    const value = parts.join("").trim();
    // Stray text after <OFX> does not turn the whole file into one value.
    if ((value !== "" && name !== "OFX") || KNOWN_LEAVES.has(name) || (!closed.has(name) && !KNOWN_AGGREGATES.has(name))) {
      // The last value of a file cut short may be half of it: "-12" of "-12.50".
      if (!atEnd || stack.length === 1) append(name, value.slice(0, OFX_LIMITS.leafChars));
      lastLeaf = name;
      return;
    }
    if (stack.length > OFX_LIMITS.depth) throw malformed("its elements are nested too deeply");
    const node: OfxAggregate = { name, seq, children: new Map() };
    append(name, node);
    stack.push(node);
    lastLeaf = null;
  };

  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) {
      addText(i, text.length);
      break;
    }
    addText(i, lt);
    const next = text.charCodeAt(lt + 1);
    if (next === 33 /* ! */) {
      if (text.startsWith("<!--", lt)) {
        const end = text.indexOf("-->", lt + 4);
        if (end < 0) throw malformed("a comment is not closed");
        i = end + 3;
        continue;
      }
      if (text.startsWith("<![CDATA[", lt)) {
        const end = text.indexOf("]]>", lt + 9);
        if (end < 0) throw malformed("a CDATA section is not closed");
        addText(lt + 9, end, true);
        i = end + 3;
        continue;
      }
      if (/^<!(DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)/i.test(text.slice(lt, lt + 12))) throw malformed("it declares a document type or an entity, which a bank's file never does");
    }
    if (next === 63 /* ? */) {
      const end = text.indexOf(">", lt + 2);
      if (end < 0) throw malformed("it ends in the middle of a tag");
      i = end + 1;
      continue;
    }
    const isEnd = next === 47; /* / */
    const from = lt + (isEnd ? 2 : 1);
    const to = nameEnd(text, from);
    let gt = to;
    let selfClosing = false;
    if (to > from && to - from <= 64) {
      // Attributes are skipped; a "<" before the ">" means that the first "<" started no tag.
      const c = text.charCodeAt(to);
      if (to < text.length && c !== 62 && c !== 47 && !(c <= 32)) gt = -1;
      else {
        while (gt < text.length && text.charCodeAt(gt) !== 62 && text.charCodeAt(gt) !== 60) gt++;
        if (gt >= text.length) throw malformed("it ends in the middle of a tag");
        if (text.charCodeAt(gt) === 60) gt = -1;
        else selfClosing = text.charCodeAt(gt - 1) === 47 && gt - 1 >= to;
      }
    } else gt = -1;
    if (gt < 0) {
      addText(lt, lt + 1);
      i = lt + 1;
      continue;
    }
    const name = text.slice(from, to).toUpperCase();
    i = gt + 1;
    settle();
    if (isEnd) {
      if (lastLeaf === name) {
        lastLeaf = null;
        continue;
      }
      lastLeaf = null;
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    if (++elements > OFX_LIMITS.elements) throw new OfxError("too_large", TOO_LARGE);
    lastLeaf = null;
    if (selfClosing) append(name, "");
    else open = { name, seq: elements, parts: [], length: 0 };
  }
  settle(true);
  return { root, cut: new Set(stack.slice(1)) };
}

const aggregates = (node: OfxAggregate | undefined, name: string): OfxAggregate[] => (node?.children.get(name) ?? []).filter((n): n is OfxAggregate => typeof n !== "string");
const aggregate = (node: OfxAggregate | undefined, name: string): OfxAggregate | undefined => aggregates(node, name)[0];
/** A leaf's text as the file has it; undefined when it is missing or empty. */
const leaf = (node: OfxAggregate | undefined, name: string): string | undefined => {
  const found = node?.children.get(name)?.find((n) => typeof n === "string") as string | undefined;
  return found === undefined || found === "" ? undefined : found;
};
/** Every child element, in file order. */
const childrenInOrder = (node: OfxAggregate | undefined): OfxAggregate[] => {
  if (!node) return [];
  const out: OfxAggregate[] = [];
  for (const list of node.children.values()) for (const n of list) if (typeof n !== "string") out.push(n);
  return out.sort((a, b) => a.seq - b.seq);
};
const text = (node: OfxAggregate | undefined, name: string, max: number): string => sanitizeText(leaf(node, name) ?? "", max);

/** Every element called one of `names`, in file order, without looking inside one that was found. */
function findAll(root: OfxAggregate, names: ReadonlySet<string>): OfxAggregate[] {
  const out: OfxAggregate[] = [];
  const visit = (node: OfxAggregate) => {
    for (const child of childrenInOrder(node)) {
      if (names.has(child.name)) out.push(child);
      else visit(child);
    }
  };
  visit(root);
  return out;
}

// ---- Values (§2.4) ----

/**
 * `YYYYMMDD[HHMMSS[.XXX]][[offset:TZ]]`: the first eight digits as written. The bank's own
 * calendar date is the date; converting to UTC would move `20261001230000[-7:MST]` to October 2.
 */
export function parseOfxDate(raw: string | undefined): IsoDate | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:[\d.]*)\s*(?:\[[^\]]*\]?)?$/.exec((raw ?? "").trim());
  if (!m) return undefined;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return isInputDate(date) ? date : undefined;
}

const AMOUNT_RE = /^([+-]?)(\d{1,15})?(?:[.,](\d{1,8}))?$/;
/** A comma before exactly three digits separates thousands as often as decimals ("1,000"): refused, not guessed. */
const AMBIGUOUS_COMMA = /,\d{3}$/;

export type OfxAmount = { ok: true; cents: bigint } | { ok: false; code: "unreadable_amount" | "sub_cent" | "amount_too_large" };

/** An amount in cents: a comma is a decimal separator, "1,234.56" and "1,000" are refused rather than guessed, and digits past the cents must be zeros. */
export function parseOfxAmount(raw: string | undefined): OfxAmount {
  const value = (raw ?? "").trim();
  const m = AMBIGUOUS_COMMA.test(value) ? null : AMOUNT_RE.exec(value);
  if (!m || (m[2] === undefined && m[3] === undefined)) return { ok: false, code: "unreadable_amount" };
  const frac = m[3] ?? "";
  if (/[1-9]/.test(frac.slice(2))) return { ok: false, code: "sub_cent" };
  const cents = BigInt(m[2] ?? "0") * 100n + BigInt(frac.slice(0, 2).padEnd(2, "0"));
  if (cents > MAX_INPUT_CENTS) return { ok: false, code: "amount_too_large" };
  return { ok: true, cents: m[1] === "-" ? -cents : cents };
}

/** Units and unit prices: up to eight decimals, with the same refusal of "1,000". */
export function parseOfxDecimal(raw: string | undefined): Fixed8 | undefined {
  const value = (raw ?? "").trim();
  const m = AMBIGUOUS_COMMA.test(value) ? null : AMOUNT_RE.exec(value);
  if (!m || (m[2] === undefined && m[3] === undefined)) return undefined;
  const whole = (m[2] ?? "0").replace(/^0+(?=\d)/, "");
  if (whole.length > 12) return undefined;
  return parseFixed8(`${m[1] === "-" ? "-" : ""}${whole}.${m[3] ?? "0"}`);
}

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

const AMOUNT_ERRORS: Record<Exclude<OfxAmount, { ok: true }>["code"], (raw: string) => string> = {
  unreadable_amount: (raw) => (raw === "" ? "The amount is missing" : `Unreadable amount "${raw}"`),
  sub_cent: (raw) => `The amount "${raw}" has a fraction of a cent`,
  amount_too_large: (raw) => `The amount "${raw}" is too large`,
};

// ---- Statements ----

export type OfxStatementKind = "bank" | "card" | "investment";

export interface OfxStatement {
  /** Position in the file: what a commit names. */
  index: number;
  kind: OfxStatementKind;
  /** `BANKID` or `BROKERID`; empty for a card. */
  institutionId: string;
  /** The account number as the file has it. Never shown whole (`maskedOfxAccount`). */
  accountNumber: string;
  accountType: string | null;
  /** The range the statement says it covers. */
  start: IsoDate | null;
  end: IsoDate | null;
  /** `INVSTMTRS/DTASOF`, the date of the positions. */
  asOf: IsoDate | null;
  currency: string;
  /** Why the whole statement cannot be imported. */
  refusal: { code: "currency" | "cut_short"; message: string } | null;
  /** Rows in the transaction list, readable or not. */
  rowCount: number;
  positionCount: number;
  warnings: string[];
  source: OfxAggregate;
  /** Investment statements: the file's securities, by `<id type>|<id>`. */
  securities: ReadonlyMap<string, OfxSecurity>;
}

export interface OfxSecurity {
  ticker: string | null;
  name: string | null;
  cusip: string | null;
}

export interface OfxFile {
  /** 1 for SGML, 2 for XML, null for a file without a header. */
  version: 1 | 2 | null;
  encoding: OfxEncoding;
  /** The institution's name in the sign-on answer. */
  institution: string | null;
  statements: OfxStatement[];
  warnings: string[];
}

const STATEMENT_KINDS: Record<string, OfxStatementKind> = { STMTRS: "bank", CCSTMTRS: "card", INVSTMTRS: "investment" };
const RESPONSES = new Set(["STMTTRNRS", "CCSTMTTRNRS", "INVSTMTTRNRS"]);
const REQUESTS = new Set(["SIGNONMSGSRQV1", "BANKMSGSRQV1", "CREDITCARDMSGSRQV1", "INVSTMTMSGSRQV1", "SONRQ", "STMTTRNRQ", "CCSTMTTRNRQ", "INVSTMTTRNRQ"]);

/** What a `STATUS` of severity ERROR says, or null. */
function statusError(node: OfxAggregate | undefined): string | null {
  const status = aggregate(node, "STATUS");
  if ((leaf(status, "SEVERITY") ?? "").toUpperCase() !== "ERROR") return null;
  const message = text(status, "MESSAGE", 200);
  const code = text(status, "CODE", 20);
  return `The institution reported an error${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}`;
}

const securityKey = (node: OfxAggregate | undefined): string => `${(leaf(node, "UNIQUEIDTYPE") ?? "").toUpperCase()}|${(leaf(node, "UNIQUEID") ?? "").toUpperCase()}`;

function readSecurities(root: OfxAggregate): Map<string, OfxSecurity> {
  const out = new Map<string, OfxSecurity>();
  for (const list of findAll(root, new Set(["SECLIST"]))) {
    for (const entry of childrenInOrder(list)) {
      const info = aggregate(entry, "SECINFO");
      const id = aggregate(info, "SECID");
      if (!id) continue;
      const key = securityKey(id);
      if (out.has(key)) continue;
      out.set(key, {
        ticker: normalizeTicker(leaf(info, "TICKER") ?? ""),
        name: text(info, "SECNAME", 200) || null,
        cusip: (leaf(id, "UNIQUEIDTYPE") ?? "").toUpperCase() === "CUSIP" ? normalizeCusip(leaf(id, "UNIQUEID") ?? "") : null,
      });
    }
  }
  return out;
}

/**
 * A statement the file does not finish is refused whole: it claims every row of its dates and
 * lists only some, so ledger rows would look replaced by the bank; and a trade whose security is
 * named only in the part that is missing would be stored under a placeholder.
 */
const CUT_SHORT = { code: "cut_short", message: "The file ends before the statement does, so rows or securities are missing. Download it again" } as const;

function readStatement(node: OfxAggregate, index: number, cutShort: boolean, securities: ReadonlyMap<string, OfxSecurity>): OfxStatement {
  const kind = STATEMENT_KINDS[node.name]!;
  const warnings: string[] = [];
  const account = aggregate(node, kind === "bank" ? "BANKACCTFROM" : kind === "card" ? "CCACCTFROM" : "INVACCTFROM");
  const list = aggregate(node, kind === "investment" ? "INVTRANLIST" : "BANKTRANLIST");
  const rows = kind === "investment" ? childrenInOrder(list) : aggregates(list, "STMTTRN");
  const positions = childrenInOrder(aggregate(node, "INVPOSLIST"));
  if (rows.length > OFX_LIMITS.rows || positions.length > OFX_LIMITS.rows) throw new OfxError("too_large", TOO_LARGE);
  const currency = text(node, "CURDEF", 10).toUpperCase();
  if (currency === "") warnings.push("The statement names no currency; US dollars were assumed.");
  return {
    index,
    kind,
    institutionId: text(account, kind === "investment" ? "BROKERID" : "BANKID", 100),
    accountNumber: text(account, "ACCTID", 100),
    accountType: text(account, "ACCTTYPE", 40) || null,
    start: parseOfxDate(leaf(list, "DTSTART")) ?? null,
    end: parseOfxDate(leaf(list, "DTEND")) ?? null,
    asOf: kind === "investment" ? (parseOfxDate(leaf(node, "DTASOF")) ?? null) : null,
    currency: currency || "USD",
    refusal: currency !== "" && currency !== "USD" ? { code: "currency", message: `The statement is in ${currency}; only US dollars can be imported` } : cutShort ? CUT_SHORT : null,
    rowCount: rows.length,
    positionCount: positions.length,
    warnings,
    source: node,
    securities,
  };
}

/** Read a file. Throws `OfxError` for one that cannot be read at all; a row that cannot be read is reported by the mappers. */
export function parseOfx(bytes: Uint8Array): OfxFile {
  if (bytes.length > OFX_LIMITS.bytes) throw new OfxError("too_large", TOO_LARGE);
  const { text: body, encoding, version, warnings } = decodeOfx(bytes);
  const { root, cut } = readTree(body);
  // A request can hold the household's password: it is refused before anything else is said about it.
  if (findAll(root, REQUESTS).length > 0) throw new OfxError("ofx_request", "This file is a request to a bank, not a statement, and may contain a password. Delete it and download the statement instead");
  const ofx = aggregate(root, "OFX");
  if (!ofx) throw new OfxError("not_ofx", "This is not an OFX or QFX file");
  const signOn = findAll(ofx, new Set(["SONRS"]))[0];
  const problems = [statusError(signOn), ...findAll(ofx, RESPONSES).map(statusError)].filter((m): m is string => m !== null);
  const found = findAll(ofx, new Set(Object.keys(STATEMENT_KINDS)));
  if (found.length === 0) throw new OfxError("no_statement", problems.length > 0 ? `The file holds no statement. ${problems[0]}` : "The file holds no statement");
  if (found.length > OFX_LIMITS.statements) throw new OfxError("too_large", TOO_LARGE);
  const securities = readSecurities(ofx);
  // An investment statement needs the list of securities too, which stands after it.
  const lists = findAll(ofx, new Set(["SECLIST"]));
  const securitiesCut = cut.size > 0 && (lists.length === 0 || lists.some((l) => cut.has(l)));
  const statements = found.map((node, i) => readStatement(node, i, cut.has(node) || (securitiesCut && node.name === "INVSTMTRS"), securities));
  if (cut.size > 0 && statements.every((s) => s.refusal?.code !== "cut_short")) warnings.push("The file ends early, after its last statement; what it holds could be read.");
  return {
    version,
    encoding,
    institution: text(aggregate(signOn, "FI"), "ORG", 100) || null,
    statements,
    warnings: [...warnings, ...problems],
  };
}

/** The account as it may be shown: "…" and at most the last four characters. */
export function maskedOfxAccount(accountNumber: string): string {
  const id = accountNumber.replace(/\s/g, "");
  return `…${id.slice(id.length - Math.min(4, Math.floor(id.length / 2)))}`;
}

/** Names the statement's account without holding its number: the next file of the same account is recognised by it. Null without an account number. */
export async function ofxAccountKey(s: Pick<OfxStatement, "kind" | "institutionId" | "accountNumber">): Promise<string | null> {
  return s.accountNumber === "" ? null : sha256Hex(`${s.kind}|${s.institutionId}|${s.accountNumber}`);
}

// ---- Ids (§2.6) ----

interface Identified {
  /** `FITID` as the file has it; empty when missing. */
  fitId: string;
  /** What two rows with one FITID must share to be one row. */
  sameRow: string;
  /** What the content id hashes. */
  content: string;
}

/**
 * The ids of a statement's rows: `ofx:<FITID>`, or `ofx0:<sha256(content|ordinal)>` for a row
 * without a FITID and for every row of a FITID the file uses for different rows. A row repeated
 * with the same content is one row (null).
 */
async function assignIds(rows: readonly Identified[]): Promise<{ ids: Array<string | null>; repeated: number; reused: number; missing: number }> {
  const byFitId = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.fitId === "") continue;
    const set = byFitId.get(r.fitId);
    if (set) set.add(r.sameRow);
    else byFitId.set(r.fitId, new Set([r.sameRow]));
  }
  const seen = new Set<string>();
  const ordinals = new Map<string, number>();
  const ids: Array<string | null> = [];
  let repeated = 0;
  let reused = 0;
  let missing = 0;
  for (const r of rows) {
    if (r.fitId !== "") {
      const key = `${r.fitId}\n${r.sameRow}`;
      if (seen.has(key)) {
        repeated++;
        ids.push(null);
        continue;
      }
      seen.add(key);
      if (byFitId.get(r.fitId)!.size === 1) {
        ids.push(`ofx:${r.fitId}`);
        continue;
      }
      reused++;
    } else missing++;
    const ordinal = ordinals.get(r.content) ?? 0;
    ordinals.set(r.content, ordinal + 1);
    ids.push(`ofx0:${await sha256Hex(`${r.content}|${ordinal}`)}`);
  }
  return { ids, repeated, reused, missing };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function idWarnings(r: { repeated: number; reused: number; missing: number }): string[] {
  const out: string[] = [];
  if (r.repeated > 0) out.push(`${plural(r.repeated, "row is", "rows are")} in the file twice and counted once.`);
  if (r.reused > 0) out.push(`${plural(r.reused, "row shares its", "rows share their")} bank id with a different row; they are told apart by their content.`);
  if (r.missing > 0) out.push(`${plural(r.missing, "row has", "rows have")} no bank id; they are told apart by their content.`);
  return out;
}

/** A row's FITID, or the reason it cannot be used. */
function fitIdOf(node: OfxAggregate | undefined): { fitId: string } | { error: string } {
  const raw = sanitizeText(leaf(node, "FITID") ?? "", OFX_LIMITS.leafChars);
  if (raw.length > OFX_LIMITS.fitIdChars) return { error: `The bank id is longer than ${OFX_LIMITS.fitIdChars} characters` };
  return { fitId: raw };
}

/** A foreign-currency row, refused (`CURRENCY`: the amounts are in it), or the note of one converted by the bank (`ORIGCURRENCY`). */
function currencyOf(node: OfxAggregate | undefined): { refused: string | null; note: string | null } {
  const inCurrency = text(aggregate(node, "CURRENCY"), "CURSYM", 10).toUpperCase();
  const original = text(aggregate(node, "ORIGCURRENCY"), "CURSYM", 10).toUpperCase();
  return { refused: inCurrency !== "" && inCurrency !== "USD" ? inCurrency : null, note: original !== "" && original !== "USD" ? `Originally in ${original}` : null };
}

// ---- Bank and card statements (§2.5) ----

export interface OfxBankRow extends MappedRow {
  note: string | null;
}

/** A row that corrects an earlier one. It is shown, never imported: the household edits the row it names. */
export interface OfxCorrection {
  rowIndex: number;
  date: IsoDate;
  amountCents: bigint;
  description: string;
  action: "REPLACE" | "DELETE" | null;
  /** The external id the corrected row has in the ledger. */
  correctsId: string;
}

export interface OfxBankMapping {
  rows: OfxBankRow[];
  corrections: OfxCorrection[];
  errors: ImportRowError[];
  warnings: string[];
  /** Every `ofx:` id the file lists, corrections included: a ledger id that is not among them was replaced by the bank. */
  listedIds: ReadonlySet<string>;
  balance: { date: IsoDate; amountCents: bigint } | null;
}

export interface MapOfxBankOptions {
  today: IsoDate;
  /** For the bank that writes money out as positive. */
  flipSigns?: boolean;
}

export async function mapOfxBankRows(statement: OfxStatement, opts: MapOfxBankOptions): Promise<OfxBankMapping> {
  const errors: ImportRowError[] = [];
  const corrections: OfxCorrection[] = [];
  const listedIds = new Set<string>();
  const drafts: Array<{ row: Omit<OfxBankRow, "externalId">; id: Identified }> = [];
  let oddSigns = 0;
  aggregates(aggregate(statement.source, "BANKTRANLIST"), "STMTTRN").forEach((node, rowIndex) => {
    const fail = (code: string, message: string) => void errors.push({ rowIndex, code, message });
    const id = fitIdOf(node);
    if ("error" in id) return fail("fitid_too_long", id.error);
    if (id.fitId !== "") listedIds.add(`ofx:${id.fitId}`);
    const rawDate = leaf(node, "DTPOSTED");
    const date = parseOfxDate(rawDate);
    if (!date) return fail("unreadable_date", `Unreadable date "${sanitizeText(rawDate ?? "", 50)}"`);
    if (date > opts.today) return fail("future_date", `Dated ${date}, after today`);
    const amount = parseOfxAmount(leaf(node, "TRNAMT"));
    if (!amount.ok) return fail(amount.code, AMOUNT_ERRORS[amount.code](text(node, "TRNAMT", 50)));
    const currency = currencyOf(node);
    if (currency.refused) return fail("currency", `The amount is in ${currency.refused}; only US dollars can be imported`);
    const type = text(node, "TRNTYPE", 40).toUpperCase();
    if ((type === "DEBIT" && amount.cents > 0n) || (type === "CREDIT" && amount.cents < 0n)) oddSigns++;
    const memoText = text(node, "MEMO", 500);
    const name = text(node, "NAME", 500) || text(aggregate(node, "PAYEE"), "NAME", 500);
    const description = name || memoText || type || "No description";
    const check = text(node, "CHECKNUM", 40);
    const memo = [name ? memoText : "", check ? `Check ${check}` : ""].filter((s) => s !== "").join(" · ");
    const amountCents = opts.flipSigns ? -amount.cents : amount.cents;
    const corrects = sanitizeText(leaf(node, "CORRECTFITID") ?? "", OFX_LIMITS.fitIdChars);
    if (corrects !== "") {
      const action = text(node, "CORRECTACTION", 20).toUpperCase();
      corrections.push({ rowIndex, date, amountCents, description, action: action === "REPLACE" || action === "DELETE" ? action : null, correctsId: `ofx:${corrects}` });
      return;
    }
    // The ids hash the amount as the file has it, so the switch for the signs does not change them.
    const nameText = csvIdText(description);
    drafts.push({
      row: { rowIndex, date, amountCents, description, ...(memo ? { memo } : {}), note: currency.note },
      id: { fitId: id.fitId, sameRow: `${date}|${amount.cents}|${nameText}`, content: `${date}|${amount.cents}|${nameText}|${csvIdText(memo)}` },
    });
  });
  const assigned = await assignIds(drafts.map((d) => d.id));
  const rows: OfxBankRow[] = [];
  drafts.forEach((d, i) => {
    const externalId = assigned.ids[i];
    if (externalId) rows.push({ ...d.row, externalId });
  });
  const warnings = idWarnings(assigned);
  if (oddSigns > 0) warnings.push(`${plural(oddSigns, "row has", "rows have")} a sign that does not fit its type (a debit that adds money, or a credit that takes it). Check the amounts; "flip signs" turns them all.`);

  const ledger = aggregate(statement.source, "LEDGERBAL");
  const balanceDate = parseOfxDate(leaf(ledger, "DTASOF")) ?? statement.end;
  const balanceAmount = parseOfxAmount(leaf(ledger, "BALAMT"));
  const balance = ledger && balanceDate && balanceDate <= opts.today && balanceAmount.ok ? { date: balanceDate, amountCents: balanceAmount.cents } : null;
  return { rows, corrections, errors, warnings, listedIds, balance };
}

// ---- Investment statements (§2.7) ----

/** Whether the file's list has nothing on the security a row names. */
function isUnlisted(statement: OfxStatement, node: OfxAggregate | undefined): boolean {
  const id = aggregate(node, "SECID");
  if (text(id, "UNIQUEID", 100) === "") return false;
  const listed = statement.securities.get(securityKey(id));
  return !listed || (listed.ticker === null && listed.name === null);
}

function securityOf(statement: OfxStatement, node: OfxAggregate | undefined): OfxSecurity | null {
  const id = aggregate(node, "SECID");
  const unique = text(id, "UNIQUEID", 100);
  if (unique === "") return null;
  const listed = statement.securities.get(securityKey(id));
  const cusip = (leaf(id, "UNIQUEIDTYPE") ?? "").toUpperCase() === "CUSIP" ? normalizeCusip(unique) : null;
  if (listed && (listed.ticker || listed.name || listed.cusip)) return listed;
  return { ticker: null, name: cusip ? null : `Security ${unique}`, cusip };
}

const TRADE_ELEMENTS: Record<string, { kind: "buy" | "sell"; label: string; debt?: true }> = {
  BUYSTOCK: { kind: "buy", label: "Bought" },
  BUYMF: { kind: "buy", label: "Bought" },
  BUYDEBT: { kind: "buy", label: "Bought", debt: true },
  BUYOTHER: { kind: "buy", label: "Bought" },
  SELLSTOCK: { kind: "sell", label: "Sold" },
  SELLMF: { kind: "sell", label: "Sold" },
  SELLDEBT: { kind: "sell", label: "Sold", debt: true },
  SELLOTHER: { kind: "sell", label: "Sold" },
};
const INCOME_TYPES: Record<string, { kind: "dividend" | "interest"; label: string }> = {
  DIV: { kind: "dividend", label: "Dividend" },
  CGLONG: { kind: "dividend", label: "Long-term capital gain" },
  CGSHORT: { kind: "dividend", label: "Short-term capital gain" },
  INTEREST: { kind: "interest", label: "Interest" },
};

type TradeDraft = Omit<MappedTrade, "sequence" | "externalId"> & { suffix: string };

export interface OfxTradesMapping {
  /** By date; within a day splits first, then file order. */
  trades: MappedTrade[];
  errors: ImportRowError[];
  skipped: Array<{ rowIndex: number; text: string }>;
  warnings: string[];
}

export interface MapOfxTradesOptions {
  today: IsoDate;
  /** Split ratios the file does not state. */
  choices?: readonly RowChoice[];
}

/** A whole positive number of a split ratio. */
function splitTerm(raw: string | undefined): number | undefined {
  const v = parseOfxDecimal(raw);
  if (v === undefined || v <= 0n || v % FIXED8_SCALE !== 0n || v / FIXED8_SCALE > BigInt(MAX_SPLIT_TERM)) return undefined;
  return Number(v / FIXED8_SCALE);
}

export async function mapOfxTrades(statement: OfxStatement, opts: MapOfxTradesOptions): Promise<OfxTradesMapping> {
  const errors: ImportRowError[] = [];
  const skipped: OfxTradesMapping["skipped"] = [];
  const ratios = new Map((opts.choices ?? []).flatMap((c) => (c.split ? [[c.rowIndex, c.split] as const] : [])));
  const groups: Array<{ drafts: TradeDraft[]; id: Identified }> = [];

  childrenInOrder(aggregate(statement.source, "INVTRANLIST")).forEach((node, rowIndex) => {
    const fail = (code: string, message: string) => void errors.push({ rowIndex, code, message });
    const trade = TRADE_ELEMENTS[node.name];
    const bank = node.name === "INVBANKTRAN" ? aggregate(node, "STMTTRN") : undefined;
    // The fields stand in the element itself (INCOME) or in its INVBUY or INVSELL.
    const inner = aggregate(node, "INVTRAN") ? node : (childrenInOrder(node).find((c) => aggregate(c, "INVTRAN")) ?? node);
    const tran = bank ?? aggregate(inner, "INVTRAN");
    if (node.name === "JRNLFUND" || node.name === "JRNLSEC") {
      skipped.push({ rowIndex, text: "A move between sub-accounts" });
      return;
    }
    const id = fitIdOf(tran);
    if ("error" in id) return fail("fitid_too_long", id.error);
    const rawTotal = leaf(bank ?? inner, bank ? "TRNAMT" : "TOTAL");
    const amount = rawTotal === undefined ? undefined : parseOfxAmount(rawTotal);
    const memo = text(tran, "MEMO", 400);
    const unsupported = (what: string) =>
      fail("unsupported", `${what} ${amount?.ok ? `of ${formatDollars(amount.cents)} ` : ""}cannot be imported${memo ? ` (${sanitizeText(memo, 100)})` : ""}; enter it by hand`);

    const rawDate = leaf(tran, bank ? "DTPOSTED" : "DTTRADE");
    const date = parseOfxDate(rawDate);
    if (!date) return fail("unreadable_date", `Unreadable date "${sanitizeText(rawDate ?? "", 50)}"`);
    if (date > opts.today) return fail("future_date", `Dated ${date}, after today`);
    if (amount && !amount.ok) return fail(amount.code, AMOUNT_ERRORS[amount.code](sanitizeText(rawTotal, 50)));
    const currency = currencyOf(bank ?? inner);
    if (currency.refused) return fail("currency", `The amount is in ${currency.refused}; only US dollars can be imported`);
    const total = amount?.cents;

    const sec = securityOf(statement, inner);
    const units = parseOfxDecimal(leaf(inner, "UNITS"));
    if (leaf(inner, "UNITS") !== undefined && units === undefined) return fail("unreadable_quantity", `Unreadable quantity "${text(inner, "UNITS", 50)}"`);
    const unitPrice = parseOfxDecimal(leaf(inner, "UNITPRICE"));
    if (leaf(inner, "UNITPRICE") !== undefined && unitPrice === undefined) return fail("unreadable_price", `Unreadable price "${text(inner, "UNITPRICE", 50)}"`);
    let feeCents = 0n;
    for (const name of ["COMMISSION", "FEES", "TAXES", "LOAD"]) {
      const raw = leaf(inner, name);
      if (raw === undefined || bank) continue;
      const fee = parseOfxAmount(raw);
      if (!fee.ok) return fail("unreadable_fee", `Unreadable fee "${sanitizeText(raw, 50)}"`);
      feeCents += abs(fee.cents);
    }

    const base = (kind: TradeKind, type: InvestmentTxnType, label: string): TradeDraft => ({
      rowIndex,
      date,
      type,
      kind,
      ticker: sec?.ticker ?? null,
      name: sec?.name ?? null,
      cusip: sec?.cusip ?? null,
      quantity: null,
      price: null,
      amountCents: 0n,
      feeCents,
      splitNum: null,
      splitDen: null,
      transferDirection: null,
      rawDescription: sanitizeText(`${label} ${memo || (sec?.name ?? sec?.ticker ?? "")}`, 500),
      derived: [],
      warnings: currency.note ? ["original_currency"] : [],
      ...(sec && isUnlisted(statement, inner) ? { securityUnlisted: true as const } : {}),
      suffix: "",
    });
    const push = (...drafts: TradeDraft[]) => {
      const content = `${node.name}|${date}|${sec ? tradeSecurityKey(sec) : "cash"}|${units === undefined ? "" : formatFixed8(units)}|${total ?? ""}`;
      groups.push({ drafts, id: { fitId: id.fitId, sameRow: content, content: `${content}|${csvIdText(memo)}` } });
    };

    if (trade || node.name === "REINVEST") {
      if ((leaf(node, "BUYTYPE") ?? "").toUpperCase() === "BUYTOCOVER") return unsupported("A purchase that covers a short sale");
      if ((leaf(node, "SELLTYPE") ?? "").toUpperCase() === "SELLSHORT") return unsupported("A short sale");
      if (!sec) return fail("security_required", "A trade needs a security");
      if (units === undefined || units === 0n) return fail("quantity_required", "A trade needs a quantity");
      const quantity = abs(units);
      let price = unitPrice === undefined ? null : abs(unitPrice);
      const sells = trade?.kind === "sell";
      const draft = trade ? base(trade.kind, trade.kind, trade.label) : base("reinvest_combined", "reinvest", "Reinvested");
      if (total === undefined) {
        if (price === null) return fail("amount_or_price_required", "An amount or a price is required with a quantity");
        const gross = mulToCents(quantity, price);
        draft.amountCents = sells ? gross - feeCents : -(gross + feeCents);
        draft.derived.push("amount");
        if (sells && draft.amountCents < 0n) return fail("amount_required", "The fees are larger than the sale");
      } else {
        // The element says which way the money went; a file with the other sign is corrected, and says so.
        if (sells ? total < 0n : total > 0n) draft.warnings.push("sign_forced");
        draft.amountCents = sells ? abs(total) : -abs(total);
        const gross = sells ? draft.amountCents + feeCents : abs(draft.amountCents) - feeCents;
        if (price === null) {
          price = gross > 0n ? impliedPrice(gross, quantity) : null;
          draft.derived.push("price");
        } else if (amountMismatch(quantity, price, feeCents, draft.amountCents).mismatch) {
          draft.warnings.push("amount_mismatch");
          // A bond's price is often per 100 of face value: the price its amount implies is kept.
          if (trade?.debt && gross > 0n) {
            price = impliedPrice(gross, quantity);
            draft.derived.push("price");
          }
        }
      }
      draft.quantity = quantity;
      draft.price = price;
      if (trade) return push(draft);
      const income = INCOME_TYPES[(leaf(node, "INCOMETYPE") ?? "DIV").toUpperCase()] ?? INCOME_TYPES["DIV"]!;
      const paid: TradeDraft = { ...base("reinvest_combined", "dividend", income.label), feeCents: 0n, amountCents: -draft.amountCents, suffix: ":div" };
      return push(paid, { ...draft, suffix: ":buy" });
    }

    switch (node.name) {
      case "INCOME": {
        const type = (leaf(node, "INCOMETYPE") ?? "").toUpperCase();
        const income = INCOME_TYPES[type];
        if (!income) return unsupported(type === "MISC" ? "Miscellaneous income" : `Income of the type "${text(node, "INCOMETYPE", 20)}"`);
        if (total === undefined) return fail("amount_required", "The amount is missing");
        if (income.kind === "dividend" && !sec) return fail("security_required", "A dividend needs a security");
        const draft = base(income.kind, income.kind, income.label);
        draft.amountCents = total;
        // OFX states a sign for every total, so a negative one is a reversal.
        if (total < 0n) draft.warnings.push("reversal");
        return push(draft);
      }
      case "INVEXPENSE":
      case "MARGININTEREST": {
        if (total === undefined) return fail("amount_required", "The amount is missing");
        const draft = base("fee", "fee", node.name === "INVEXPENSE" ? "Expense" : "Margin interest");
        if (total > 0n) draft.warnings.push("sign_forced");
        draft.amountCents = -abs(total);
        return push(draft);
      }
      case "SPLIT": {
        if (!sec) return fail("security_required", "A split needs a security");
        const num = splitTerm(leaf(node, "NUMERATOR")) ?? ratios.get(rowIndex)?.num;
        const den = splitTerm(leaf(node, "DENOMINATOR")) ?? ratios.get(rowIndex)?.den;
        if (num === undefined || den === undefined) return fail("split_ratio_required", "The file does not state the split's ratio");
        return push({ ...base("split", "split", "Split"), feeCents: 0n, splitNum: num, splitDen: den });
      }
      case "TRANSFER": {
        if ((leaf(node, "POSTYPE") ?? "").toUpperCase() === "SHORT") return unsupported("A transfer of a short position");
        if (!sec) return fail("security_required", "A securities transfer needs a security");
        if (units === undefined || units === 0n) return fail("quantity_required", "A securities transfer needs a quantity");
        const action = (leaf(node, "TFERACTION") ?? "").toUpperCase();
        if (action !== "IN" && action !== "OUT") return fail("direction_required", "The transfer does not say whether it came in or went out");
        const direction: TransferDirection = action === "IN" ? "in" : "out";
        const kind = action === "IN" ? "transfer_in" : "transfer_out";
        return push({ ...base(kind, "transfer", action === "IN" ? "Transferred in" : "Transferred out"), feeCents: 0n, quantity: abs(units), price: unitPrice === undefined ? null : abs(unitPrice), transferDirection: direction });
      }
      case "INVBANKTRAN": {
        if (total === undefined) return fail("amount_required", "The amount is missing");
        if (total === 0n) return fail("zero_amount", "The amount is zero");
        const type = text(bank, "TRNTYPE", 40).toUpperCase();
        const name = text(bank, "NAME", 400) || text(aggregate(bank, "PAYEE"), "NAME", 400);
        const cash = (kind: TradeKind, itx: InvestmentTxnType): TradeDraft => ({
          ...base(kind, itx, ""),
          rawDescription: sanitizeText([name, memo].filter((s, i, all) => s !== "" && all.indexOf(s) === i).join(" ") || type || "Cash", 500),
          amountCents: total,
        });
        if (type === "INT") return push(cash("interest", "interest"));
        if (type === "FEE" || type === "SRVCHG") return total > 0n ? unsupported("A refund of a fee") : push(cash("fee", "fee"));
        return push({ ...cash(total > 0n ? "cash_in" : "cash_out", "transfer"), transferDirection: total > 0n ? "in" : "out" });
      }
      case "RETOFCAP":
        return unsupported("A return of capital");
      case "BUYOPT":
      case "SELLOPT":
      case "CLOSUREOPT":
        return unsupported("An option trade");
      default:
        return unsupported(`An entry of the kind "${sanitizeText(node.name, 40)}"`);
    }
  });

  const assigned = await assignIds(groups.map((g) => g.id));
  const kept: MappedTrade[] = [];
  groups.forEach((g, i) => {
    const externalId = assigned.ids[i];
    if (!externalId) return;
    for (const { suffix, ...draft } of g.drafts) kept.push({ ...draft, sequence: 0, externalId: `${externalId}${suffix}` });
  });
  const trades = kept
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (a.t.date !== b.t.date ? (a.t.date < b.t.date ? -1 : 1) : Number(b.t.type === "split") - Number(a.t.type === "split") || a.i - b.i))
    .map(({ t }) => t);
  let sequence = 0;
  trades.forEach((t, i) => {
    sequence = i > 0 && trades[i - 1]!.date === t.date ? sequence + 1 : 0;
    t.sequence = sequence;
  });
  return { trades, errors, skipped, warnings: idWarnings(assigned) };
}

export type OfxCashChoice = "positions" | "available";

export interface OfxPositionsMapping {
  /** Null when the statement lists no positions: nothing is known about them. */
  asOf: IsoDate | null;
  positions: MappedPosition[];
  errors: ImportRowError[];
  warnings: string[];
  totalValueCents: bigint;
  /**
   * The cash the statement names twice: as a balance (`AVAILCASH`) and as a cash or money-market
   * position. Only one of them is counted; when they differ the household says which.
   */
  cash: { availableCents: bigint | null; positionsCents: bigint; choiceNeeded: boolean; used: OfxCashChoice | null };
}

export interface MapOfxPositionsOptions {
  today: IsoDate;
  cashChoice?: OfxCashChoice;
}

/** The positions of an investment statement. Their row numbers go on after the transactions', so one list of choices covers both. */
export function mapOfxPositions(statement: OfxStatement, opts: MapOfxPositionsOptions): OfxPositionsMapping {
  const list = aggregate(statement.source, "INVPOSLIST");
  const none: OfxPositionsMapping = { asOf: null, positions: [], errors: [], warnings: [], totalValueCents: 0n, cash: { availableCents: null, positionsCents: 0n, choiceNeeded: false, used: null } };
  if (!list) return none;
  if (statement.asOf === null || statement.asOf > opts.today) {
    return { ...none, warnings: [statement.asOf === null ? "The positions have no date and cannot be imported." : `The positions are dated ${statement.asOf}, after today, and cannot be imported.`] };
  }
  const errors: ImportRowError[] = [];
  const warnings: string[] = [];
  const read: Array<MappedPosition & { cashLike: boolean }> = [];
  childrenInOrder(list).forEach((node, i) => {
    const rowIndex = statement.rowCount + i;
    const fail = (code: string, message: string) => void errors.push({ rowIndex, code, message });
    const pos = aggregate(node, "INVPOS") ?? node;
    const sec = securityOf(statement, pos);
    const label = sec?.ticker ?? sec?.name ?? sec?.cusip ?? "a position";
    if (node.name === "POSOPT") return fail("unsupported", `Options cannot be imported (${label})`);
    if ((leaf(pos, "POSTYPE") ?? "").toUpperCase() === "SHORT") return fail("unsupported", `Short positions cannot be imported (${label})`);
    if (!sec) return fail("security_required", "The position names no security");
    const currency = currencyOf(pos);
    if (currency.refused) return fail("currency", `${label} is valued in ${currency.refused}; only US dollars can be imported`);
    const quantity = parseOfxDecimal(leaf(pos, "UNITS"));
    if (quantity === undefined) return fail("unreadable_quantity", `Unreadable quantity "${text(pos, "UNITS", 50)}"`);
    if (quantity < 0n) return fail("unsupported", `Short positions cannot be imported (${label})`);
    const value = parseOfxAmount(leaf(pos, "MKTVAL"));
    // The value is never worked out from the price: a bond's price is often per 100 of face value.
    if (!value.ok) return fail(value.code, AMOUNT_ERRORS[value.code](text(pos, "MKTVAL", 50)));
    let price = parseOfxDecimal(leaf(pos, "UNITPRICE")) ?? null;
    if (price !== null && price < 0n) price = null;
    const rowWarnings: string[] = [];
    if (price !== null && valueMismatch(quantity, price, value.cents)) {
      rowWarnings.push("value_mismatch");
      price = null;
    }
    if (price === null && quantity !== 0n) price = impliedPrice(value.cents, quantity);
    if (quantity === 0n && value.cents === 0n) return;
    const isCash = isCashKey(sec);
    read.push({
      rowIndex,
      ...sec,
      quantity,
      price,
      valueCents: value.cents,
      costBasisCents: null,
      isCash,
      warnings: rowWarnings,
      cashLike: isCash || guessSecurityHints(sec).assetClass === "cash",
    });
  });

  const balances = aggregate(statement.source, "INVBAL");
  const available = parseOfxAmount(leaf(balances, "AVAILCASH"));
  const availableCents = available.ok && available.cents !== 0n ? available.cents : null;
  for (const [name, what] of [["MARGINBALANCE", "margin balance"], ["SHORTBALANCE", "short balance"]] as const) {
    const v = parseOfxAmount(leaf(balances, name));
    if (v.ok && v.cents !== 0n) warnings.push(`The statement shows a ${what} of ${formatDollars(v.cents)}, which is not added to the positions.`);
  }
  const cashPositions = read.filter((p) => p.cashLike);
  const positionsCents = cashPositions.reduce((sum, p) => sum + p.valueCents, 0n);
  const twice = availableCents !== null && cashPositions.length > 0;
  const choiceNeeded = twice && availableCents !== positionsCents;
  const used: OfxCashChoice | null = twice ? (choiceNeeded ? (opts.cashChoice ?? null) : "positions") : availableCents !== null ? "available" : cashPositions.length > 0 ? "positions" : null;
  const kept = used === "available" ? read.filter((p) => !p.cashLike) : read;
  const positions: MappedPosition[] = kept.map(({ cashLike: _cashLike, ...p }) => p);
  if (used === "available") {
    positions.push({
      rowIndex: statement.rowCount + statement.positionCount,
      ticker: "CASH",
      name: "Cash",
      cusip: null,
      quantity: centsToFixed8(availableCents!),
      price: FIXED8_SCALE,
      valueCents: availableCents!,
      costBasisCents: null,
      isCash: true,
      warnings: [],
    });
  }
  return { asOf: statement.asOf, positions, errors, warnings, totalValueCents: positions.reduce((sum, p) => sum + p.valueCents, 0n), cash: { availableCents, positionsCents, choiceNeeded, used } };
}
