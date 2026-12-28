'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { TemplatePreview } from '@/components/settings/template-preview';
import {
  extractTemplateVariableScopes,
  resolveScopeValue,
  type VariableMapping,
} from '@/lib/broadcast-csv-variables';
import { parseCarousel } from '@/lib/whatsapp/carousel';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  FileText,
  Images,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

/**
 * A recipient shown in the phone preview. Real contacts carry the full
 * field set; CSV uploads only ever have phone + optional name (the CSV
 * parser drops everything else), so email/company mappings stay as raw
 * tokens for those — honest rather than invented.
 */
interface PreviewRecipient {
  id: string;
  name: string | null;
  phone: string;
  email?: string | null;
  company?: string | null;
}

interface PreviewRowData {
  rowNumber: number;
  phone: string;
  phoneNormalized: string | null;
  cells: Record<string, string>;
}

interface Step1Props {
  selectedTemplate: MessageTemplate | null;
  onSelect: (template: MessageTemplate) => void;
  onNext: () => void;
  onBack: () => void;
  /**
   * CSV audience from the wizard (step 2). When present it IS the
   * recipient list, so "Previewing as" steps through exactly the people
   * who will receive the broadcast. Optional so the component keeps
   * working if the wizard doesn't pass it.
   */
  audienceCsvContacts?: { phone: string; name?: string }[];
  csvUploadId?: string;
  csvValidRowCount?: number;
  csvPreviewRows?: PreviewRowData[];
  /**
   * Variable mappings from step 3. Only relevant when the user steps
   * back to the template screen — the preview then reflects the exact
   * values each recipient will get instead of the Meta sample values.
   */
  variables?: Record<string, VariableMapping>;
}

/**
 * Brand blue for the broadcast preview frame — the app's fixed navy
 * (same value as --sidebar in both light and dark themes, so it never
 * shifts with the accent picker). The shared TemplatePreview keeps its
 * own #015482 default everywhere else.
 */
const BRAND_FRAME_BLUE = '#002f69';

function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  if (words.length === 1) return words[0].charAt(0);
  return words[0].charAt(0) + words[1].charAt(0);
}

