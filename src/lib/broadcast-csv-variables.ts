// ============================================================
// Broadcast CSV staging, header disambiguation, variable scopes,
// Meta parameter cleaning, and per-row resolution.
//
// Pure & unit-tested (zero Node/DOM deps) so the exact same code
// runs in server API routes, client preview components, and Vitest.
//
// Hard boundary: `src/lib/contacts/parse-contact-csv.ts` (Contacts
// import) is NOT modified. Only `composeInternationalPhone` and
// `parseInternationalPhone` are reused.
// ============================================================

import { composeInternationalPhone } from '@/lib/contacts/parse-contact-csv';
import { carouselScopes, parseCarousel, type CarouselSendValues } from '@/lib/whatsapp/carousel';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import type { Contact, MessageTemplate } from '@/types';

/** Existing practical broadcast CSV upload limits (shared client + server). */
export const BROADCAST_CSV_MAX_BYTES = 15 * 1024 * 1024; // 15 MB
export const BROADCAST_CSV_MAX_ROWS = 50_000;

/** Meta template parameter character ceilings by scope. */
export const META_PARAM_MAX_LENGTH = {
  header: 60,
  body: 1024,
  buttonUrl: 2000,
  carouselText: 160,
  carouselUrl: 2000,
} as const;

export type BroadcastVariableSourceType =
  | 'static'
  | 'field'
  | 'custom_field'
  | 'csv_column';

/**
 * Unified variable mapping stored on `broadcasts.template_variables`.
 * Backwards-compatible with older records (`fallback` is optional and
 * `csv_column` is purely additive).
 */
export interface VariableMapping {
  type: BroadcastVariableSourceType;
  value: string;
  /** Used when the primary source resolves to blank/missing (or non-CSV row). */
  fallback?: string;
}

export interface BroadcastCsvHeader {
  /** 0-based column position in the CSV. */
  index: number;
  /** Stable case-insensitive key stored in mappings & cell JSON objects. */
  key: string;
  /** Plain-text disambiguated label shown to users (e.g. "Name (2)", "Column 3"). */
  label: string;
  /** Original trimmed header text from the CSV ("" for blank headers). */
  raw: string;
  /** Example cell value from the first data row that has a value (or ""). */
  sample: string;
  isDuplicate: boolean;
  isBlank: boolean;
}

export interface BroadcastCsvParsedRow {
  /** 1-based physical CSV line number where this record begins. */
  rowNumber: number;
  phoneRaw: string;
  /** Digits-only E.164 key matching `contacts.phone_normalized`; null if invalid. */
  phoneNormalized: string | null;
  isValid: boolean;
  invalidReason: string | null;
  /** Every cell stored verbatim as text, keyed by `header.key`. */
  cells: Record<string, string>;
}

export type ParseBroadcastCsvFullError =
  | 'empty_file'
  | 'missing_phone_column'
  | 'too_many_rows';

export type ParseBroadcastCsvFullResult =
  | {
      ok: true;
      headers: BroadcastCsvHeader[];
      headerWarnings: string[];
      rows: BroadcastCsvParsedRow[];
      totalRows: number;
      validRows: number;
      uniqueNumbers: number;
      repeatedRows: number;
      invalidRows: number;
    }
  | { ok: false; error: ParseBroadcastCsvFullError; message: string };

/**
 * Strip UTF-8 BOM (0xFEFF) written by Excel's "CSV UTF-8" export.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * RFC 4180 compliant character-by-character CSV parser.
 *
 * - Keeps EVERY cell verbatim as text (no numeric/date/boolean coercion,
 *   leading zeros like "007", currency "5,000", apostrophes, quotes,
 *   Unicode characters all survive intact).
 * - Handles quoted fields with embedded commas, newlines (CRLF/LF/CR),
 *   and escaped double-quotes (`""` -> `"`).
 * - Tracks the 1-based physical starting line of each record.
 * - Drops completely blank records (all cells empty/whitespace).
 */
