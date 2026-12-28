'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { resolveGroupContactIds } from '@/lib/contacts/group-api';
import type { VariableMapping } from '@/lib/broadcast-csv-variables';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  Download,
  Loader2,
  Save,
  Send,
  Users,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  getLocalTimeZone,
  getTimeZoneOptions,
  hasScheduleLead,
  ScheduleTimeError,
  utcToZonedParts,
  zonedTimeToUtc,
} from '@/lib/whatsapp/schedule-time';

interface AudienceConfig {
  type: string;
  tagIds?: string[];
  /** Groups audience — de-duped member count resolves the reach. */
  groupIds?: string[];
  csvContacts?: { phone: string; name?: string }[];
  csvRows?: { key: string }[];
  csvUploadId?: string;
  csvValidRowCount?: number;
  mixedGroupIds?: string[];
  excludeTagIds?: string[];
}

interface CsvReviewResponse {
  totalRows: number;
  validPhoneRows: number;
  invalidPhoneRows: number;
  excludedRows: number;
  csvReadyCount: number;
  nonCsvRecipientCount: number;
  nonCsvReadyCount: number;
  readyCount: number;
  skippedCount: number;
  skippedPreview: Array<{
    row: number;
    phone: string;
    source: 'csv' | 'contact';
    variable: string;
    reason: string;
  }>;
  skippedTruncated: boolean;
  missingColumns: Array<{ scopeKey: string; columnKey: string }>;
  planBlock: { resource: 'contacts' | 'bulk_messages'; needed: number; remaining: number } | null;
}

type SendMode = 'now' | 'schedule';

