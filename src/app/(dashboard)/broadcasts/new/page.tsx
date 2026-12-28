'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { toast } from 'sonner';
import { MessageTemplate } from '@/types';
import { Step1ChooseTemplate } from '@/components/broadcasts/step1-choose-template';
import { Step2SelectAudience } from '@/components/broadcasts/step2-select-audience';
import { Step3Personalize } from '@/components/broadcasts/step3-personalize';
import { Step4ScheduleSend } from '@/components/broadcasts/step4-schedule-send';
import { useBroadcastSending } from '@/hooks/use-broadcast-sending';
import type { BroadcastCsvRow } from '@/lib/broadcast-csv';
import type {
  BroadcastCsvHeader,
  VariableMapping,
} from '@/lib/broadcast-csv-variables';
import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';

const steps = [
  { label: 'template', key: 'template' },
  { label: 'audience', key: 'audience' },
  { label: 'personalize', key: 'personalize' },
  { label: 'send', key: 'send' },
] as const;

export default function NewBroadcastPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-3xl space-y-8 py-12" aria-busy="true" />
      }
    >
      <NewBroadcastWizard />
    </Suspense>
  );
}

function NewBroadcastWizard() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.new');
  const searchParams = useSearchParams();
  const { accountId } = useAuth();
  const { createAndSendBroadcast, scheduleBroadcast, isProcessing, progress } =
    useBroadcastSending();

  const initialGroupIds = useMemo(() => {
    const raw = searchParams.get('groupIds');
    if (!raw) return [] as string[];
    return raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
  }, [searchParams]);

  const draftIdParam = searchParams.get('draftId');

  const [currentStep, setCurrentStep] = useState(0);
  const [template, setTemplate] = useState<MessageTemplate | null>(null);
  const [audience, setAudience] = useState<{
    type: 'all' | 'tags' | 'groups' | 'custom_field' | 'csv';
    tagIds?: string[];
    groupIds?: string[];
    customField?: {
      fieldId: string;
      operator: 'is' | 'is_not' | 'contains';
      value: string;
    };
    csvContacts?: { phone: string; name?: string }[];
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
  }>(
    initialGroupIds.length > 0
      ? { type: 'groups', groupIds: initialGroupIds }
      : { type: 'all' },
  );
  const [variables, setVariables] = useState<Record<string, VariableMapping>>({});
  const [headerMediaUrl, setHeaderMediaUrl] = useState('');
  const [name, setName] = useState('');
  const [sendDelayMs, setSendDelayMs] = useState(0);
  const [creatingStaged, setCreatingStaged] = useState(false);

  // Reopen a saved draft (restores template, variables, staged CSV upload & headers).
  useEffect(() => {
    if (!draftIdParam || !accountId) return;
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data: draft } = await supabase
        .from('broadcasts')
        .select('*')
        .eq('id', draftIdParam)
        .eq('account_id', accountId)
        .eq('status', 'draft')
        .maybeSingle();
      if (!draft || cancelled) return;

      setName(draft.name ?? '');
      if (draft.header_media_url) setHeaderMediaUrl(draft.header_media_url);
      if (typeof draft.send_delay_ms === 'number') setSendDelayMs(draft.send_delay_ms);
      if (draft.template_variables && typeof draft.template_variables === 'object') {
        setVariables(draft.template_variables as Record<string, VariableMapping>);
      }

      const { data: cfg } = await supabase
        .from('whatsapp_config')
        .select('waba_id')
        .eq('account_id', accountId)
        .maybeSingle();
      const wabaId = (cfg as { waba_id?: string | null } | null)?.waba_id ?? null;
      if (wabaId) {
        const { data: tpl } = await supabase
          .from('message_templates')
          .select('*')
          .eq('account_id', accountId)
          .eq('waba_id', wabaId)
          .is('removed_at', null)
          .eq('name', draft.template_name)
          .limit(1)
          .maybeSingle();
        if (tpl && !cancelled) setTemplate(tpl as MessageTemplate);
      }

      const af = (draft.audience_filter ?? {}) as Record<string, unknown>;
      const type =
        af.type === 'tags' ||
        af.type === 'groups' ||
        af.type === 'custom_field' ||
        af.type === 'csv'
          ? af.type
          : 'all';

      if (type === 'csv' && typeof af.csvUploadId === 'string') {
        const res = await fetch(
          `/api/whatsapp/broadcast/csv-uploads/${af.csvUploadId}?offset=0&limit=25&stats=1`,
        );
        if (res.ok && !cancelled) {
          const staged = await res.json();
          setAudience({
            type: 'csv',
            csvUploadId: staged.uploadId,
            csvFileName: staged.fileName,
            csvHeaders: staged.headers ?? [],
            csvHeaderWarnings: staged.headerWarnings ?? [],
            csvValidRowCount: staged.validRowCount ?? staged.stats?.validRows ?? 0,
            csvTotalRowCount: staged.rowCount ?? staged.stats?.totalRows ?? 0,
            csvPreviewRows: staged.previewRows ?? [],
            mixedGroupIds: Array.isArray(af.mixedGroupIds)
              ? (af.mixedGroupIds as string[])
              : undefined,
            excludeTagIds: Array.isArray(af.excludeTagIds)
              ? (af.excludeTagIds as string[])
              : undefined,
          });
          return;
        }
      }

      if (!cancelled) {
        setAudience({
          type,
          tagIds: Array.isArray(af.tagIds) ? (af.tagIds as string[]) : undefined,
          groupIds: Array.isArray(af.groupIds) ? (af.groupIds as string[]) : undefined,
          mixedGroupIds: Array.isArray(af.mixedGroupIds)
            ? (af.mixedGroupIds as string[])
            : undefined,
          excludeTagIds: Array.isArray(af.excludeTagIds)
            ? (af.excludeTagIds as string[])
            : undefined,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draftIdParam, accountId]);

  async function createFromStagedCsv(
    mode: 'now' | 'schedule',
    scheduledAtIso?: string,
    timezone?: string,
  ): Promise<string> {
    if (!template || !audience.csvUploadId) {
      throw new Error('Missing template or staged CSV upload.');
    }
    setCreatingStaged(true);
    try {
      const res = await fetch(
        `/api/whatsapp/broadcast/csv-uploads/${audience.csvUploadId}/create`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            mode,
            templateId: template.id,
            templateName: template.name,
            templateLanguage: template.language,
            variables,
            header_media_url: headerMediaUrl.trim() || null,
            send_delay_ms: sendDelayMs,
            excludeTagIds: audience.excludeTagIds ?? [],
            mixedGroupIds: audience.mixedGroupIds ?? [],
            ...(mode === 'schedule'
              ? { scheduled_at: scheduledAtIso, timezone }
              : {}),
          }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Broadcast failed (HTTP ${res.status})`);
      }
      return data.broadcast_id as string;
    } finally {
      setCreatingStaged(false);
    }
  }

  async function handleSend() {
    if (!template) return;

    try {
      if (audience.type === 'csv' && audience.csvUploadId) {
        const broadcastId = await createFromStagedCsv('now');
        router.push(`/broadcasts/${broadcastId}?autostart=1`);
        return;
      }

      const broadcastId = await createAndSendBroadcast({
        name,
        template,
        audience: {
          type: audience.type,
          tagIds: audience.tagIds,
          groupIds: audience.groupIds,
          customField: audience.customField,
          csvContacts: audience.csvContacts,
          csvRows: audience.csvRows,
          csvFileName: audience.csvFileName,
          excludeTagIds: audience.excludeTagIds,
        },
        variables,
        headerMediaUrl,
        sendDelayMs,
      });
      router.push(`/broadcasts/${broadcastId}?autostart=1`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Broadcast failed';
      console.error('Broadcast failed:', err);
      toast.error(message);
    }
  }

  async function handleSchedule(scheduledAtIso: string, timezone: string) {
    if (!template) return;

    try {
      if (audience.type === 'csv' && audience.csvUploadId) {
        const broadcastId = await createFromStagedCsv(
          'schedule',
          scheduledAtIso,
          timezone,
        );
        toast.success(t('toastScheduled'));
        router.push(`/broadcasts/${broadcastId}`);
        return;
      }

      const broadcastId = await scheduleBroadcast(
        {
          name,
          template,
          audience: {
            type: audience.type,
            tagIds: audience.tagIds,
            groupIds: audience.groupIds,
            customField: audience.customField,
            csvContacts: audience.csvContacts,
            csvRows: audience.csvRows,
            csvFileName: audience.csvFileName,
            excludeTagIds: audience.excludeTagIds,
          },
          variables,
          headerMediaUrl,
          sendDelayMs,
        },
        scheduledAtIso,
        timezone,
      );
      toast.success(t('toastScheduled'));
      router.push(`/broadcasts/${broadcastId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Scheduling failed';
      console.error('Scheduling failed:', err);
      toast.error(message);
    }
  }

  async function handleSaveDraft() {
    if (!template || !name.trim()) {
      toast.error(t('toastGiveName'));
      return;
    }
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      toast.error(t('toastNotSignedIn'));
      return;
    }
    if (!accountId) {
      toast.error(t('toastNotLinked'));
      return;
    }

    const { data: inserted, error } = await supabase
      .from('broadcasts')
      .insert({
        user_id: user.id,
        account_id: accountId,
        name: name.trim(),
        template_name: template.name,
        template_language: template.language ?? 'en_US',
        template_variables: variables,
        header_media_url: headerMediaUrl.trim() || null,
        send_delay_ms: sendDelayMs,
        audience_filter: {
          type: audience.type,
          tagIds: audience.tagIds,
          groupIds: audience.groupIds,
          excludeTagIds: audience.excludeTagIds,
          ...(audience.type === 'csv' && audience.csvUploadId
            ? {
                csvUploadId: audience.csvUploadId,
                csvFileName: audience.csvFileName,
                mixedGroupIds: audience.mixedGroupIds,
              }
            : {}),
        },
        status: 'draft',
        total_recipients: 0,
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        failed_count: 0,
      })
      .select('id')
      .single();

    if (error) {
      toast.error(t('toastFailedDraft', { error: error.message }));
      return;
    }

    // Link staged upload to draft so it is preserved across reloads.
    if (audience.type === 'csv' && audience.csvUploadId && inserted?.id) {
      await supabase
        .from('broadcast_csv_uploads')
        .update({ broadcast_id: inserted.id, updated_at: new Date().toISOString() })
        .eq('id', audience.csvUploadId)
        .eq('account_id', accountId);
    }

    toast.success(t('toastDraftSaved'));
    router.push('/broadcasts');
  }

  const busy = isProcessing || creatingStaged;

  return (
    <div
      className={
        currentStep === 0
          ? 'mx-auto w-full max-w-5xl space-y-8'
          : 'mx-auto max-w-3xl space-y-8'
      }
    >
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('subtitle')}
        </p>
      </div>

      {/* Step Indicator */}
      <div className="flex items-center justify-between">
        {steps.map((step, index) => {
          const isActive = index === currentStep;
          const isCompleted = index < currentStep;

          return (
            <div key={step.key} className="flex flex-1 items-center">
              <div className="flex items-center gap-2">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-all ${
                    isCompleted
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'border-2 border-primary bg-primary/10 text-primary'
                        : 'border border-border bg-muted text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="h-4 w-4" /> : index + 1}
                </div>
                <span
                  className={`hidden text-sm font-medium sm:block ${
                    isActive
                      ? 'text-foreground'
                      : isCompleted
                        ? 'text-primary'
                        : 'text-muted-foreground'
                  }`}
                >
                  {t(`steps.${step.label}`)}
                </span>
              </div>
              {index < steps.length - 1 && (
                <div
                  className={`mx-3 h-px flex-1 ${
                    index < currentStep ? 'bg-primary' : 'bg-muted'
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Step Content */}
      <div className="relative min-h-[400px]">
        <div
          className="transition-all duration-300 ease-in-out"
          style={{
            opacity: busy ? 0.6 : 1,
            pointerEvents: busy ? 'none' : 'auto',
          }}
        >
          {currentStep === 0 && (
            <Step1ChooseTemplate
              selectedTemplate={template}
              onSelect={setTemplate}
              onNext={() => setCurrentStep(1)}
              onBack={() => router.push('/broadcasts')}
              audienceCsvContacts={audience.csvContacts}
              csvUploadId={audience.csvUploadId}
              csvValidRowCount={audience.csvValidRowCount}
              csvPreviewRows={audience.csvPreviewRows}
              variables={variables}
            />
          )}
          {currentStep === 1 && (
            <Step2SelectAudience
              audience={audience}
              onUpdate={setAudience}
              onNext={() => setCurrentStep(2)}
              onBack={() => setCurrentStep(0)}
            />
          )}
          {currentStep === 2 && template && (
            <Step3Personalize
              template={template}
              variables={variables}
              onUpdate={setVariables}
              headerMediaUrl={headerMediaUrl}
              onHeaderMediaUrlChange={setHeaderMediaUrl}
              csvUploadId={audience.csvUploadId}
              csvHeaders={audience.csvHeaders}
              csvValidRowCount={audience.csvValidRowCount}
              csvPreviewRows={audience.csvPreviewRows}
              mixedGroupIds={audience.mixedGroupIds}
              excludeTagIds={audience.excludeTagIds}
              onNext={() => setCurrentStep(3)}
              onBack={() => setCurrentStep(1)}
            />
          )}
          {currentStep === 3 && template && (
            <Step4ScheduleSend
              name={name}
              onNameChange={setName}
              sendDelayMs={sendDelayMs}
              onDelayChange={setSendDelayMs}
              template={template}
              audience={audience}
              variables={variables}
              onSend={handleSend}
              onSchedule={handleSchedule}
              onSaveDraft={handleSaveDraft}
              onBack={() => setCurrentStep(2)}
              isProcessing={busy}
              progress={creatingStaged ? 50 : progress}
            />
          )}
        </div>
      </div>
    </div>
  );
}