export function parseCsvRecordsVerbatim(
  rawText: string,
): Array<{ line: number; cells: string[] }> {
  const text = stripBom(rawText);
  const records: Array<{ line: number; cells: string[] }> = [];

  let i = 0;
  const len = text.length;
  let currentLine = 1;
  let recordStartLine = 1;
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let fieldStarted = false;

  const pushRecordIfNotBlank = () => {
    row.push(cell);
    const hasAnyContent = row.some((c) => c.trim().length > 0);
    if (hasAnyContent) {
      records.push({ line: recordStartLine, cells: row });
    }
    row = [];
    cell = '';
    fieldStarted = false;
  };

  while (i < len) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      if (ch === '\r') {
        if (i + 1 < len && text[i + 1] === '\n') {
          cell += '\n';
          i += 2;
        } else {
          cell += '\n';
          i += 1;
        }
        currentLine += 1;
        continue;
      }
      if (ch === '\n') {
        cell += '\n';
        currentLine += 1;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }

    // Outside quotes
    if (!fieldStarted && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      if (row.length === 0 && cell.length === 0) {
        recordStartLine = currentLine;
      }
      i += 1;
      continue;
    }

    if (ch === ',') {
      if (row.length === 0 && !fieldStarted) {
        recordStartLine = currentLine;
      }
      row.push(cell);
      cell = '';
      fieldStarted = false;
      i += 1;
      continue;
    }

    if (ch === '\r') {
      pushRecordIfNotBlank();
      if (i + 1 < len && text[i + 1] === '\n') i += 2;
      else i += 1;
      currentLine += 1;
      recordStartLine = currentLine;
      continue;
    }

    if (ch === '\n') {
      pushRecordIfNotBlank();
      i += 1;
      currentLine += 1;
      recordStartLine = currentLine;
      continue;
    }

    if (row.length === 0 && cell.length === 0) {
      recordStartLine = currentLine;
    }
    cell += ch;
    fieldStarted = true;
    i += 1;
  }

  // Flush final record if file doesn't end with a newline
  if (row.length > 0 || cell.length > 0) {
    pushRecordIfNotBlank();
  }

  return records;
}

/**
 * Normalize raw header cells:
 *   - Trim whitespace
 *   - Blank header -> "Column N" (1-based) + warning
 *   - Duplicate header (case-insensitive) -> "Name", "Name (2)", "Name (3)" + warning
 */