const DELAY_PRESETS_MS = [0, 2000, 3000, 5000, 7000, 10000] as const;

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  sendDelayMs: number;
  onDelayChange: (ms: number) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  onSend: () => void;
  onSchedule: (scheduledAtIso: string, timezone: string) => void;
  onSaveDraft?: () => void;
  onBack: () => void;
  isProcessing: boolean;
  progress: number;
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  sendDelayMs,
  onDelayChange,
  template,
  audience,
  variables,
  onSend,
  onSchedule,
  onSaveDraft,
  onBack,
  isProcessing,
  progress,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [showConfirm, setShowConfirm] = useState(false);
  const [showScheduleConfirm, setShowScheduleConfirm] = useState(false);
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  const [loadingReach, setLoadingReach] = useState(true);
  const [csvReview, setCsvReview] = useState<CsvReviewResponse | null>(null);
  const [csvReviewError, setCsvReviewError] = useState<string | null>(null);
  const [downloadingSkipped, setDownloadingSkipped] = useState(false);

  const zones = useMemo(() => getTimeZoneOptions(), []);
  const [mode, setMode] = useState<SendMode>('now');
  const [dateStr, setDateStr] = useState('');
  const [timeStr, setTimeStr] = useState('');
  const [timezone, setTimezone] = useState(() => getLocalTimeZone());

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (mode !== 'schedule') return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(id);
  }, [mode]);

  const schedule = useMemo<{ iso: string | null; error: string | null }>(() => {
    if (!dateStr || !timeStr) {
      return { iso: null, error: null };
    }
    try {
      const when = zonedTimeToUtc(dateStr, timeStr, timezone);
      if (!hasScheduleLead(when, new Date(nowMs))) {
        return { iso: null, error: t('scheduleSend.pastError') };
      }
      return { iso: when.toISOString(), error: null };
    } catch (err) {
      return {
        iso: null,
        error: err instanceof ScheduleTimeError ? err.message : t('scheduleSend.invalidError'),
      };
    }
  }, [dateStr, timeStr, timezone, t, nowMs]);

  const minDate = utcToZonedParts(new Date(nowMs), timezone).date;

  const isStagedCsv = audience.type === 'csv' && Boolean(audience.csvUploadId);

  // Server-side DB review for staged CSV uploads (validates mapped column keys
  // and computes exact ready / skipped counts without pulling 50k rows).
  useEffect(() => {
    if (!isStagedCsv || !audience.csvUploadId) {
      setCsvReview(null);
      setCsvReviewError(null);
      return;
    }

    let cancelled = false;
    setLoadingReach(true);
    setCsvReviewError(null);

    (async () => {
      try {
        const res = await fetch(
          `/api/whatsapp/broadcast/csv-uploads/${audience.csvUploadId}/review`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              templateId: template.id,
              templateName: template.name,
              templateLanguage: template.language,
              variables,
              excludeTagIds: audience.excludeTagIds ?? [],
              mixedGroupIds: audience.mixedGroupIds ?? [],
            }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setCsvReviewError(data?.error || `Failed to review CSV (HTTP ${res.status})`);
          setCsvReview(null);
          setEstimatedReach(0);
          return;
        }
        const review = data as CsvReviewResponse;
        setCsvReview(review);
        setEstimatedReach(review.readyCount);
      } catch (err) {
        if (!cancelled) {
          setCsvReviewError(err instanceof Error ? err.message : 'Failed to review CSV');
          setCsvReview(null);
          setEstimatedReach(0);
        }
      } finally {
        if (!cancelled) setLoadingReach(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isStagedCsv,
    audience.csvUploadId,
    audience.excludeTagIds,
    audience.mixedGroupIds,
    template.id,
    template.name,
    template.language,
    variables,
  ]);

  // Existing non-CSV reach calculation (unchanged).
  useEffect(() => {
    if (isStagedCsv) return;
    async function calculateReach() {
      setLoadingReach(true);
      try {
        const supabase = createClient();

        if (audience.type === 'all') {
          const { count } = await supabase
            .from('contacts')
            .select('*', { count: 'exact', head: true });
          setEstimatedReach(count ?? 0);
        } else if (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) {
          const { data: contactTags } = await supabase
            .from('contact_tags')
            .select('contact_id')
            .in('tag_id', audience.tagIds);

          const uniqueIds = new Set((contactTags ?? []).map((ct) => ct.contact_id));
          setEstimatedReach(uniqueIds.size);
        } else if (audience.type === 'groups' && audience.groupIds && audience.groupIds.length > 0) {
          const memberIds = await resolveGroupContactIds(supabase, audience.groupIds);
          setEstimatedReach(memberIds.length);
        } else if (audience.type === 'csv' && audience.csvContacts) {
          setEstimatedReach(audience.csvRows?.length ?? audience.csvContacts.length);
        } else {
          setEstimatedReach(0);
        }
      } finally {
        setLoadingReach(false);
      }
    }

    calculateReach();
  }, [isStagedCsv, audience]);

  async function handleDownloadSkipped() {
    if (!audience.csvUploadId) return;
    setDownloadingSkipped(true);
    try {
      const res = await fetch(
        `/api/whatsapp/broadcast/csv-uploads/${audience.csvUploadId}/skipped`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            templateId: template.id,
            templateName: template.name,
            templateLanguage: template.language,
            variables,
            excludeTagIds: audience.excludeTagIds ?? [],
            mixedGroupIds: audience.mixedGroupIds ?? [],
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
      const a = document.createElement('a');
      a.href = url;
      a.download = 'skipped-rows.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      setDownloadingSkipped(false);
    }
  }

  const csvBlocked =
    isStagedCsv &&
    (loadingReach ||
      Boolean(csvReviewError) ||
      !csvReview ||
      csvReview.missingColumns.length > 0 ||
      csvReview.planBlock !== null ||
      csvReview.readyCount === 0);

  const canSendNow = Boolean(name.trim() && !isProcessing && !csvBlocked);
  const canSchedule = Boolean(name.trim() && schedule.iso && !isProcessing && !csvBlocked);

  const audienceLabel =
    audience.type === 'all'
      ? t('scheduleSend.audienceAll')
      : audience.type === 'tags'
        ? t('scheduleSend.audienceTags')
        : audience.type === 'groups'
          ? t('scheduleSend.audienceGroups')
          : audience.type === 'csv'
            ? audience.mixedGroupIds?.length
              ? 'CSV + Contact groups'
              : t('scheduleSend.audienceCsv')
            : t('scheduleSend.audienceField');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('scheduleSend.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('scheduleSend.subtitle')}
        </p>
      </div>

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Summary Card */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {loadingReach ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
        </div>
      </div>

      {/* DB-computed CSV Review Breakdown */}
      {isStagedCsv && (
        <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">CSV Review</p>
            {csvReview && csvReview.skippedCount > 0 && (
              <button
                type="button"
                disabled={downloadingSkipped}
                onClick={() => void handleDownloadSkipped()}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline disabled:opacity-50"
              >
                {downloadingSkipped ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Download skipped rows ({csvReview.skippedCount.toLocaleString()})
              </button>
            )}
          </div>

          {loadingReach ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              Computing exact ready and skipped counts in database…
            </div>
          ) : csvReviewError ? (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{csvReviewError}</span>
            </div>
          ) : csvReview ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div>
                  <p className="text-muted-foreground">Total CSV rows</p>
                  <p className="text-sm font-semibold tabular-nums text-foreground">
                    {csvReview.totalRows.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Rows ready</p>
                  <p className="text-sm font-semibold tabular-nums text-emerald-400">
                    {csvReview.readyCount.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Skipped</p>
                  <p className="text-sm font-semibold tabular-nums text-amber-400">
                    {csvReview.skippedCount.toLocaleString()}
                  </p>
                </div>
                {csvReview.nonCsvRecipientCount > 0 && (
                  <div>
                    <p className="text-muted-foreground">Group (non-CSV)</p>
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {csvReview.nonCsvReadyCount.toLocaleString()} / {csvReview.nonCsvRecipientCount.toLocaleString()}
                    </p>
                  </div>
                )}
              </div>

              {csvReview.missingColumns.length > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    Column not found in the current file:{' '}
                    {csvReview.missingColumns.map((m) => m.columnKey || m.scopeKey).join(', ')}.
                    Go back to Personalize to re-select.
                  </span>
                </div>
              )}

              {csvReview.planBlock && (
                <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    This batch requires {csvReview.planBlock.needed.toLocaleString()} {csvReview.planBlock.resource === 'contacts' ? 'new contact(s)' : 'message(s)'}, but your plan has {csvReview.planBlock.remaining.toLocaleString()} remaining.
                  </span>
                </div>
              )}

              {csvReview.skippedPreview.length > 0 && (
                <div className="max-h-40 overflow-auto rounded-lg border border-border bg-muted/30">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-muted text-muted-foreground">
                      <tr>
                        <th className="px-2.5 py-1.5 font-medium">Row</th>
                        <th className="px-2.5 py-1.5 font-medium">Phone</th>
                        <th className="px-2.5 py-1.5 font-medium">Variable</th>
                        <th className="px-2.5 py-1.5 font-medium">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {csvReview.skippedPreview.slice(0, 10).map((s, i) => (
                        <tr key={`${s.source}-${s.row}-${s.phone}-${i}`}>
                          <td className="px-2.5 py-1.5 tabular-nums">
                            {s.row > 0 ? s.row : 'Group'}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono">{s.phone}</td>
                          <td className="px-2.5 py-1.5">{s.variable}</td>
                          <td className="px-2.5 py-1.5 text-amber-300">{s.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {csvReview.skippedCount > 10 && (
                    <p className="px-2.5 py-1.5 text-[11px] text-muted-foreground">
                      Showing first 10 of {csvReview.skippedCount.toLocaleString()} skipped rows. Download CSV for full list.
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Send mode: now vs schedule. */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">
          {t('scheduleSend.when')}
        </label>
        <div className="inline-flex rounded-lg border border-border bg-muted p-0.5">
          {(['now', 'schedule'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              disabled={isProcessing}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
                mode === m
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {m === 'now' ? t('scheduleSend.modeNow') : t('scheduleSend.modeSchedule')}
            </button>
          ))}
        </div>
      </div>

      {/* Scheduling fields — only in schedule mode. */}
      {mode === 'schedule' && (
        <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">
              {t('scheduleSend.scheduleFor')}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                {t('scheduleSend.date')}
              </label>
              <Input
                type="date"
                value={dateStr}
                min={minDate}
                onChange={(e) => setDateStr(e.target.value)}
                className="border-border bg-muted text-foreground"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">
                {t('scheduleSend.time')}
              </label>
              <Input
                type="time"
                value={timeStr}
                onChange={(e) => setTimeStr(e.target.value)}
                className="border-border bg-muted text-foreground"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              {t('scheduleSend.timezone')}
            </label>
            <select
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-muted px-3 text-sm text-foreground"
            >
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </div>
          {schedule.error && (
            <p className="text-xs text-red-400">{schedule.error}</p>
          )}
        </div>
      )}

      {/* Per-recipient pacing */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">
          {t('scheduleSend.delayLabel')}
        </label>
        <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-muted p-0.5">
          {DELAY_PRESETS_MS.map((ms) => (
            <button
              key={ms}
              type="button"
              onClick={() => onDelayChange(ms)}
              disabled={isProcessing}
              className={`rounded-md px-3 py-1.5 text-sm font-medium tabular-nums transition-colors disabled:opacity-50 ${
                sendDelayMs === ms
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {ms / 1000}s
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground">
          {t('scheduleSend.delayHint')}
        </p>
      </div>

      {/* Processing overlay */}
      {isProcessing && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <p className="text-sm font-medium text-foreground">{t('scheduleSend.sending')}</p>
            </div>
            <span className="text-xs font-medium text-primary">{progress}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-muted">
            <div
              className="h-1.5 rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex items-center gap-2">
          {onSaveDraft && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          {mode === 'now' ? (
            <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
              <DialogTrigger
                render={
                  <Button
                    disabled={!canSendNow}
                    className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  />
                }
              >
                <Send className="h-4 w-4" />
                {t('scheduleSend.sendNow')}
              </DialogTrigger>
              <DialogContent className="border-border bg-popover sm:max-w-md">
                <DialogHeader>
                  <DialogTitle className="text-popover-foreground">{t('scheduleSend.confirmTitle')}</DialogTitle>
                  <DialogDescription className="text-muted-foreground">
                    {t.rich('scheduleSend.confirmDesc', {
                      count: estimatedReach,
                      template: template.name,
                      b: (chunks) => (
                        <span className="font-medium text-popover-foreground">{chunks}</span>
                      ),
                    })}
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setShowConfirm(false)}
                    className="border-border text-muted-foreground"
                  >
                    {t('cancel')}
                  </Button>
                  <Button
                    onClick={() => {
                      setShowConfirm(false);
                      onSend();
                    }}
                    className="bg-primary text-primary-foreground hover:bg-primary/90"
                  >
                    <Send className="h-4 w-4" />
                    {t('scheduleSend.sendNow')}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          ) : (
            <Dialog open={showScheduleConfirm} onOpenChange={setShowScheduleConfirm}>
              <DialogTrigger
                render={
                  <Button
                    disabled={!canSchedule}
                    className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  />
                }
              >
                <CalendarClock className="h-4 w-4" />
                {t('scheduleSend.scheduleButton')}
              </DialogTrigger>
              <DialogContent className="border-border bg-popover sm:max-w-md">
                <DialogHeader>
                  <DialogTitle className="text-popover-foreground">
                    {t('scheduleSend.scheduleConfirmTitle')}
                  </DialogTitle>
                  <DialogDescription className="text-muted-foreground">
                    {t.rich('scheduleSend.scheduleConfirmDesc', {
                      count: estimatedReach,
                      when: schedule.iso
                        ? new Intl.DateTimeFormat(undefined, {
                            dateStyle: 'medium',
                            timeStyle: 'short',
                            timeZone: timezone,
                          }).format(new Date(schedule.iso))
                        : '',
                      b: (chunks) => (
                        <span className="font-medium text-popover-foreground">{chunks}</span>
                      ),
                    })}
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setShowScheduleConfirm(false)}
                    className="border-border text-muted-foreground"
                  >
                    {t('cancel')}
                  </Button>
                  <Button
                    onClick={() => {
                      if (!schedule.iso) return;
                      setShowScheduleConfirm(false);
                      onSchedule(schedule.iso, timezone);
                    }}
                    disabled={!schedule.iso}
                    className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  >
                    <CalendarClock className="h-4 w-4" />
                    {t('scheduleSend.scheduleButton')}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </div>
      </div>
    </div>
  );
}
