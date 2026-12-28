'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Contact, CustomField, MessageTemplate } from '@/types';
import {
  extractTemplateVariableScopes,
  findMissingCsvColumns,
  formatHeaderWithSample,
  resolveScopeValue,
  type BroadcastCsvHeader,
  type BroadcastVariableSourceType,
  type TemplateVariableScope,
  type VariableMapping,
} from '@/lib/broadcast-csv-variables';
import { resolveGroupContactIds } from '@/lib/contacts/group-api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  ImageIcon,
  Images,
  Loader2,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

interface PreviewRowData {
  rowNumber: number;
  phone: string;
  phoneNormalized: string | null;
  cells: Record<string, string>;
}

interface Step3Props {
  template: MessageTemplate;
  variables: Record<string, VariableMapping>;
  onUpdate: (variables: Record<string, VariableMapping>) => void;
  /** Media URL for an IMAGE/VIDEO/DOCUMENT header, when the template has one. */
  headerMediaUrl: string;
  onHeaderMediaUrlChange: (url: string) => void;
  /** Uploaded staged CSV context (present only when a CSV is attached). */
  csvUploadId?: string;
  csvHeaders?: BroadcastCsvHeader[];
  csvValidRowCount?: number;
  csvPreviewRows?: PreviewRowData[];
  /** Optional mixed group IDs (non-CSV recipients). */
  mixedGroupIds?: string[];
  excludeTagIds?: string[];
  onNext: () => void;
  onBack: () => void;
}

const MEDIA_HEADER_TYPES = ['image', 'video', 'document'] as const;
type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const contactFields = [
  { value: 'name', labelKey: 'name' },
  { value: 'phone', labelKey: 'phone' },
  { value: 'email', labelKey: 'email' },
  { value: 'company', labelKey: 'company' },
];