export function normalizeCsvHeaders(rawCells: string[]): {
  headers: BroadcastCsvHeader[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const usedKeys = new Set<string>();
  const baseCounts = new Map<string, number>();
  const baseCanonicalLabel = new Map<string, string>();
  const headers: BroadcastCsvHeader[] = [];

  for (let idx = 0; idx < rawCells.length; idx++) {
    const raw = (rawCells[idx] ?? '').trim();
    const isBlank = raw.length === 0;
    const baseLabel = isBlank ? `Column ${idx + 1}` : raw;
    const baseKey = baseLabel.toLowerCase();

    if (isBlank) {
      warnings.push(
        `Blank header in column ${idx + 1} was named "${baseLabel}".`,
      );
    }

    const prevCount = baseCounts.get(baseKey) ?? 0;
    let label = baseLabel;
    let key = baseKey;
    let isDuplicate = false;

    if (prevCount > 0 || usedKeys.has(key)) {
      isDuplicate = true;
      const canonical = baseCanonicalLabel.get(baseKey) ?? baseLabel;
      let suffix = Math.max(prevCount + 1, 2);
      while (usedKeys.has(`${canonical} (${suffix})`.toLowerCase())) {
        suffix += 1;
      }
      label = `${canonical} (${suffix})`;
      key = label.toLowerCase();
      baseCounts.set(baseKey, suffix);
      warnings.push(
        `Duplicate header "${canonical}" in column ${idx + 1} was renamed to "${label}".`,
      );
    } else {
      baseCounts.set(baseKey, 1);
      baseCanonicalLabel.set(baseKey, baseLabel);
    }

    usedKeys.add(key);
    headers.push({
      index: idx,
      key,
      label,
      raw,
      sample: '',
      isDuplicate,
      isBlank,
    });
  }

  return { headers, warnings };
}

/**
 * Full verbatim CSV parse for broadcast staging.
 * Keeps every column and every cell as exact text. Never deduplicates rows.
 */
export function parseBroadcastCsvFull(
  text: string,
  options?: { maxRows?: number },
): ParseBroadcastCsvFullResult {
  const maxRows = options?.maxRows ?? BROADCAST_CSV_MAX_ROWS;
  const records = parseCsvRecordsVerbatim(text);

  if (records.length === 0) {
    return {
      ok: false,
      error: 'empty_file',
      message: 'The CSV file is empty.',
    };
  }

  const headerRecord = records[0];
  const dataRecords = records.slice(1);

  if (dataRecords.length > maxRows) {
    return {
      ok: false,
      error: 'too_many_rows',
      message: `CSV has ${dataRecords.length.toLocaleString()} rows, which exceeds the limit of ${maxRows.toLocaleString()} rows.`,
    };
  }

  // Expand headers if any data row is wider than the header row
  const maxWidth = dataRecords.reduce(
    (max, r) => Math.max(max, r.cells.length),
    headerRecord.cells.length,
  );
  const paddedHeaderCells = [...headerRecord.cells];
  while (paddedHeaderCells.length < maxWidth) {
    paddedHeaderCells.push('');
  }

  const { headers, warnings } = normalizeCsvHeaders(paddedHeaderCells);

  // Locate phone / whatsapp / countrycode columns by trimmed lowercase raw header
  // (first occurrence wins when duplicated).
  const phoneIdx = headers.findIndex((h) => h.raw.toLowerCase() === 'phone');
  const whatsappIdx = headers.findIndex((h) => h.raw.toLowerCase() === 'whatsapp');
  const countryCodeIdx = headers.findIndex(
    (h) => h.raw.toLowerCase() === 'countrycode',
  );
  const numberIdx = phoneIdx !== -1 ? phoneIdx : whatsappIdx;

  if (numberIdx === -1) {
    return {
      ok: false,
      error: 'missing_phone_column',
      message:
        "CSV header must include a 'Whatsapp' (or 'phone') column (and 'CountryCode' if numbers lack a leading '+').",
    };
  }

  const seenValidPhones = new Set<string>();
  let validCount = 0;
  let repeatedCount = 0;
  let invalidCount = 0;
  const rows: BroadcastCsvParsedRow[] = [];

  for (const rec of dataRecords) {
    const cells: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      // Exact text value — preserve leading zeros, commas, quotes, Unicode.
      // Trim only nothing inside cells? Keep exact text verbatim!
      const rawVal = rec.cells[c] ?? '';
      const h = headers[c];
      cells[h.key] = rawVal;
      if (!h.sample && rawVal.trim().length > 0) {
        h.sample = rawVal;
      }
    }

    const numberRaw = (rec.cells[numberIdx] ?? '').trim();
    const ccRaw = countryCodeIdx >= 0 ? (rec.cells[countryCodeIdx] ?? '').trim() : '';
    const composed = composeInternationalPhone(numberRaw, ccRaw);
    const normalized = composed ? parseInternationalPhone(composed) : null;

    let isValid = false;
    let invalidReason: string | null = null;

    if (!numberRaw) {
      invalidReason = 'Empty phone number';
      invalidCount += 1;
    } else if (!normalized) {
      invalidReason =
        'Invalid international phone number (include country code or CountryCode column)';
      invalidCount += 1;
    } else {
      isValid = true;
      validCount += 1;
      if (seenValidPhones.has(normalized)) {
        repeatedCount += 1;
      } else {
        seenValidPhones.add(normalized);
      }
    }

    rows.push({
      rowNumber: rec.line,
      phoneRaw: composed || numberRaw,
      phoneNormalized: normalized,
      isValid,
      invalidReason,
      cells,
    });
  }

  return {
    ok: true,
    headers,
    headerWarnings: warnings,
    rows,
    totalRows: rows.length,
    validRows: validCount,
    uniqueNumbers: seenValidPhones.size,
    repeatedRows: repeatedCount,
    invalidRows: invalidCount,
  };
}

// ------------------------------------------------------------
// Meta value cleaning
// ------------------------------------------------------------

/**
 * Clean a template parameter value per Meta's broadcast rules:
 *   - newlines (`\r\n`, `\n`, `\r`) and tabs (`\t`) become a single space
 *   - runs of more than 4 consecutive spaces collapse to 4 spaces
 *   - leading/trailing whitespace trimmed
 *   - truncated to `maxLength` Unicode code points if supplied
 */
export function cleanMetaTemplateParam(
  value: string | null | undefined,
  maxLength?: number,
): string {
  if (value == null) return '';
  let cleaned = String(value)
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(/ {5,}/g, '    ')
    .trim();

  if (maxLength && maxLength > 0 && cleaned.length > maxLength) {
    cleaned = Array.from(cleaned).slice(0, maxLength).join('').trim();
  }
  return cleaned;
}