export function Step1ChooseTemplate({
  selectedTemplate,
  onSelect,
  onNext,
  onBack,
  audienceCsvContacts,
  csvUploadId,
  csvValidRowCount,
  csvPreviewRows,
  variables,
}: Step1Props) {
  const t = useTranslations('Broadcasts.wizard');
  const { accountId, account } = useAuth();

  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Preview inputs: connected business name, stepping recipients, and
  // the current recipient's custom-field values (only fetched when a
  // mapping actually uses one).
  const [businessName, setBusinessName] = useState('');
  const [contacts, setContacts] = useState<PreviewRecipient[]>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [customValues, setCustomValues] = useState<Map<string, string>>(new Map());
  const [fetchedCsvRow, setFetchedCsvRow] = useState<PreviewRowData | null>(null);

  const hasStagedCsv = Boolean(csvUploadId && (csvValidRowCount ?? 0) > 0);

  // Only APPROVED templates can be sent via Meta — anything else would
  // 400 at broadcast time. select('*') ships the full detail row
  // (header/body/footer/buttons/samples), so picking one from the
  // dropdown needs no second fetch to fill the preview.
  const loadTemplates = useCallback(async () => {
    if (!accountId) {
      setTemplates([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const supabase = createClient();
      const { data: cfg } = await supabase
        .from('whatsapp_config')
        .select('waba_id')
        .eq('account_id', accountId)
        .maybeSingle();

      const wabaId = (cfg as { waba_id?: string | null } | null)?.waba_id ?? null;
      if (!wabaId) {
        setTemplates([]);
        return;
      }

      const { data, error: fetchError } = await supabase
        .from('message_templates')
        .select('*')
        .eq('account_id', accountId)
        .eq('waba_id', wabaId)
        .is('removed_at', null)
        .eq('status', 'APPROVED')
        .order('created_at', { ascending: false });

      if (fetchError) throw fetchError;
      setTemplates(data ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chooseTemplate.errorLoad'));
    } finally {
      setLoading(false);
    }
  }, [accountId, t]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  // Real connected business name for the preview header: Meta's
  // verified display name first, account name as the fallback.
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase
        .from('whatsapp_config')
        .select('verified_name')
        .eq('account_id', accountId)
        .limit(1);
      if (!cancelled) {
        setBusinessName(data?.[0]?.verified_name || account?.name || '');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, account?.name]);

  // Preview recipients: the uploaded CSV when one exists (it's the
  // literal audience), otherwise a page of real contacts so Step 1 can
  // already show per-recipient values before the audience is narrowed.
  useEffect(() => {
    if (hasStagedCsv || audienceCsvContacts?.length) return;
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase
        .from('contacts')
        .select('id, name, phone, email, company')
        .order('created_at', { ascending: false })
        .limit(100);
      if (!cancelled) setContacts((data ?? []) as PreviewRecipient[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [hasStagedCsv, audienceCsvContacts]);

  const totalRecipients = hasStagedCsv
    ? (csvValidRowCount ?? csvPreviewRows?.length ?? 0)
    : audienceCsvContacts?.length
      ? audienceCsvContacts.length
      : contacts.length;

  // Clamp in case the list shrank (CSV swapped out between wizard steps).
  const safeIndex = Math.min(previewIndex, Math.max(totalRecipients - 1, 0));

  useEffect(() => {
    if (!hasStagedCsv || !csvUploadId) {
      setFetchedCsvRow(null);
      return;
    }
    if (csvPreviewRows && safeIndex < csvPreviewRows.length) {
      setFetchedCsvRow(csvPreviewRows[safeIndex]);
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await fetch(
        `/api/whatsapp/broadcast/csv-uploads/${csvUploadId}?offset=${safeIndex}&limit=1&stats=0&validOnly=1`,
      );
      if (!res.ok || cancelled) return;
      const data = await res.json();
      if (!cancelled) setFetchedCsvRow(data.previewRows?.[0] ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [hasStagedCsv, csvUploadId, csvPreviewRows, safeIndex]);

  const recipients = useMemo<PreviewRecipient[]>(() => {
    if (hasStagedCsv) return [];
    if (audienceCsvContacts?.length) {
      return audienceCsvContacts.map((c, i) => ({
        id: `csv:${i}:${c.phone}`,
        name: c.name ?? null,
        phone: c.phone,
      }));
    }
    return contacts;
  }, [hasStagedCsv, audienceCsvContacts, contacts]);

  const recipient: PreviewRecipient | null = hasStagedCsv
    ? fetchedCsvRow
      ? {
          id: `csvrow:${fetchedCsvRow.rowNumber}`,
          name: fetchedCsvRow.cells?.name || null,
          phone: fetchedCsvRow.phone,
          email: fetchedCsvRow.cells?.email || null,
          company: fetchedCsvRow.cells?.company || null,
        }
      : null
    : (recipients[safeIndex] ?? null);

  // A template change restarts the walkthrough at the first recipient.
  useEffect(() => {
    setPreviewIndex(0);
  }, [selectedTemplate?.id]);

  const usesCustomField = useMemo(
    () => Boolean(variables && Object.values(variables).some((v) => v.type === 'custom_field')),
    [variables],
  );

  // Custom-field values for the recipient currently being previewed.
  // CSV ids are synthetic — only real contact rows can have them.
  useEffect(() => {
    if (!usesCustomField || !recipient || recipient.id.startsWith('csv:') || recipient.id.startsWith('csvrow:')) {
      setCustomValues((prev) => (prev.size ? new Map() : prev));
      return;
    }
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase
        .from('contact_custom_values')
        .select('custom_field_id, value')
        .eq('contact_id', recipient.id);
      if (cancelled) return;
      const map = new Map<string, string>();
      for (const row of data ?? []) map.set(row.custom_field_id, row.value ?? '');
      setCustomValues(map);
    })();
    return () => {
      cancelled = true;
    };
  }, [usesCustomField, recipient]);

  /**
   * Body variable values for the previewed recipient, positional
   * (index N-1 ↔ {{N}}) exactly like the send-time resolver:
   * mapping wins when it resolves against this recipient, otherwise the
   * template's Meta sample values stand in, and with no recipient at
   * all everything stays a raw {{N}} token (TemplatePreview highlights
   * unresolved tokens rather than hiding them).
   */
  const bodySamples = useMemo(() => {
    if (!selectedTemplate) return [];
    const matches = [...selectedTemplate.body_text.matchAll(/\{\{(\d+)\}\}/g)];
    if (!matches.length) return [];
    const max = Math.max(...matches.map((m) => Number(m[1])));
    if (!recipient) return [];

    const scopes = extractTemplateVariableScopes(selectedTemplate);
    const out: string[] = new Array(max).fill('');
    for (let n = 1; n <= max; n++) {
      const scope = scopes.find((s) => s.kind === 'body' && s.varIndex === n);
      const mapping = variables?.[String(n)];
      let value = '';
      if (mapping && scope) {
        const res = resolveScopeValue({
          mapping,
          scope,
          source: hasStagedCsv ? 'csv' : 'contact',
          contact: recipient as unknown as Parameters<typeof resolveScopeValue>[0]['contact'],
          customValues,
          csvCells: hasStagedCsv ? (fetchedCsvRow?.cells ?? null) : null,
        });
        if (res.ok) value = res.value;
      }
      if (!value) value = selectedTemplate.sample_values?.body?.[n - 1]?.trim() ?? '';
      out[n - 1] = value;
    }
    return out;
  }, [selectedTemplate, recipient, variables, customValues, hasStagedCsv, fetchedCsvRow]);

  const recipientLabel = hasStagedCsv && fetchedCsvRow
    ? `Row ${fetchedCsvRow.rowNumber} · ${fetchedCsvRow.phone}`
    : recipient
      ? recipient.name || recipient.phone
      : '';

  // Carousel templates preview exactly like the builder: the shared
  // PhoneMockup carousel mode reads the parsed card document (the row
  // ships it via select('*')); `parseCarousel` degrades a malformed
  // document to null instead of throwing, so the preview just falls
  // back to the body bubble.
  const carouselData = useMemo(
    () =>
      selectedTemplate?.header_type === 'carousel'
        ? parseCarousel(selectedTemplate.carousel)
        : null,
    [selectedTemplate],
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-10">
      {/* ---------------- Left: the form ---------------- */}
      <div className="space-y-6">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('chooseTemplate.title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('chooseTemplate.subtitle')}
          </p>
        </div>

        <div className="space-y-2">
          <label className="block text-sm font-medium text-foreground">
            {t('chooseTemplate.label')}
          </label>

          {loading ? (
            /* Skeleton while the approved list loads. */
            <div className="space-y-2" aria-hidden>
              <div className="h-9 w-full max-w-md animate-pulse rounded-lg bg-muted" />
              <div className="h-4 w-2/3 max-w-sm animate-pulse rounded bg-muted" />
              <div className="h-4 w-1/2 max-w-xs animate-pulse rounded bg-muted" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm text-red-400">{error}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void loadTemplates()}
                className="border-border text-muted-foreground"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t('chooseTemplate.retry')}
              </Button>
            </div>
          ) : templates.length === 0 ? (
            <div className="flex flex-col items-start gap-2 rounded-xl border border-border bg-card/50 p-4">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">
                  {t('chooseTemplate.noApproved')}
                </p>
              </div>
              <Button
                variant="link"
                size="sm"
                nativeButton={false}
                render={<Link href="/templates" />}
                className="h-auto p-0 text-primary"
              >
                {t('chooseTemplate.browseTemplates')}
              </Button>
            </div>
          ) : (
            <Select
              value={selectedTemplate?.id ?? null}
              onValueChange={(value) => {
                if (value == null) return;
                const template = templates.find((tpl) => tpl.id === value);
                if (template) onSelect(template);
              }}
            >
              <SelectTrigger className="w-full max-w-md border-border bg-muted text-foreground">
                {/* Formatter keeps the trigger to the template name —
                    the two-line label lives in the dropdown items. */}
                <SelectValue placeholder={t('chooseTemplate.placeholder')}>
                  {(value: unknown) =>
                    templates.find((tpl) => tpl.id === value)?.name ??
                    t('chooseTemplate.placeholder')
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="border-border bg-popover" alignItemWithTrigger={false}>
                {templates.map((template) => (
                  <SelectItem
                    key={template.id}
                    value={template.id}
                    label={template.name}
                    className="items-start py-1.5"
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate flex items-center gap-1.5">
                        {template.header_type === 'carousel' && (
                          <Images className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
                        )}
                        {template.name}
                      </span>
                      <span className="whitespace-normal text-xs text-muted-foreground">
                        {template.category} · {template.language ?? 'en_US'}
                        {template.header_type === 'carousel' && (
                          <> · {t('chooseTemplate.carouselTag')}</>
                        )}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border pt-4">
          <Button
            variant="outline"
            onClick={onBack}
            className="border-border text-muted-foreground"
          >
            {t('back')}
          </Button>
          <Button
            onClick={onNext}
            disabled={!selectedTemplate}
            className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t('next')}
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* ---------------- Right: sticky phone preview ---------------- */}
      <div className="self-start lg:sticky lg:top-20">
        <TemplatePreview
          headerFormat={(selectedTemplate?.header_type ?? 'none') as
            | 'none'
            | 'text'
            | 'image'
            | 'video'
            | 'document'
            | 'carousel'}
          headerContent={selectedTemplate?.header_content ?? ''}
          headerMediaUrl={selectedTemplate?.header_media_url ?? ''}
          bodyText={selectedTemplate?.body_text ?? ''}
          bodySamples={bodySamples}
          footerText={selectedTemplate?.footer_text ?? ''}
          buttons={selectedTemplate?.buttons ?? []}
          carousel={carouselData}
          businessName={businessName}
          businessInitials={initialsOf(businessName)}
          showButtonIcons
          scrollableContent
          frameColor={BRAND_FRAME_BLUE}
          emptyMessage={t('chooseTemplate.previewEmpty')}
        />

        {/* Recipient stepper sits under the phone, not above it. */}
        {selectedTemplate && totalRecipients > 0 && (
          <div className="mt-2 flex items-center justify-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('chooseTemplate.prevRecipient')}
              disabled={safeIndex === 0}
              onClick={() => setPreviewIndex((i) => Math.max(i - 1, 0))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {t('chooseTemplate.previewingAs')}{' '}
              <span className="font-medium text-foreground">{recipientLabel}</span>
              {' '}
              ({safeIndex + 1}/{totalRecipients.toLocaleString()})
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('chooseTemplate.nextRecipient')}
              disabled={safeIndex >= totalRecipients - 1}
              onClick={() =>
                setPreviewIndex((i) => Math.min(i + 1, totalRecipients - 1))
              }
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        {selectedTemplate && totalRecipients === 0 && (
          <p className="mt-2 text-center text-[11px] text-muted-foreground">
            {t('chooseTemplate.noRecipientsHint')}
          </p>
        )}
      </div>
    </div>
  );
}
