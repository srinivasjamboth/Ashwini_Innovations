'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import {
  BROADCAST_CSV_MAX_BYTES,
  type BroadcastCsvHeader,
} from '@/lib/broadcast-csv-variables';
import type { BroadcastCsvRow } from '@/lib/broadcast-csv';
import { listAllGroups, resolveGroupContactIds } from '@/lib/contacts/group-api';
import { buildSampleContactCsv } from '@/lib/contacts/csv-sample';
import { usePlan } from '@/hooks/use-plan';
import { useAuth } from '@/hooks/use-auth';
import { ContactGroup, CustomField, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import {
  Users,
  Tags,
  Filter,
  Upload,
  FileText,
  Download,
  Loader2,
  ArrowRight,
  ArrowLeft,
  X,
  AlertTriangle,
  FolderClosed,
  Trash2,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

type AudienceType = 'all' | 'tags' | 'groups' | 'custom_field' | 'csv';
type CustomFieldOperator = 'is' | 'is_not' | 'contains';

interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  /** Contact-group audience — see use-broadcast-sending. */
  groupIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: { phone: string; name?: string }[];
  /** Duplicate-preserving CSV rows — see use-broadcast-sending. */
  csvRows?: BroadcastCsvRow[];
  csvFileName?: string;
  csvUploadId?: string;
  csvHeaders?: BroadcastCsvHeader[];
  csvHeaderWarnings?: string[];
  csvValidRowCount?: number;
  csvTotalRowCount?: number;
  csvPreviewRows?: Array<{
    rowNumber: number;
    phone: string;
    phoneNormalized: string | null;
    cells: Record<string, string>;
  }>;
  mixedGroupIds?: string[];
  excludeTagIds?: string[];
}

/**
 * Whole-file review for the CSV audience. Counts are computed in the
 * database against the real account (existing contacts, exclusion tags)
 * so 50,000-row uploads stay responsive.
 */
interface CsvReview {
  totalRows: number;
  validRows: number;
  uniqueNumbers: number;
  repeatedRows: number;
  newContacts: number;
  existingContacts: number;
  excludedRows: number;
  invalidRows: number;
  rowsToSend: number;
  planBlock: 'contacts' | 'bulk_messages' | null;
}

interface Step2Props {
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2SelectAudience({
  audience,
  onUpdate,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');
  const { remaining, openUpgrade } = usePlan();
  const { accountId } = useAuth();

  const OPERATOR_OPTIONS = useMemo<{ value: CustomFieldOperator; label: string }[]>(() => [
    { value: 'is', label: t('selectAudience.operatorIs') },
    { value: 'is_not', label: t('selectAudience.operatorIsNot') },
    { value: 'contains', label: t('selectAudience.operatorContains') },
  ], [t]);

  const audienceOptions = useMemo<{
    type: AudienceType;
    label: string;
    description: string;
    icon: typeof Users;
  }[]>(() => [
    {
      type: 'all',
      label: t('selectAudience.method.all'),
      description: t('selectAudience.allDescLoading'),
      icon: Users,
    },
    {
      type: 'tags',
      label: t('selectAudience.method.tags'),
      description: t('selectAudience.tagDesc'),
      icon: Tags,
    },
    {
      type: 'groups',
      label: t('selectAudience.method.groups'),
      description: t('selectAudience.groupDesc'),
      icon: FolderClosed,
    },
    {
      type: 'custom_field',
      label: t('selectAudience.method.customField'),
      description: t('selectAudience.customFieldDesc'),
      icon: Filter,
    },
    {
      type: 'csv',
      label: t('selectAudience.method.csv'),
      description: t('selectAudience.csvDesc'),
      icon: Upload,
    },
  ], [t]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [groups, setGroups] = useState<ContactGroup[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [loadingFields, setLoadingFields] = useState(false);
  const [estimatedCount, setEstimatedCount] = useState<number | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  // Upload state for the staged server CSV upload.
  const [uploadingCsv, setUploadingCsv] = useState(false);
  const [removingCsv, setRemovingCsv] = useState(false);
  const csvInputRef = useRef<HTMLInputElement>(null);
  // Review computed in the DB per uploaded file / exclusion tag set.
  const [review, setReview] = useState<CsvReview | null>(null);

  const csvCount = audience.csvValidRowCount ?? audience.csvContacts?.length ?? 0;
  const csvFileName = audience.csvUploadId ? audience.csvFileName ?? null : null;

  // Tags are used both by the primary "Filter by Tags" audience type
  // AND by the exclude-list below — so always load once on mount.
  useEffect(() => {
    async function fetchTags() {
      setLoadingTags(true);
      try {
        const supabase = createClient();
        const { data } = await supabase.from('tags').select('*').order('name');
        setTags(data ?? []);
      } finally {
        setLoadingTags(false);
      }
    }
    fetchTags();
  }, []);

  // Groups back the "Send to Group(s)" audience — paged list so a
  // large account's groups all show up in the picker.
  useEffect(() => {
    async function fetchGroups() {
      setLoadingGroups(true);
      try {
        const supabase = createClient();
        setGroups(await listAllGroups(supabase));
      } catch {
        setGroups([]);
      } finally {
        setLoadingGroups(false);
      }
    }
    fetchGroups();
  }, []);

  // Lazy-load custom fields only when that audience type is active.
  useEffect(() => {
    if (audience.type !== 'custom_field') return;
    async function fetchFields() {
      setLoadingFields(true);
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('custom_fields')
          .select('*')
          .order('field_name');
        setCustomFields(data ?? []);
      } finally {
        setLoadingFields(false);
      }
    }
    fetchFields();
  }, [audience.type]);

  const fetchEstimatedCount = useCallback(async () => {
    setLoadingCount(true);
    try {
      const supabase = createClient();

      // Base query — produces the superset before exclude is applied.
      let baseIds: Set<string> | null = null; // null means "all contacts"

      if (audience.type === 'all') {
        // Handled below — full-table count adjusted by excludes.
      } else if (
        audience.type === 'tags' &&
        audience.tagIds &&
        audience.tagIds.length > 0
      ) {
        const { data } = await supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', audience.tagIds);
        baseIds = new Set((data ?? []).map((r) => r.contact_id));
      } else if (
        audience.type === 'groups' &&
        audience.groupIds &&
        audience.groupIds.length > 0
      ) {
        // ANY-group, de-duped server-side — one contact in two picked
        // groups still counts once.
        baseIds = new Set(
          await resolveGroupContactIds(supabase, audience.groupIds)
        );
      } else if (
        audience.type === 'custom_field' &&
        audience.customField?.fieldId &&
        audience.customField.value
      ) {
        const { fieldId, operator, value } = audience.customField;
        let q = supabase
          .from('contact_custom_values')
          .select('contact_id')
          .eq('custom_field_id', fieldId);
        if (operator === 'is') q = q.eq('value', value);
        else if (operator === 'is_not') q = q.neq('value', value);
        else q = q.ilike('value', `%${value}%`);
        const { data } = await q;
        baseIds = new Set((data ?? []).map((r) => r.contact_id));
      } else if (audience.type === 'csv' && audience.csvUploadId) {
        const csvBase =
          (audience.csvValidRowCount ?? 0) - (review?.excludedRows ?? 0);
        setEstimatedCount(Math.max(0, csvBase));
        return;
      } else {
        // Partially-configured audience — wait for the user to finish.
        setEstimatedCount(null);
        return;
      }

      // Apply exclude tags
      let excludeSet: Set<string> | null = null;
      if (audience.excludeTagIds && audience.excludeTagIds.length > 0) {
        const { data: excludeRows } = await supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', audience.excludeTagIds);
        excludeSet = new Set((excludeRows ?? []).map((r) => r.contact_id));
      }

      if (baseIds) {
        const effective = [...baseIds].filter(
          (id) => !excludeSet?.has(id),
        );
        setEstimatedCount(effective.length);
      } else {
        // "All" — fetch the total, then subtract exclude set if any.
        const { count } = await supabase
          .from('contacts')
          .select('*', { count: 'exact', head: true });
        const total = count ?? 0;
        setEstimatedCount(excludeSet ? Math.max(0, total - excludeSet.size) : total);
      }
    } finally {
      setLoadingCount(false);
    }
  }, [
    audience.type,
    audience.tagIds,
    audience.groupIds,
    audience.customField,
    audience.csvContacts,
    audience.csvRows,
    audience.excludeTagIds,
    review,
  ]);

  useEffect(() => {
    fetchEstimatedCount();
  }, [fetchEstimatedCount]);

  async function handleCsvChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files?.[0];
    if (!selected) return;

    if (selected.size > BROADCAST_CSV_MAX_BYTES) {
      toast.error(
        `CSV file exceeds the ${Math.round(BROADCAST_CSV_MAX_BYTES / (1024 * 1024))} MB limit.`,
      );
      e.target.value = '';
      return;
    }

    setUploadingCsv(true);
    try {
      const form = new FormData();
      form.append('file', selected);
      if (audience.csvUploadId) {
        form.append('replaceUploadId', audience.csvUploadId);
      }
      if (audience.excludeTagIds?.length) {
        form.append('excludeTagIds', JSON.stringify(audience.excludeTagIds));
      }

      const res = await fetch('/api/whatsapp/broadcast/csv-uploads', {
        method: 'POST',
        body: form,
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        toast.error(data?.error || t('selectAudience.errorCsvParse'));
        e.target.value = '';
        return;
      }

      const stats = data.stats as {
        totalRows: number;
        validRows: number;
        uniqueNumbers: number;
        repeatedRows: number;
        invalidRows: number;
        existingContacts: number;
        newContacts: number;
        excludedRows: number;
      };

      if (stats.invalidRows > 0) {
        toast.warning(
          t('selectAudience.csvInvalidPhones', { count: stats.invalidRows }),
        );
      }

      const rowsToSend = Math.max(0, stats.validRows - stats.excludedRows);
      let planBlock: CsvReview['planBlock'] = null;
      if (stats.newContacts > remaining('contacts')) planBlock = 'contacts';
      else if (rowsToSend > remaining('bulk_messages')) planBlock = 'bulk_messages';

      setReview({
        ...stats,
        rowsToSend,
        planBlock,
      });

      const previewRows = Array.isArray(data.previewRows) ? data.previewRows : [];
      onUpdate({
        ...audience,
        csvUploadId: data.uploadId as string,
        csvFileName: data.fileName as string,
        csvHeaders: (data.headers ?? []) as BroadcastCsvHeader[],
        csvHeaderWarnings: (data.headerWarnings ?? []) as string[],
        csvValidRowCount: stats.validRows,
        csvTotalRowCount: stats.totalRows,
        csvPreviewRows: previewRows,
        // Keep legacy preview slice populated for Step 1 fallback
        csvContacts: previewRows.map((r: { phone: string; cells?: Record<string, string> }) => ({
          phone: r.phone,
          name: r.cells?.name || undefined,
        })),
        csvRows: undefined,
        mixedGroupIds: undefined,
      });
      e.target.value = '';
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t('selectAudience.errorCsvParse'),
      );
      e.target.value = '';
    } finally {
      setUploadingCsv(false);
    }
  }

  async function handleRemoveCsv() {
    if (!audience.csvUploadId) return;
    setRemovingCsv(true);
    try {
      await fetch(`/api/whatsapp/broadcast/csv-uploads/${audience.csvUploadId}`, {
        method: 'DELETE',
      }).catch(() => {});
      setReview(null);
      if (csvInputRef.current) csvInputRef.current.value = '';
      onUpdate({
        ...audience,
        csvUploadId: undefined,
        csvFileName: undefined,
        csvHeaders: undefined,
        csvHeaderWarnings: undefined,
        csvValidRowCount: undefined,
        csvTotalRowCount: undefined,
        csvPreviewRows: undefined,
        csvContacts: undefined,
        csvRows: undefined,
        mixedGroupIds: undefined,
      });
    } finally {
      setRemovingCsv(false);
    }
  }

  /**
   * Re-fetch DB-computed stats when the upload changes or exclude tags
   * are toggled — never pulls all 50k rows into the browser.
   */
  async function refreshStagedReview(uploadId: string, excludeTagIds: string[]) {
    try {
      const qs = new URLSearchParams({
        offset: '0',
        limit: '1',
        stats: '1',
      });
      if (excludeTagIds.length > 0) {
        qs.set('excludeTagIds', excludeTagIds.join(','));
      }
      const res = await fetch(
        `/api/whatsapp/broadcast/csv-uploads/${uploadId}?${qs.toString()}`,
      );
      if (!res.ok) return;
      const data = await res.json();
      const stats = data.stats as {
        totalRows: number;
        validRows: number;
        uniqueNumbers: number;
        repeatedRows: number;
        invalidRows: number;
        existingContacts: number;
        newContacts: number;
        excludedRows: number;
      };
      if (!stats) return;

      const rowsToSend = Math.max(0, stats.validRows - stats.excludedRows);
      let planBlock: CsvReview['planBlock'] = null;
      if (stats.newContacts > remaining('contacts')) planBlock = 'contacts';
      else if (rowsToSend > remaining('bulk_messages')) planBlock = 'bulk_messages';

      setReview({
        ...stats,
        rowsToSend,
        planBlock,
      });
    } catch {
      // Keep prior review if transient fetch fails.
    }
  }

  const excludeKey = (audience.excludeTagIds ?? []).join(',');
  useEffect(() => {
    if (audience.type !== 'csv' || !audience.csvUploadId) {
      setReview(null);
      return;
    }
    if (!accountId) return;
    void refreshStagedReview(audience.csvUploadId, audience.excludeTagIds ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, audience.type, audience.csvUploadId, excludeKey]);

  // Hand the user a ready-to-fill template matching the format the parser
  // expects (Name, CountryCode, Whatsapp — no `+`, country code split out).
  function downloadSampleCsv() {
    const blob = new Blob([buildSampleContactCsv()], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'contacts-sample.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function downloadSkippedCsv() {
    if (!audience.csvUploadId) return;
    try {
      const res = await fetch(
        `/api/whatsapp/broadcast/csv-uploads/${audience.csvUploadId}/skipped`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            excludeTagIds: audience.excludeTagIds ?? [],
          }),
        },
      );
      if (!res.ok) {
        toast.error('Failed to download skipped rows.');
        return;
      }
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'skipped-rows.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Failed to download skipped rows.');
    }
  }

  function toggleTag(tagId: string) {
    const current = audience.tagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, tagIds: updated });
  }

  function toggleGroup(groupId: string) {
    const current = audience.groupIds ?? [];
    const updated = current.includes(groupId)
      ? current.filter((id) => id !== groupId)
      : [...current, groupId];
    onUpdate({ ...audience, groupIds: updated });
  }

  function toggleExcludeTag(tagId: string) {
    const current = audience.excludeTagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, excludeTagIds: updated });
  }

  function updateCustomField(patch: Partial<CustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onUpdate({ ...audience, customField: { ...prev, ...patch } });
  }

  // A CSV audience isn't ready until its whole-file review is done and
  // inside the plan's limits — "Next" blocks exactly what the send
  // would have to refuse later.
  const csvReady =
    audience.type !== 'csv' ||
    (!!audience.csvUploadId && !!review && review.planBlock === null && review.rowsToSend > 0);

  // A groups audience with no resolvable members (all picked groups are
  // empty, or every member lands on an exclude tag) sends nothing —
  // block "Next" here instead of failing at send time.
  const groupsEmpty =
    audience.type === 'groups' &&
    !!audience.groupIds &&
    audience.groupIds.length > 0 &&
    !loadingCount &&
    estimatedCount === 0;

  const isValid =
    csvReady &&
    (audience.type === 'all' ||
      (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) ||
      (audience.type === 'groups' &&
        audience.groupIds &&
        audience.groupIds.length > 0 &&
        !groupsEmpty) ||
      (audience.type === 'custom_field' &&
        !!audience.customField?.fieldId &&
        audience.customField.value.length > 0) ||
      (audience.type === 'csv' && Boolean(audience.csvUploadId)));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('selectAudience.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('selectAudience.subtitle')}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {audienceOptions.map((option: { type: AudienceType; label: string; description: string; icon: typeof Users }) => {
          const isSelected = audience.type === option.type;
          const Icon = option.icon;
          return (
            <button
              key={option.type}
              onClick={() =>
                onUpdate({
                  ...audience,
                  type: option.type,
                  // Wipe shape fields from other types to avoid stale
                  // config leaking across selections.
                  tagIds: option.type === 'tags' ? audience.tagIds : undefined,
                  groupIds:
                    option.type === 'groups' ? audience.groupIds : undefined,
                  customField:
                    option.type === 'custom_field'
                      ? audience.customField
                      : undefined,
                  csvContacts:
                    option.type === 'csv' ? audience.csvContacts : undefined,
                  csvRows:
                    option.type === 'csv' ? audience.csvRows : undefined,
                  csvFileName:
                    option.type === 'csv' ? audience.csvFileName : undefined,
                  csvUploadId:
                    option.type === 'csv' ? audience.csvUploadId : undefined,
                  csvHeaders:
                    option.type === 'csv' ? audience.csvHeaders : undefined,
                  csvHeaderWarnings:
                    option.type === 'csv' ? audience.csvHeaderWarnings : undefined,
                  csvValidRowCount:
                    option.type === 'csv' ? audience.csvValidRowCount : undefined,
                  csvTotalRowCount:
                    option.type === 'csv' ? audience.csvTotalRowCount : undefined,
                  csvPreviewRows:
                    option.type === 'csv' ? audience.csvPreviewRows : undefined,
                  mixedGroupIds:
                    option.type === 'csv' ? audience.mixedGroupIds : undefined,
                })
              }
              className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                isSelected
                  ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                  : 'border-border bg-card/50 hover:border-border'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  isSelected
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">{option.label}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {option.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {audience.type === 'tags' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">{t('selectAudience.selectTags')}</p>
          {loadingTags ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noTagsFound')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {tags.map((tag) => {
                const isSelected = audience.tagIds?.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    onClick={() => toggleTag(tag.id)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                      isSelected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:border-border'
                    }`}
                  >
                    <span
                      className="mr-1.5 h-2 w-2 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {audience.type === 'groups' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">{t('selectAudience.selectGroups')}</p>
          {loadingGroups ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : groups.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noGroupsFound')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {groups.map((group) => {
                const isSelected = audience.groupIds?.includes(group.id);
                return (
                  <button
                    key={group.id}
                    onClick={() => toggleGroup(group.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                      isSelected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:border-border'
                    }`}
                  >
                    <FolderClosed className="h-3 w-3" />
                    {group.name}
                    <span className="tabular-nums opacity-70">
                      ({(group.member_count ?? 0).toLocaleString()})
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {groupsEmpty && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <p className="text-xs text-amber-300">
                {t('selectAudience.groupsEmptyWarning')}
              </p>
            </div>
          )}
        </div>
      )}

      {audience.type === 'custom_field' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <p className="text-sm font-medium text-foreground">{t('selectAudience.method.customField')}</p>
          {loadingFields ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : customFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.errorLoadFields')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_140px_minmax(0,1fr)]">
              <select
                value={audience.customField?.fieldId ?? ''}
                onChange={(e) => updateCustomField({ fieldId: e.target.value })}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                <option value="">{t('selectAudience.selectField')}</option>
                {customFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.field_name}
                  </option>
                ))}
              </select>
              <select
                value={audience.customField?.operator ?? 'is'}
                onChange={(e) =>
                  updateCustomField({
                    operator: e.target.value as CustomFieldOperator,
                  })
                }
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {OPERATOR_OPTIONS.map((op: { value: CustomFieldOperator; label: string }) => (
                  <option key={op.value} value={op.value}>
                    {op.label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={audience.customField?.value ?? ''}
                onChange={(e) => updateCustomField({ value: e.target.value })}
                placeholder={t('selectAudience.valuePlaceholder')}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </div>
          )}
        </div>
      )}

      {audience.type === 'csv' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('selectAudience.uploadCsv')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('selectAudience.csvFormatDesc')}
            </p>
          </div>

          <button
            type="button"
            disabled={uploadingCsv}
            onClick={() => csvInputRef.current?.click()}
            className="group flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-6 text-center transition-colors hover:border-primary/40 hover:bg-muted/70 disabled:opacity-60"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
              {uploadingCsv ? (
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
              ) : csvFileName ? (
                <FileText className="h-5 w-5" />
              ) : (
                <Upload className="h-5 w-5" />
              )}
            </div>
            <p className="text-sm text-foreground">
              {uploadingCsv
                ? 'Uploading & staging CSV…'
                : csvFileName ?? t('selectAudience.uploadCsv')}
            </p>
            {csvCount > 0 && !uploadingCsv && (
              <p className="text-xs text-primary">
                {t('selectAudience.csvContactsFound', { count: csvCount })}
                {' · Click to replace file'}
              </p>
            )}
          </button>

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={handleCsvChange}
            className="hidden"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            {audience.csvUploadId ? (
              <button
                type="button"
                disabled={removingCsv || uploadingCsv}
                onClick={() => void handleRemoveCsv()}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-red-400 hover:underline disabled:opacity-50"
              >
                {removingCsv ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                Remove file
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={downloadSampleCsv}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
            >
              <Download className="h-3.5 w-3.5" />
              {t('selectAudience.downloadSampleCsv')}
            </button>
          </div>

          {audience.csvHeaderWarnings && audience.csvHeaderWarnings.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300 space-y-1">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Header adjustments applied
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {audience.csvHeaderWarnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Whole-file review — every valid row sends, repeats included. */}
          {audience.csvUploadId && (
            <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
              {review ? (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewTotal')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.totalRows.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewValid')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.validRows.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewUnique')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.uniqueNumbers.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewRepeated')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.repeatedRows.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewNewContacts')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.newContacts.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewExistingContacts')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.existingContacts.toLocaleString()}
                    </span>
                  </p>
                  {review.excludedRows > 0 && (
                    <p className="text-muted-foreground">
                      {t('selectAudience.csvReviewExcluded')}
                      <span className="ml-1 font-medium text-red-400">
                        {review.excludedRows.toLocaleString()}
                      </span>
                    </p>
                  )}
                  <p className="text-muted-foreground">
                    {t('selectAudience.csvReviewSkipped')}
                    <span className="ml-1 font-medium text-foreground">
                      {review.invalidRows.toLocaleString()}
                    </span>
                  </p>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span className="text-xs text-muted-foreground">
                    {t('selectAudience.csvReviewCalculating')}
                  </span>
                </div>
              )}

              <p className="text-xs text-muted-foreground">
                {t('selectAudience.csvReviewEveryRow')}
              </p>

              {audience.csvHeaders && audience.csvHeaders.length > 0 && (
                <div className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Detected columns:</span>{' '}
                  {audience.csvHeaders.map((h) => h.label).join(', ')}
                </div>
              )}

              {review && review.invalidRows > 0 && (
                <button
                  type="button"
                  onClick={() => void downloadSkippedCsv()}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('selectAudience.csvReviewDownloadSkipped')}
                </button>
              )}

              {review?.planBlock && (
                <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  <div className="space-y-2">
                    <p className="text-xs text-red-300">
                      {t('selectAudience.csvReviewPlanBlock', {
                        count:
                          review.planBlock === 'contacts'
                            ? review.newContacts
                            : review.rowsToSend,
                        remaining: remaining(review.planBlock),
                      })}
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openUpgrade({ intent: 'upgrade', feature: review.planBlock ?? undefined })
                      }
                    >
                      {t('selectAudience.csvReviewUpgrade')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Exclude list — applies regardless of audience type */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex items-center gap-2">
          <X className="h-4 w-4 text-red-400" />
          <p className="text-sm font-medium text-foreground">
            {t('selectAudience.excludeTags')}
          </p>
        </div>
        {tags.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('selectAudience.noTagsFound')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => {
              const isExcluded = audience.excludeTagIds?.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  onClick={() => toggleExcludeTag(tag.id)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                    isExcluded
                      ? 'border-red-500/30 bg-red-500/10 text-red-300'
                      : 'border-border bg-muted text-muted-foreground hover:border-border'
                  }`}
                >
                  <span
                    className="mr-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Audience Summary */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <p className="mb-2 text-sm font-medium text-foreground">{t('selectAudience.audienceSummary')}</p>
        {loadingCount ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">{t('selectAudience.calculating')}</span>
          </div>
        ) : estimatedCount !== null ? (
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            <span className="text-sm text-foreground">
              {estimatedCount.toLocaleString()}
            </span>
            <span className="text-xs text-muted-foreground">estimated recipients</span>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Select an audience type to see the estimate.
          </p>
        )}
      </div>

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
          disabled={!isValid}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