// ------------------------------------------------------------
// Template variable scopes (header, body, dynamic URL button, carousel)
// ------------------------------------------------------------

export type TemplateScopeKind =
  | 'header'
  | 'body'
  | 'button'
  | 'carousel_text'
  | 'carousel_url';

export interface TemplateVariableScope {
  /** Key in `broadcasts.template_variables`. */
  key: string;
  kind: TemplateScopeKind;
  /** Short badge shown on the mapping row (e.g. "{{1}}", "Header {{1}}"). */
  badge: string;
  /** Descriptive label used in skip reasons & validation messages. */
  label: string;
  /** Template's Meta example value, when present. */
  sample?: string;
  /** Max allowed Meta length for this scope. */
  maxLength: number;
  /** 1-based position inside body or card text. */
  varIndex?: number;
  /** 0-based button index for URL buttons. */
  buttonIndex?: number;
  /** 0-based card index for carousel scopes. */
  cardIndex?: number;
}

export function extractTemplateVariableScopes(
  template: Pick<
    MessageTemplate,
    'header_type' | 'header_content' | 'body_text' | 'buttons' | 'sample_values' | 'carousel'
  >,
): TemplateVariableScope[] {
  const scopes: TemplateVariableScope[] = [];

  // 1. Dynamic TEXT header ({{1}})
  if (template.header_type === 'text' && template.header_content) {
    const headerVars = extractVariableIndices(template.header_content);
    if (headerVars.length > 0) {
      const sampleHeader = Array.isArray(template.sample_values?.header)
        ? template.sample_values?.header[0]
        : typeof template.sample_values?.header === 'string'
          ? template.sample_values.header
          : undefined;
      scopes.push({
        key: 'header',
        kind: 'header',
        badge: 'Header {{1}}',
        label: 'Header {{1}}',
        sample: sampleHeader || undefined,
        maxLength: META_PARAM_MAX_LENGTH.header,
        varIndex: 1,
      });
    }
  }

  // 2. Body variables ({{1}}, {{2}}, ...)
  const bodyVars = extractVariableIndices(template.body_text ?? '');
  for (const n of bodyVars) {
    const sample = template.sample_values?.body?.[n - 1];
    scopes.push({
      key: String(n),
      kind: 'body',
      badge: `{{${n}}}`,
      label: `{{${n}}}`,
      sample: sample || undefined,
      maxLength: META_PARAM_MAX_LENGTH.body,
      varIndex: n,
    });
  }

  // 3. Dynamic URL buttons containing {{1}}
  if (Array.isArray(template.buttons)) {
    template.buttons.forEach((btn, idx) => {
      if (btn.type === 'URL' && extractVariableIndices(btn.url ?? '').length > 0) {
        const example = Array.isArray(btn.example)
          ? btn.example[0]
          : typeof btn.example === 'string'
            ? btn.example
            : undefined;
        scopes.push({
          key: `button.${idx}`,
          kind: 'button',
          badge: `Button ${idx + 1} URL {{1}}`,
          label: `Button ${idx + 1} URL {{1}}`,
          sample: example || undefined,
          maxLength: META_PARAM_MAX_LENGTH.buttonUrl,
          varIndex: 1,
          buttonIndex: idx,
        });
      }
    });
  }

  // 4. Carousel card scopes
  if (template.header_type === 'carousel') {
    const data = parseCarousel(template.carousel);
    if (data) {
      for (const cs of carouselScopes(data)) {
        const buttonMatch = /^card\.(\d+)\.button\.(\d+)\.url$/.exec(cs.key);
        scopes.push({
          key: cs.key,
          kind: cs.kind === 'cardText' ? 'carousel_text' : 'carousel_url',
          badge: cs.label,
          label: cs.label,
          sample: cs.sample || undefined,
          maxLength:
            cs.kind === 'cardText'
              ? META_PARAM_MAX_LENGTH.carouselText
              : META_PARAM_MAX_LENGTH.carouselUrl,
          varIndex: cs.varIndex,
          cardIndex: cs.cardIndex,
          buttonIndex: buttonMatch ? Number(buttonMatch[2]) : undefined,
        });
      }
    }
  }

  return scopes;
}

// ------------------------------------------------------------
// Header key validation
// ------------------------------------------------------------

export interface MissingCsvColumn {
  scopeKey: string;
  columnKey: string;
}