const SAMPLE_CONTACT: Contact = {
  id: 'sample',
  user_id: '',
  account_id: '',
  name: 'John Doe',
  phone: '+1234567890',
  email: 'john@example.com',
  company: 'Acme Corp',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

/**
 * Encode a grouped dropdown option into a single flat string so the
 * Select component can display:
 *   - "CSV columns" (only when a CSV is uploaded)
 *   - "Contact fields"
 *   - "Custom fields"
 *   - "Fixed text"
 */
function encodeSourceOption(type: BroadcastVariableSourceType, value: string): string {
  if (type === 'static') return 'static:';
  return `${type}:${value}`;
}

function decodeSourceOption(encoded: string): {
  type: BroadcastVariableSourceType;
  value: string;
} {
  if (encoded === 'static:') return { type: 'static', value: '' };
  const sep = encoded.indexOf(':');
  if (sep < 0) return { type: 'static', value: '' };
  const type = encoded.slice(0, sep) as BroadcastVariableSourceType;
  const value = encoded.slice(sep + 1);
  if (
    type === 'csv_column' ||
    type === 'field' ||
    type === 'custom_field' ||
    type === 'static'
  ) {
    return { type, value };
  }
  return { type: 'static', value: '' };
}

export function Step3Personalize({
  template,
  variables,
  onUpdate,
  headerMediaUrl,
  onHeaderMediaUrlChange,
  csvUploadId,
  csvHeaders,
  csvValidRowCount,
  csvPreviewRows,
  mixedGroupIds,
  excludeTagIds,
  onNext,
  onBack,
}: Step3Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingFields, setLoadingFields] = useState(true);
  const [firstContact, setFirstContact] = useState<Contact | null>(null);
  const [firstContactCustomValues, setFirstContactCustomValues] = useState<
    Map<string, string>
  >(new Map());
  const [loadingPreview, setLoadingPreview] = useState(true);

  // CSV "Previewing as" paging — fetches one row at a time from DB if
  // the user steps past the cached initial preview slice.
  const [previewIndex, setPreviewIndex] = useState(0);
  const [fetchedRow, setFetchedRow] = useState<PreviewRowData | null>(null);
  const [loadingRow, setLoadingRow] = useState(false);

  // Mixed-audience warning count: recipients that do NOT come from CSV.
  const [nonCsvCount, setNonCsvCount] = useState(0);

  const hasCsv = Boolean(csvUploadId && csvHeaders && csvHeaders.length > 0);
  const totalPreviewRows = hasCsv ? (csvValidRowCount ?? csvPreviewRows?.length ?? 0) : 0;

  // Load user's custom fields + a representative contact for the live preview.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const [fieldsRes, contactRes] = await Promise.all([
        supabase.from('custom_fields').select('*').order('field_name'),
        supabase
          .from('contacts')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      if (cancelled) return;

      setCustomFields(fieldsRes.data ?? []);
      setLoadingFields(false);

      const contact = contactRes.data ?? null;
      setFirstContact(contact);

      if (contact) {
        const { data: customVals } = await supabase
          .from('contact_custom_values')
          .select('custom_field_id, value')
          .eq('contact_id', contact.id);
        if (!cancelled) {
          const map = new Map<string, string>();
          for (const row of customVals ?? []) {
            map.set(row.custom_field_id, row.value ?? '');
          }
          setFirstContactCustomValues(map);
        }
      }
      setLoadingPreview(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Compute non-CSV recipient count when mixed groups are attached to a CSV.
  useEffect(() => {
    if (!csvUploadId || !mixedGroupIds || mixedGroupIds.length === 0) {
      setNonCsvCount(0);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const ids = await resolveGroupContactIds(supabase, mixedGroupIds);
        if (cancelled) return;
        let filteredIds = ids;
        if (excludeTagIds && excludeTagIds.length > 0 && ids.length > 0) {
          const { data: excl } = await supabase
            .from('contact_tags')
            .select('contact_id')
            .in('tag_id', excludeTagIds);
          const exclSet = new Set((excl ?? []).map((r) => r.contact_id));
          filteredIds = ids.filter((id) => !exclSet.has(id));
        }
        if (!cancelled) setNonCsvCount(filteredIds.length);
      } catch {
        if (!cancelled) setNonCsvCount(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [csvUploadId, mixedGroupIds, excludeTagIds]);

  // Clamp preview index if the CSV was swapped/removed.
  useEffect(() => {
    if (previewIndex >= totalPreviewRows && totalPreviewRows > 0) {
      setPreviewIndex(0);
    }
  }, [previewIndex, totalPreviewRows]);

  // Fetch the active CSV row when stepping past the initial cached slice.
  useEffect(() => {
    if (!hasCsv || !csvUploadId) {
      setFetchedRow(null);
      return;
    }
    if (csvPreviewRows && previewIndex < csvPreviewRows.length) {
      setFetchedRow(csvPreviewRows[previewIndex]);
      return;
    }
    let cancelled = false;
    setLoadingRow(true);
    (async () => {
      try {
        const res = await fetch(
          `/api/whatsapp/broadcast/csv-uploads/${csvUploadId}?offset=${previewIndex}&limit=1&stats=0&validOnly=1`,
        );
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const row = data.previewRows?.[0] ?? null;
        if (!cancelled) setFetchedRow(row);
      } finally {
        if (!cancelled) setLoadingRow(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasCsv, csvUploadId, csvPreviewRows, previewIndex]);

  // All variable scopes: dynamic TEXT header {{1}}, body {{1}}..{{N}},
  // dynamic URL button {{1}}, and carousel card scopes.
  const allScopes = useMemo(
    () => extractTemplateVariableScopes(template),
    [template],
  );

  const headerScopes = useMemo(
    () => allScopes.filter((s) => s.kind === 'header'),
    [allScopes],
  );
  const bodyScopes = useMemo(
    () => allScopes.filter((s) => s.kind === 'body'),
    [allScopes],
  );
  const buttonScopes = useMemo(
    () => allScopes.filter((s) => s.kind === 'button'),
    [allScopes],
  );
  const carouselScopeList = useMemo(
    () =>
      allScopes.filter(
        (s) => s.kind === 'carousel_text' || s.kind === 'carousel_url',
      ),
    [allScopes],
  );

  const mediaHeaderType = isMediaHeaderType(template.header_type)
    ? template.header_type
    : null;

  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && template.header_media_url) {
      onHeaderMediaUrlChange(template.header_media_url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaHeaderType, template.header_media_url]);

  const headerMediaError = useMemo<'missing' | 'invalid' | null>(() => {
    if (!mediaHeaderType) return null;
    const value = headerMediaUrl.trim();
    if (!value) return 'missing';
    if (!isValidHttpUrl(value)) return 'invalid';
    return null;
  }, [mediaHeaderType, headerMediaUrl]);

  // Detect any mapping pointing at a CSV column missing from the current file.
  const missingCsvMap = useMemo(() => {
    const missing = findMissingCsvColumns(
      variables,
      csvHeaders ?? [],
      allScopes.map((s) => s.key),
    );
    return new Map(missing.map((m) => [m.scopeKey, m.columnKey]));
  }, [variables, csvHeaders, allScopes]);

  const unmappedKeys = useMemo(() => {
    const missing: string[] = [];
    for (const scope of allScopes) {
      const mapping = variables[scope.key];
      if (!mapping) {
        missing.push(scope.label);
        continue;
      }
      if (mapping.type === 'csv_column') {
        if (!mapping.value?.trim() || missingCsvMap.has(scope.key)) {
          missing.push(scope.label);
        }
      } else if (!mapping.value?.trim()) {
        missing.push(scope.label);
      }
    }
    return missing;
  }, [allScopes, variables, missingCsvMap]);

  function updateVariable(key: string, patch: Partial<VariableMapping>) {
    const current: VariableMapping = variables[key] ?? {
      type: 'static',
      value: '',
    };
    onUpdate({
      ...variables,
      [key]: { ...current, ...patch },
    });
  }

  function sourceDisplayLabel(mapping: VariableMapping): string {
    if (mapping.type === 'static') return t('personalize.typeStatic');
    if (mapping.type === 'csv_column') {
      const h = (csvHeaders ?? []).find(
        (hdr) => hdr.key.toLowerCase() === mapping.value.toLowerCase(),
      );
      if (!h) return `Missing: ${mapping.value}`;
      return formatHeaderWithSample(h);
    }
    if (mapping.type === 'field') {
      const match = contactFields.find((f) => f.value === mapping.value);
      return match ? t(`personalize.fieldMap.${match.labelKey}`) : mapping.value;
    }
    if (mapping.type === 'custom_field') {
      const match = customFields.find((f) => f.id === mapping.value);
      return match ? match.field_name : mapping.value;
    }
    return '';
  }

  function mappingRow(scope: TemplateVariableScope) {
    const mapping: VariableMapping = variables[scope.key] ?? {
      type: 'static',
      value: '',
    };
    const isMissingColumn = missingCsvMap.has(scope.key);
    const selectValue =
      mapping.type === 'static'
        ? 'static:'
        : mapping.value
          ? encodeSourceOption(mapping.type, mapping.value)
          : null;

    return (
      <div
        key={scope.key}
        className={`rounded-xl border p-4 ${
          isMissingColumn
            ? 'border-red-500/50 bg-red-500/5'
            : 'border-border bg-card/50'
        }`}
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
            {scope.badge}
          </span>
          {scope.sample ? (
            <span className="truncate text-xs text-muted-foreground">
              {t('personalize.sampleHint', { sample: scope.sample })}
            </span>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              Source
            </label>
            <Select
              value={selectValue}
              onValueChange={(encoded) => {
                if (!encoded) return;
                const decoded = decodeSourceOption(encoded);
                updateVariable(scope.key, {
                  type: decoded.type,
                  value: decoded.type === 'static' ? (mapping.type === 'static' ? mapping.value : '') : decoded.value,
                });
              }}
            >
              <SelectTrigger className="w-full border-border bg-muted text-foreground">
                <SelectValue placeholder="Choose source...">
                  {() =>
                    selectValue ? sourceDisplayLabel(mapping) : 'Choose source...'
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="border-border bg-popover max-h-80">
                {hasCsv && csvHeaders && csvHeaders.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>CSV columns</SelectLabel>
                    {csvHeaders.map((h) => (
                      <SelectItem
                        key={`csv:${h.key}`}
                        value={encodeSourceOption('csv_column', h.key)}
                      >
                        <span className="truncate">
                          {formatHeaderWithSample(h)}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}

                <SelectGroup>
                  <SelectLabel>Contact fields</SelectLabel>
                  {contactFields.map((field) => (
                    <SelectItem
                      key={`field:${field.value}`}
                      value={encodeSourceOption('field', field.value)}
                    >
                      {t(`personalize.fieldMap.${field.labelKey}`)}
                    </SelectItem>
                  ))}
                </SelectGroup>

                <SelectGroup>
                  <SelectLabel>Custom fields</SelectLabel>
                  {loadingFields ? (
                    <div className="px-2 py-1.5 text-xs text-muted-foreground">
                      {t('personalize.loadingFields')}
                    </div>
                  ) : customFields.length === 0 ? (
                    <div className="px-2 py-1.5 text-xs text-muted-foreground">
                      {t('personalize.noCustomFields')}
                    </div>
                  ) : (
                    customFields.map((f) => (
                      <SelectItem
                        key={`cf:${f.id}`}
                        value={encodeSourceOption('custom_field', f.id)}
                      >
                        {f.field_name}
                      </SelectItem>
                    ))
                  )}
                </SelectGroup>

                <SelectGroup>
                  <SelectLabel>Fixed text</SelectLabel>
                  <SelectItem value="static:">
                    {t('personalize.typeStatic')}
                  </SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              {mapping.type === 'static'
                ? t('personalize.staticValue')
                : 'If empty, use'}
            </label>
            {mapping.type === 'static' ? (
              <Input
                value={mapping.value}
                onChange={(e) =>
                  updateVariable(scope.key, { value: e.target.value })
                }
                placeholder={t('personalize.enterValue')}
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
              />
            ) : (
              <Input
                value={mapping.fallback ?? ''}
                onChange={(e) =>
                  updateVariable(scope.key, { fallback: e.target.value })
                }
                placeholder="Optional fallback (skip row if blank)"
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
              />
            )}
          </div>
        </div>

        {isMissingColumn && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Column not found in the current file ({mapping.value || 'empty'}). Please choose another source before continuing.
            </span>
          </div>
        )}

        {!isMissingColumn &&
          mapping.type === 'csv_column' &&
          nonCsvCount > 0 && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {nonCsvCount.toLocaleString()} recipients do not come from the CSV, so this column is empty for them. Add a fallback or choose a field available to everyone.
              </span>
            </div>
          )}
      </div>
    );
  }

  // Live preview computed using the exact shared resolver against the
  // active CSV row (when uploaded) or the latest DB contact / sample.
  const previewHeaderText = useMemo(() => {
    if (template.header_type !== 'text' || !template.header_content) return '';
    let text = template.header_content;
    for (const scope of headerScopes) {
      const res = resolveScopeValue({
        mapping: variables[scope.key],
        scope,
        source: hasCsv ? 'csv' : 'contact',
        contact: hasCsv ? null : (firstContact ?? SAMPLE_CONTACT),
        customValues: hasCsv ? null : firstContactCustomValues,
        csvCells: hasCsv ? (fetchedRow?.cells ?? null) : null,
      });
      text = text.replace(/\{\{1\}\}/g, res.ok ? res.value : '{{1}}');
    }
    return text;
  }, [
    template.header_type,
    template.header_content,
    headerScopes,
    variables,
    hasCsv,
    fetchedRow,
    firstContact,
    firstContactCustomValues,
  ]);

  const previewText = useMemo(() => {
    let text = template.body_text;
    for (const scope of bodyScopes) {
      const res = resolveScopeValue({
        mapping: variables[scope.key],
        scope,
        source: hasCsv ? 'csv' : 'contact',
        contact: hasCsv ? null : (firstContact ?? SAMPLE_CONTACT),
        customValues: hasCsv ? null : firstContactCustomValues,
        csvCells: hasCsv ? (fetchedRow?.cells ?? null) : null,
      });
      const token = `{{${scope.varIndex}}}`;
      text = text.replaceAll(token, res.ok ? res.value : token);
    }
    return text;
  }, [
    template.body_text,
    bodyScopes,
    variables,
    hasCsv,
    fetchedRow,
    firstContact,
    firstContactCustomValues,
  ]);

  const previewLabel = hasCsv && fetchedRow
    ? `Row ${fetchedRow.rowNumber} · ${fetchedRow.phone}`
    : firstContact
      ? firstContact.name || firstContact.phone
      : t('personalize.previewSample');

  const canProceed =
    unmappedKeys.length === 0 &&
    missingCsvMap.size === 0 &&
    headerMediaError === null;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('personalize.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('personalize.subtitle')}
        </p>
      </div>

      {mediaHeaderType && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <div className="mb-3 flex items-center gap-2">
            <ImageIcon className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.headerImage')}</p>
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium uppercase text-primary">
              {mediaHeaderType}
            </span>
          </div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {t('personalize.imageUrl')}
          </label>
          <Input
            type="url"
            value={headerMediaUrl}
            onChange={(e) => onHeaderMediaUrlChange(e.target.value)}
            placeholder={t('personalize.imageUrlPlaceholder')}
            className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            {t('personalize.headerImageDesc')}
          </p>
          {mediaHeaderType === 'image' &&
            headerMediaError === null &&
            headerMediaUrl.trim() && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={headerMediaUrl.trim()}
                alt={t('personalize.headerPreviewAlt')}
                className="mt-3 max-h-40 rounded-lg border border-border object-contain"
              />
            )}
          {headerMediaError && (
            <p className="mt-1.5 text-xs text-amber-300">
              {headerMediaError === 'missing'
                ? t('personalize.mediaUrlRequired')
                : t('personalize.mediaUrlInvalid')}
            </p>
          )}
        </div>
      )}

      {allScopes.length === 0 && !mediaHeaderType ? (
        <div className="rounded-xl border border-border bg-card/50 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t('personalize.noPreview')}
          </p>
        </div>
      ) : null}

      {headerScopes.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-sm font-medium text-foreground">Header variable</h3>
          {headerScopes.map((s) => mappingRow(s))}
        </div>
      )}

      {bodyScopes.length > 0 && (
        <div className="space-y-3">
          {headerScopes.length > 0 || buttonScopes.length > 0 ? (
            <h3 className="text-sm font-medium text-foreground">Body variables</h3>
          ) : null}
          {bodyScopes.map((s) => mappingRow(s))}
        </div>
      )}

      {buttonScopes.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-sm font-medium text-foreground">Dynamic URL button variables</h3>
          {buttonScopes.map((s) => mappingRow(s))}
        </div>
      )}

      {carouselScopeList.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 pt-1">
            <Images className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-medium text-foreground">
              {t('personalize.carouselScopesTitle')}
            </h3>
          </div>
          {carouselScopeList.map((s) => mappingRow(s))}
        </div>
      )}

      {/* Live Preview — steps through real uploaded CSV rows when available. */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Eye className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.preview')}</p>
            <span className="text-xs text-muted-foreground">({previewLabel})</span>
            {(loadingPreview || loadingRow) && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            )}
          </div>
          {hasCsv && totalPreviewRows > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Previous CSV row"
                disabled={previewIndex === 0 || loadingRow}
                onClick={() => setPreviewIndex((i) => Math.max(0, i - 1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </Button>
              <span className="text-xs tabular-nums text-muted-foreground">
                {previewIndex + 1} / {totalPreviewRows.toLocaleString()}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Next CSV row"
                disabled={previewIndex >= totalPreviewRows - 1 || loadingRow}
                onClick={() =>
                  setPreviewIndex((i) => Math.min(totalPreviewRows - 1, i + 1))
                }
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
        <div className="rounded-lg bg-[#0e1a12] p-3">
          <div className="ml-auto max-w-[85%] rounded-lg bg-primary/30 px-3 py-2 shadow-sm space-y-1">
            {previewHeaderText ? (
              <p className="text-sm font-semibold text-primary">
                {previewHeaderText}
              </p>
            ) : null}
            <p className="whitespace-pre-wrap text-sm text-primary">
              {previewText}
            </p>
          </div>
        </div>
      </div>

      {missingCsvMap.size > 0 && (
        <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          One or more mappings point to columns missing from the current CSV file. Re-select them before continuing.
        </div>
      )}

      {missingCsvMap.size === 0 && unmappedKeys.length > 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          {t.rich('personalize.unmappedWarning', {
            keys: unmappedKeys.join(', '),
            mono: (chunks) => <span className="font-mono font-semibold">{chunks}</span>,
          })}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!canProceed}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