/**
 * Find any variable mapping referencing a `csv_column` that does not
 * exist in the current uploaded CSV's headers (matched case-insensitively).
 * Returns empty when no CSV column is missing.
 */
export function findMissingCsvColumns(
  variables: Record<string, VariableMapping | undefined>,
  headers: BroadcastCsvHeader[] | null | undefined,
  activeScopeKeys?: string[],
): MissingCsvColumn[] {
  const validKeys = new Set(
    (headers ?? []).map((h) => h.key.toLowerCase().trim()),
  );
  const missing: MissingCsvColumn[] = [];
  const keys = activeScopeKeys ?? Object.keys(variables);

  for (const scopeKey of keys) {
    const mapping = variables[scopeKey];
    if (!mapping || mapping.type !== 'csv_column') continue;
    const colKey = (mapping.value ?? '').toLowerCase().trim();
    if (!colKey || !validKeys.has(colKey)) {
      missing.push({ scopeKey, columnKey: mapping.value ?? '' });
    }
  }

  return missing;
}

/** Lookup a cell case-insensitively against a staged row's `cells` object. */
export function readCsvCell(
  cells: Record<string, string> | null | undefined,
  columnKey: string,
): string | undefined {
  if (!cells || !columnKey) return undefined;
  const target = columnKey.toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(cells, target)) {
    return cells[target];
  }
  for (const [k, v] of Object.entries(cells)) {
    if (k.toLowerCase().trim() === target) {
      return v;
    }
  }
  return undefined;
}

/** Helper to read built-in contact fields from a Contact (or null). */
export function readContactField(
  contact: Partial<Contact> | null | undefined,
  field: string,
): string {
  if (!contact) return '';
  switch (field) {
    case 'name':
      return contact.name ?? '';
    case 'phone':
      return contact.phone ?? '';
    case 'email':
      return contact.email ?? '';
    case 'company':
      return contact.company ?? '';
    default:
      return '';
  }
}

export type ResolveScopeResult =
  | { ok: true; value: string; usedFallback: boolean }
  | { ok: false; reason: string; variable: string };

/**
 * Resolve one template scope for one recipient row.
 *
 * Rules:
 *   - For `csv_column`:
 *     - If recipient comes from CSV (`source === 'csv'`), read THIS row's cell
 *       even if the contact already exists with a different stored value.
 *     - If recipient does NOT come from CSV (`source === 'contact'`), treat
 *       as empty; use fallback if present, otherwise skip with
 *       "no CSV value for {{n}}".
 *   - Clean per Meta rules (newlines/tabs -> space, 5+ spaces -> 4, trim, max len).
 *   - If blank after cleaning, try cleaned `fallback`.
 *   - If still blank, return `{ ok: false, reason, variable }` — NEVER send empty.
 */
export function resolveScopeValue(args: {
  mapping: VariableMapping | undefined;
  scope: TemplateVariableScope;
  source: 'csv' | 'contact';
  contact?: Partial<Contact> | null;
  customValues?: Map<string, string> | Record<string, string> | null;
  csvCells?: Record<string, string> | null;
}): ResolveScopeResult {
  const { mapping, scope, source, contact, customValues, csvCells } = args;
  const varLabel = scope.label;

  if (!mapping) {
    return { ok: false, reason: `unmapped variable ${varLabel}`, variable: varLabel };
  }

  let raw = '';
  let isNonCsvMissing = false;

  if (mapping.type === 'static') {
    raw = mapping.value ?? '';
  } else if (mapping.type === 'field') {
    // Contact fields read from the stored contact (for CSV recipients,
    // fall back to matching CSV column name if contact record lacks it).
    raw = readContactField(contact, mapping.value);
    if (!raw && source === 'csv' && csvCells) {
      if (mapping.value === 'name') raw = readCsvCell(csvCells, 'name') ?? '';
      else if (mapping.value === 'email') raw = readCsvCell(csvCells, 'email') ?? '';
      else if (mapping.value === 'company') raw = readCsvCell(csvCells, 'company') ?? '';
      else if (mapping.value === 'phone') {
        raw = readCsvCell(csvCells, 'phone') ?? readCsvCell(csvCells, 'whatsapp') ?? '';
      }
    }
  } else if (mapping.type === 'custom_field') {
    if (customValues instanceof Map) {
      raw = customValues.get(mapping.value) ?? '';
    } else if (customValues && typeof customValues === 'object') {
      raw = customValues[mapping.value] ?? '';
    }
  } else if (mapping.type === 'csv_column') {
    if (source !== 'csv' || !csvCells) {
      isNonCsvMissing = true;
      raw = '';
    } else {
      raw = readCsvCell(csvCells, mapping.value) ?? '';
    }
  }

  const cleaned = cleanMetaTemplateParam(raw, scope.maxLength);
  if (cleaned.length > 0) {
    return { ok: true, value: cleaned, usedFallback: false };
  }

  const fallbackCleaned = cleanMetaTemplateParam(mapping.fallback, scope.maxLength);
  if (fallbackCleaned.length > 0) {
    return { ok: true, value: fallbackCleaned, usedFallback: true };
  }

  if (isNonCsvMissing) {
    return {
      ok: false,
      reason: `no CSV value for ${varLabel}`,
      variable: varLabel,
    };
  }

  return {
    ok: false,
    reason: `empty value for ${varLabel}`,
    variable: varLabel,
  };
}

export type ResolveRecipientResult =
  | {
      ok: true;
      bodyParams: string[];
      headerText: string | null;
      buttonParams: Record<number, string> | null;
      carouselParams: CarouselSendValues | null;
    }
  | {
      ok: false;
      reason: string;
      variable: string;
    };

/**
 * Resolve ALL variable scopes of a template for one recipient row.
 * Freezes clean values ready for `broadcast_recipients` and Meta.
 */
export function resolveAllScopesForRecipient(args: {
  scopes: TemplateVariableScope[];
  variables: Record<string, VariableMapping | undefined>;
  source: 'csv' | 'contact';
  contact?: Partial<Contact> | null;
  customValues?: Map<string, string> | Record<string, string> | null;
  csvCells?: Record<string, string> | null;
}): ResolveRecipientResult {
  const { scopes, variables, source, contact, customValues, csvCells } = args;

  const bodyByIndex: Map<number, string> = new Map();
  let headerText: string | null = null;
  const buttonParams: Record<number, string> = {};
  const carouselCards: CarouselSendValues['cards'] = [];

  const ensureCard = (cardIndex: number) => {
    while (carouselCards.length <= cardIndex) carouselCards.push({});
    return carouselCards[cardIndex];
  };

  for (const scope of scopes) {
    const res = resolveScopeValue({
      mapping: variables[scope.key],
      scope,
      source,
      contact,
      customValues,
      csvCells,
    });
    if (!res.ok) {
      return { ok: false, reason: res.reason, variable: res.variable };
    }

    if (scope.kind === 'body' && scope.varIndex != null) {
      bodyByIndex.set(scope.varIndex, res.value);
    } else if (scope.kind === 'header') {
      headerText = res.value;
    } else if (scope.kind === 'button' && scope.buttonIndex != null) {
      buttonParams[scope.buttonIndex] = res.value;
    } else if (scope.kind === 'carousel_text' && scope.cardIndex != null && scope.varIndex != null) {
      const card = ensureCard(scope.cardIndex);
      const texts = (card.text ??= []);
      while (texts.length < scope.varIndex) texts.push('');
      texts[scope.varIndex - 1] = res.value;
    } else if (scope.kind === 'carousel_url' && scope.cardIndex != null && scope.buttonIndex != null) {
      const card = ensureCard(scope.cardIndex);
      (card.buttonUrls ??= {})[scope.buttonIndex] = res.value;
    }
  }

  const maxBodyIdx = bodyByIndex.size > 0 ? Math.max(...bodyByIndex.keys()) : 0;
  const bodyParams: string[] = [];
  for (let i = 1; i <= maxBodyIdx; i++) {
    bodyParams.push(bodyByIndex.get(i) ?? '');
  }

  return {
    ok: true,
    bodyParams,
    headerText,
    buttonParams: Object.keys(buttonParams).length > 0 ? buttonParams : null,
    carouselParams: carouselCards.length > 0 ? { cards: carouselCards } : null,
  };
}

/**
 * Safely escape a value for RFC 4180 CSV export (skipped-rows download).
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Neutralize a leading CSV header/cell formula only if needed for display —
 * Note: headers are always rendered as plain React text nodes (never HTML).
 */
export function formatHeaderWithSample(header: BroadcastCsvHeader): string {
  const sample = cleanMetaTemplateParam(header.sample, 32);
  return sample ? `${header.label} (e.g. ${sample})` : header.label;
}
