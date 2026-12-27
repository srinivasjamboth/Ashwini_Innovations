"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { AlertTriangle, ExternalLink, Loader2, Upload } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SearchableSelect, type SearchableSelectOption } from "@/components/ui/searchable-select"
import type {
  AccountMember,
  CustomField,
  InteractiveMessagePayload,
  MessageTemplate,
  PublishedFlowOption,
  Tag as TagRecord,
} from "@/types"
import type { TemplateVarMapping } from "@/lib/automations/graph-types"
import { createClient } from "@/lib/supabase/client"
import { extractVariableIndices } from "@/lib/whatsapp/template-validators"
import { uploadAccountMedia } from "@/lib/storage/upload-media"
import {
  fetchPublishedFlowsWithMeta,
  getFormsLastSyncedAt,
  shouldAutoSyncForms,
  syncWhatsAppFlows,
} from "@/lib/whatsapp/forms-client"
import { validateAutomationMediaFile } from "@/components/automations/node-media-preview"

// ------------------------------------------------------------
// Account resources (tags, members, approved templates, custom
// fields, pipelines, published WhatsApp Flows).
//
// Loaded once at the builder root and shared via context.
// Templates & Forms are keyed by WABA id and NEVER swallow errors:
// loading, disconnected, error+Retry, and stale-reference warnings
// all surface cleanly.
// ------------------------------------------------------------

const TEMPLATES_CACHE_PREFIX = "wa_templates_approved_cache:"

function clearTemplatesCache() {
  if (typeof window === "undefined") return
  try {
    const keys: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)
      if (k && k.startsWith(TEMPLATES_CACHE_PREFIX)) keys.push(k)
    }
    for (const k of keys) window.localStorage.removeItem(k)
  } catch {
    // Ignore storage errors
  }
}

export interface AutomationResources {
  tags: TagRecord[]
  members: AccountMember[]
  templates: MessageTemplate[]
  templatesLoading: boolean
  templatesError: string | null
  templatesConnected: boolean
  templatesWabaId: string | null
  refreshTemplates: () => Promise<void>
  customFields: CustomField[]
  pipelines: PipelineOption[]
  stages: PipelineStageOption[]
  publishedFlows: PublishedFlowOption[]
  formsLoading: boolean
  formsSyncing: boolean
  formsError: string | null
  formsConnected: boolean
  formsWabaId: string | null
  formsLastSyncedAt: string | null
  refreshForms: () => Promise<void>
  syncForms: (force?: boolean) => Promise<void>
  /** Variable names authored on Ask a Question nodes in the current flow. */
  flowVariables: string[]
}

export interface PipelineOption {
  id: string
  name: string
}

export interface PipelineStageOption {
  id: string
  name: string
  pipeline_id: string
  position: number
}

const noopAsync = async () => {}

const ResourcesContext = createContext<AutomationResources>({
  tags: [],
  members: [],
  templates: [],
  templatesLoading: false,
  templatesError: null,
  templatesConnected: true,
  templatesWabaId: null,
  refreshTemplates: noopAsync,
  customFields: [],
  pipelines: [],
  stages: [],
  publishedFlows: [],
  formsLoading: false,
  formsSyncing: false,
  formsError: null,
  formsConnected: true,
  formsWabaId: null,
  formsLastSyncedAt: null,
  refreshForms: noopAsync,
  syncForms: noopAsync,
  flowVariables: [],
})

export function useResources(): AutomationResources {
  return useContext(ResourcesContext)
}

export function ResourcesProvider({
  children,
  flowVariables = [],
}: {
  children: ReactNode
  flowVariables?: string[]
}) {
  const [tags, setTags] = useState<TagRecord[]>([])
  const [members, setMembers] = useState<AccountMember[]>([])
  const [customFields, setCustomFields] = useState<CustomField[]>([])
  const [pipelines, setPipelines] = useState<PipelineOption[]>([])
  const [stages, setStages] = useState<PipelineStageOption[]>([])

  const [templates, setTemplates] = useState<MessageTemplate[]>([])
  const [templatesLoading, setTemplatesLoading] = useState(true)
  const [templatesError, setTemplatesError] = useState<string | null>(null)
  const [templatesConnected, setTemplatesConnected] = useState(true)
  const [templatesWabaId, setTemplatesWabaId] = useState<string | null>(null)
  const prevTemplatesWabaRef = useRef<string | null>(null)

  const [publishedFlows, setPublishedFlows] = useState<PublishedFlowOption[]>([])
  const [formsLoading, setFormsLoading] = useState(true)
  const [formsSyncing, setFormsSyncing] = useState(false)
  const [formsError, setFormsError] = useState<string | null>(null)
  const [formsConnected, setFormsConnected] = useState(true)
  const [formsWabaId, setFormsWabaId] = useState<string | null>(null)
  const [formsLastSyncedAt, setFormsLastSyncedAt] = useState<string | null>(null)
  const prevFormsWabaRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshTemplates = useCallback(async () => {
    setTemplatesLoading(true)
    setTemplatesError(null)
    try {
      const res = await fetch("/api/automations/templates", { cache: "no-store" })
      const json = (await res.json().catch(() => ({}))) as {
        templates?: MessageTemplate[]
        waba_id?: string | null
        connected?: boolean
        error?: string
      }
      if (!res.ok) {
        throw new Error(json.error || `Failed to load templates (${res.status})`)
      }
      if (!mountedRef.current) return
      const nextWaba = json.waba_id ?? null
      if (prevTemplatesWabaRef.current && prevTemplatesWabaRef.current !== nextWaba) {
        clearTemplatesCache()
        setTemplates([])
      }
      prevTemplatesWabaRef.current = nextWaba
      const list = Array.isArray(json.templates) ? json.templates : []
      setTemplatesWabaId(nextWaba)
      setTemplatesConnected(json.connected ?? Boolean(nextWaba))
      setTemplates(list)
      if (nextWaba && typeof window !== "undefined") {
        try {
          window.localStorage.setItem(
            `${TEMPLATES_CACHE_PREFIX}${nextWaba}`,
            JSON.stringify(list),
          )
        } catch {
          // Ignore storage errors
        }
      }
    } catch (err) {
      if (!mountedRef.current) return
      setTemplatesError(
        err instanceof Error ? err.message : "Could not load templates",
      )
    } finally {
      if (mountedRef.current) setTemplatesLoading(false)
    }
  }, [])

  const refreshForms = useCallback(async () => {
    setFormsLoading(true)
    setFormsError(null)
    try {
      const res = await fetchPublishedFlowsWithMeta()
      if (!mountedRef.current) return
      const nextWaba = res.waba_id ?? null
      if (prevFormsWabaRef.current && prevFormsWabaRef.current !== nextWaba) {
        setPublishedFlows([])
      }
      prevFormsWabaRef.current = nextWaba
      setFormsWabaId(nextWaba)
      setFormsConnected(res.connected)
      setFormsLastSyncedAt(getFormsLastSyncedAt(nextWaba))
      setPublishedFlows(res.flows)
    } catch (err) {
      if (!mountedRef.current) return
      setFormsError(
        err instanceof Error ? err.message : "Could not load forms",
      )
    } finally {
      if (mountedRef.current) setFormsLoading(false)
    }
  }, [])

  const syncForms = useCallback(
    async (force = false) => {
      if (!force && !shouldAutoSyncForms(formsWabaId)) return
      setFormsSyncing(true)
      setFormsError(null)
      try {
        const res = await syncWhatsAppFlows()
        if (!mountedRef.current) return
        if (res.waba_changed) {
          setPublishedFlows([])
        }
        setFormsLastSyncedAt(res.synced_at)
        await refreshForms()
      } catch (err) {
        if (!mountedRef.current) return
        setFormsError(
          err instanceof Error ? err.message : "Could not sync forms from Meta",
        )
      } finally {
        if (mountedRef.current) setFormsSyncing(false)
      }
    },
    [formsWabaId, refreshForms],
  )

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()

    void (async () => {
      const [tagsRes, customFieldsRes, pipelinesRes, stagesRes] =
        await Promise.all([
          supabase.from("tags").select("*").order("name"),
          supabase.from("custom_fields").select("*").order("field_name"),
          supabase.from("pipelines").select("id, name").order("name"),
          supabase
            .from("pipeline_stages")
            .select("id, name, pipeline_id, position")
            .order("position"),
        ])
      if (cancelled) return
      setTags((tagsRes.data as TagRecord[] | null) ?? [])
      setCustomFields((customFieldsRes.data as CustomField[] | null) ?? [])
      setPipelines((pipelinesRes.data as PipelineOption[] | null) ?? [])
      setStages((stagesRes.data as PipelineStageOption[] | null) ?? [])
    })()

    void (async () => {
      try {
        const res = await fetch("/api/account/members", { cache: "no-store" })
        if (!res.ok) return
        const json = (await res.json()) as { members?: AccountMember[] }
        if (!cancelled) setMembers(json.members ?? [])
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })()

    void refreshTemplates()
    void refreshForms()

    return () => {
      cancelled = true
    }
  }, [refreshTemplates, refreshForms])

  return (
    <ResourcesContext.Provider
      value={{
        tags,
        members,
        templates,
        templatesLoading,
        templatesError,
        templatesConnected,
        templatesWabaId,
        refreshTemplates,
        customFields,
        pipelines,
        stages,
        publishedFlows,
        formsLoading,
        formsSyncing,
        formsError,
        formsConnected,
        formsWabaId,
        formsLastSyncedAt,
        refreshForms,
        syncForms,
        flowVariables,
      }}
    >
      {children}
    </ResourcesContext.Provider>
  )
}

export const SELECT_CLASS =
  "w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none"

export function asInteractiveCfg(cfg: Record<string, unknown>): InteractiveMessagePayload {
  return cfg as unknown as InteractiveMessagePayload
}
export function toCfg(p: InteractiveMessagePayload): Record<string, unknown> {
  return p as unknown as Record<string, unknown>
}

export function FieldBlock({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  )
}

type T = ReturnType<typeof useTranslations>

/** Tag dropdown by name + color, storing the tag's id. */
export function TagSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: T
}) {
  const { tags } = useResources()
  if (tags.length === 0) {
    return (
      <Input
        placeholder={t("tags.placeholder")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    )
  }
  const selected = tags.find((t) => t.id === value)
  return (
    <div className="flex items-center gap-2">
      <span
        className="h-3 w-3 shrink-0 rounded-full border border-border"
        style={{ backgroundColor: selected?.color ?? "transparent" }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">{t("tags.select")}</option>
        {tags.map((tg) => (
          <option key={tg.id} value={tg.id}>
            {tg.name}
          </option>
        ))}
        {value && !selected && (
          <option value={value}>{t("tags.unknown", { id: value })}</option>
        )}
      </select>
    </div>
  )
}

export function ContactFieldSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: T
}) {
  const { customFields } = useResources()
  const customValue = value.startsWith("custom:") ? value : ""
  const knownCustom =
    customValue && customFields.some((f) => `custom:${f.id}` === customValue)
  return (
    <select
      value={value || "name"}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="name">{t("fields.name")}</option>
      <option value="email">{t("fields.email")}</option>
      <option value="company">{t("fields.company")}</option>
      {customFields.length > 0 && (
        <optgroup label={t("fields.customFields")}>
          {customFields.map((f) => (
            <option key={f.id} value={`custom:${f.id}`}>
              {f.field_name}
            </option>
          ))}
        </optgroup>
      )}
      {customValue && !knownCustom && (
        <option value={customValue}>{t("fields.unknown", { id: customValue })}</option>
      )}
    </select>
  )
}

export function AgentSelect({
  value,
  onChange,
  t,
}: {
  value: string
  onChange: (v: string) => void
  t: T
}) {
  const { members } = useResources()
  if (members.length === 0) {
    return (
      <Input
        placeholder={t("agents.placeholder")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    )
  }
  const selected = members.find((m) => m.user_id === value)
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{t("agents.select")}</option>
      {members.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email || m.user_id}
        </option>
      ))}
      {value && !selected && (
        <option value={value}>{t("agents.unknown", { id: value })}</option>
      )}
    </select>
  )
}

export function DealPipelineFields({
  pipelineId,
  stageId,
  onChange,
  t,
}: {
  pipelineId: string
  stageId: string
  onChange: (patch: { pipeline_id: string; stage_id: string }) => void
  t: T
}) {
  const { pipelines, stages } = useResources()

  if (pipelines.length === 0) {
    return (
      <>
        <FieldBlock label={t("pipelines.pipelineIdLabel")}>
          <Input
            value={pipelineId}
            onChange={(e) =>
              onChange({ pipeline_id: e.target.value, stage_id: stageId })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t("pipelines.stageIdLabel")}>
          <Input
            value={stageId}
            onChange={(e) =>
              onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    )
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId)
  const stageOptions = stages.filter((s) => s.pipeline_id === pipelineId)
  const selectedStage = stageOptions.find((s) => s.id === stageId)

  return (
    <>
      <FieldBlock label={t("pipelines.pipelineLabel")}>
        <select
          value={pipelineId}
          onChange={(e) => {
            const nextPipelineId = e.target.value
            const firstStage = stages.find(
              (s) => s.pipeline_id === nextPipelineId
            )
            onChange({
              pipeline_id: nextPipelineId,
              stage_id: firstStage?.id ?? "",
            })
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t("pipelines.selectPipeline")}</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {pipelineId && !selectedPipeline && (
            <option value={pipelineId}>{t("pipelines.unknownPipeline", { id: pipelineId })}</option>
          )}
        </select>
      </FieldBlock>
      <FieldBlock label={t("pipelines.stageLabel")}>
        <select
          value={stageId}
          onChange={(e) =>
            onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
          }
          className={SELECT_CLASS}
          disabled={!pipelineId || stageOptions.length === 0}
        >
          <option value="">
            {pipelineId ? t("pipelines.selectStage") : t("pipelines.selectPipelineFirst")}
          </option>
          {stageOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          {stageId && pipelineId && !selectedStage && (
            <option value={stageId}>{t("pipelines.unknownStage", { id: stageId })}</option>
          )}
        </select>
      </FieldBlock>
    </>
  )
}

function headerTypeBadge(headerType?: string | null): string | null {
  if (!headerType) return null
  return headerType.toUpperCase()
}

/**
 * Searchable portal dropdown showing APPROVED templates of the currently
 * connected WABA only. Never clears a stale saved value; shows an explicit
 * warning banner when the saved template is unavailable for the connected WABA.
 */
export function SendTemplateFields({
  templateName,
  language,
  onChange,
  t,
}: {
  templateName: string
  language: string
  onChange: (patch: { template_name: string; language: string }) => void
  t: T
}) {
  const {
    templates,
    templatesLoading,
    templatesError,
    templatesConnected,
    refreshTemplates,
  } = useResources()

  const toValue = (name: string, lang: string) => `${name}::${lang}`
  const current = templateName ? toValue(templateName, language || "en_US") : ""
  const matched = templates.find(
    (tm) => toValue(tm.name, tm.language ?? "en_US") === current,
  )
  const isStale = Boolean(templateName) && !templatesLoading && !templatesError && !matched

  const options: SearchableSelectOption[] = templates.map((tmpl) => {
    const lang = tmpl.language ?? "en_US"
    const isCarousel = tmpl.header_type === "carousel"
    const badge = headerTypeBadge(tmpl.header_type)
    return {
      value: toValue(tmpl.name, lang),
      label: `${tmpl.name} (${lang})`,
      searchText: `${tmpl.name} ${tmpl.category} ${lang} ${tmpl.header_type ?? ""}`,
      disabled: isCarousel,
      render: (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-medium text-foreground">{tmpl.name}</span>
            <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
              {tmpl.category}
            </Badge>
            <span className="text-[10px] uppercase text-muted-foreground">{lang}</span>
            {badge && (
              <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                {badge}
              </Badge>
            )}
          </div>
          {isCarousel && (
            <p className="text-[10px] text-amber-500">
              Carousel templates can be sent from Broadcasts only.
            </p>
          )}
        </div>
      ),
    }
  })

  return (
    <FieldBlock label={t("templates.templateLabel")}>
      <SearchableSelect
        value={current}
        onChange={(nextVal) => {
          const [name, lang] = nextVal.split("::")
          onChange({ template_name: name ?? "", language: lang ?? "" })
        }}
        options={options}
        placeholder={t("templates.select")}
        searchPlaceholder="Search approved templates…"
        loading={templatesLoading}
        loadingLabel="Fetching templates from your WhatsApp account..."
        error={templatesError}
        onRetry={() => void refreshTemplates()}
        selectedLabel={
          templateName
            ? matched
              ? `${matched.name} (${matched.language ?? "en_US"})`
              : `${templateName} (${language || "en_US"})`
            : undefined
        }
        emptyContent={
          <div className="space-y-1.5">
            <p>
              {!templatesConnected
                ? "Connect your WhatsApp Business account first."
                : t("config.noTemplates")}
            </p>
            <Link
              href="/templates"
              className="inline-flex items-center gap-1 text-primary hover:underline"
            >
              Open Templates page
              <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        }
      />

      {isStale && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Template not available for the connected WhatsApp account
          </span>
        </div>
      )}
    </FieldBlock>
  )
}

export interface TemplateSlots {
  bodyVars: number[]
  headerVar: boolean
  headerMediaKind: "image" | "video" | "document" | null
  urlButtons: { index: number; text: string }[]
}

export function collectTemplateSlots(tmpl: MessageTemplate): TemplateSlots {
  const bodyVars = extractVariableIndices(tmpl.body_text)
  const headerVar =
    tmpl.header_type === "text" &&
    !!tmpl.header_content &&
    extractVariableIndices(tmpl.header_content).length > 0
  const headerMediaKind =
    tmpl.header_type === "image" ||
    tmpl.header_type === "video" ||
    tmpl.header_type === "document"
      ? tmpl.header_type
      : null
  const urlButtons: { index: number; text: string }[] = []
  ;(tmpl.buttons ?? []).forEach((b, i) => {
    if (b.type === "URL" && extractVariableIndices(b.url ?? "").length > 0) {
      urlButtons.push({ index: i, text: b.text })
    }
  })
  return { bodyVars, headerVar, headerMediaKind, urlButtons }
}

function previewBody(
  bodyText: string,
  mappings: Record<string, TemplateVarMapping>,
  legacyBody: string[],
): string {
  return bodyText.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw)
    const m = mappings[String(idx)]
    if (m) {
      if (m.type === "static" && m.value.trim()) return m.value
      if (m.type === "field") return m.fallback ? `[contact.${m.value} | ${m.fallback}]` : `[contact.${m.value}]`
      if (m.type === "custom_field") return `[attr:${m.value.slice(0, 6)}]`
      if (m.type === "variable") return `{{vars.${m.value}}}`
    }
    const legacy = legacyBody[idx - 1]
    return legacy && legacy.trim().length > 0 ? legacy : `{{${raw}}}`
  })
}

function VarMappingRow({
  label,
  mapping,
  fallbackValue,
  onChange,
  customFields,
  flowVariables,
}: {
  label: string
  mapping: TemplateVarMapping
  fallbackValue: string
  onChange: (next: TemplateVarMapping) => void
  customFields: CustomField[]
  flowVariables: string[]
}) {
  return (
    <div className="space-y-1.5 rounded-md border border-border bg-background/50 p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-foreground">{label}</span>
        <select
          value={mapping.type}
          onChange={(e) => {
            const type = e.target.value as TemplateVarMapping["type"]
            onChange({
              type,
              value: type === "field" ? "name" : type === "static" ? fallbackValue : "",
              fallback: type === "static" ? undefined : mapping.fallback ?? "",
            })
          }}
          className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] text-foreground"
        >
          <option value="static">Fixed text</option>
          <option value="field">Contact field</option>
          <option value="custom_field">Contact attribute</option>
          <option value="variable">Captured reply</option>
        </select>
      </div>

      {mapping.type === "static" && (
        <Input
          value={mapping.value}
          onChange={(e) => onChange({ ...mapping, value: e.target.value })}
          placeholder="Fixed text or {{ vars.name }}"
          className="h-8 bg-muted text-xs text-foreground"
        />
      )}

      {mapping.type === "field" && (
        <select
          value={mapping.value || "name"}
          onChange={(e) => onChange({ ...mapping, value: e.target.value })}
          className="w-full rounded border border-border bg-muted px-2 py-1 text-xs text-foreground"
        >
          <option value="name">Name</option>
          <option value="phone">Phone</option>
          <option value="email">Email</option>
          <option value="company">Company</option>
        </select>
      )}

      {mapping.type === "custom_field" && (
        <select
          value={mapping.value}
          onChange={(e) => onChange({ ...mapping, value: e.target.value })}
          className="w-full rounded border border-border bg-muted px-2 py-1 text-xs text-foreground"
        >
          <option value="">Select attribute…</option>
          {customFields.map((f) => (
            <option key={f.id} value={f.id}>
              {f.field_name}
            </option>
          ))}
        </select>
      )}

      {mapping.type === "variable" && (
        flowVariables.length > 0 ? (
          <select
            value={mapping.value}
            onChange={(e) => onChange({ ...mapping, value: e.target.value })}
            className="w-full rounded border border-border bg-muted px-2 py-1 text-xs text-foreground"
          >
            <option value="">Select captured reply…</option>
            {flowVariables.map((v) => (
              <option key={v} value={v}>
                {`{{ vars.${v} }}`}
              </option>
            ))}
          </select>
        ) : (
          <Input
            value={mapping.value}
            onChange={(e) => onChange({ ...mapping, value: e.target.value.replace(/[^a-zA-Z0-9_]/g, "") })}
            placeholder="Variable name from Ask a Question"
            className="h-8 bg-muted font-mono text-xs text-foreground"
          />
        )
      )}

      {mapping.type !== "static" && (
        <Input
          value={mapping.fallback ?? ""}
          onChange={(e) => onChange({ ...mapping, fallback: e.target.value })}
          placeholder="Fallback value (optional — skips send if empty)"
          className="h-7 bg-muted text-[11px] text-foreground"
        />
      )}
    </div>
  )
}

export function TemplateVariablesFields({
  templateName,
  language,
  cfg,
  set,
  t,
}: {
  templateName: string
  language: string
  cfg: Record<string, unknown>
  set: (patch: Record<string, unknown>) => void
  t: T
}) {
  const { templates, customFields, flowVariables } = useResources()
  const headerInputRef = useRef<HTMLInputElement>(null)
  const [uploadingHeader, setUploadingHeader] = useState(false)

  const row = templates.find(
    (tm) =>
      tm.name === templateName &&
      (tm.language ?? "en_US") === (language || tm.language || "en_US"),
  )
  if (!templateName || !row) return null

  const slots = collectTemplateSlots(row)
  const legacyBody = Array.isArray(cfg.body) ? (cfg.body as string[]) : []
  const varMappings =
    cfg.varMappings && typeof cfg.varMappings === "object"
      ? (cfg.varMappings as Record<string, TemplateVarMapping>)
      : {}
  const headerMediaUrl = typeof cfg.headerMediaUrl === "string" ? cfg.headerMediaUrl : ""

  const updateMapping = (key: string, next: TemplateVarMapping) => {
    const updatedMappings = { ...varMappings, [key]: next }
    const patch: Record<string, unknown> = { varMappings: updatedMappings }
    // Keep legacy body/headerText/buttonParams in sync for static values
    if (/^\d+$/.test(key) && next.type === "static") {
      const nextBody = [...legacyBody]
      nextBody[Number(key) - 1] = next.value
      patch.body = nextBody
    }
    set(patch)
  }

  const getMapping = (key: string, legacyVal: string): TemplateVarMapping =>
    varMappings[key] ?? { type: "static", value: legacyVal }

  const handleHeaderUpload = async (file: File | undefined) => {
    if (!file || !slots.headerMediaKind) return
    const err = validateAutomationMediaFile(slots.headerMediaKind, file)
    if (err) {
      toast.error(err)
      return
    }
    setUploadingHeader(true)
    try {
      const { publicUrl } = await uploadAccountMedia("chat-media", file)
      set({ headerMediaUrl: publicUrl })
      toast.success("Header media uploaded")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed")
    } finally {
      setUploadingHeader(false)
      if (headerInputRef.current) headerInputRef.current.value = ""
    }
  }

  return (
    <div className="space-y-3">
      {/* Compact bubble preview */}
      <div className="rounded-lg border border-border bg-background/60 p-3 space-y-1.5">
        <p className="text-[10px] font-semibold uppercase tracking-wide text-indigo-500">
          {t("config.previewLabel")} · {row.name}
        </p>
        {slots.headerMediaKind && (
          <p className="text-[10px] text-muted-foreground">
            Header: {slots.headerMediaKind.toUpperCase()}
            {headerMediaUrl || row.header_media_url ? " attached" : " (uses template default)"}
          </p>
        )}
        <p className="whitespace-pre-wrap text-xs text-foreground">
          {previewBody(row.body_text, varMappings, legacyBody)}
        </p>
        {row.footer_text && (
          <p className="text-[10px] text-muted-foreground">{row.footer_text}</p>
        )}
        {(row.buttons ?? []).length > 0 && (
          <div className="flex flex-wrap gap-1 pt-1">
            {(row.buttons ?? []).map((b, i) => (
              <span key={i} className="rounded border border-border bg-muted/60 px-2 py-0.5 text-[10px]">
                {b.text}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Media header override */}
      {slots.headerMediaKind && (
        <FieldBlock label={`Header ${slots.headerMediaKind} URL`}>
          <div className="flex items-center gap-1.5">
            <Input
              value={headerMediaUrl}
              onChange={(e) => set({ headerMediaUrl: e.target.value })}
              placeholder={row.header_media_url || "https://…"}
              className="h-8 bg-muted text-xs text-foreground"
            />
            <input
              ref={headerInputRef}
              type="file"
              accept={
                slots.headerMediaKind === "image"
                  ? "image/png,image/jpeg,image/webp"
                  : slots.headerMediaKind === "video"
                    ? "video/mp4,video/3gpp"
                    : ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
              }
              className="hidden"
              onChange={(e) => void handleHeaderUpload(e.target.files?.[0])}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={uploadingHeader}
              onClick={() => headerInputRef.current?.click()}
              className="h-8 shrink-0 gap-1 px-2 text-xs"
            >
              {uploadingHeader ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </FieldBlock>
      )}

      {slots.headerVar && (
        <VarMappingRow
          label="Header {{1}}"
          mapping={getMapping("header", (cfg.headerText as string) ?? "")}
          fallbackValue={(cfg.headerText as string) ?? ""}
          onChange={(next) => updateMapping("header", next)}
          customFields={customFields}
          flowVariables={flowVariables}
        />
      )}

      {slots.bodyVars.map((v, i) => (
        <VarMappingRow
          key={v}
          label={`Body {{${v}}}`}
          mapping={getMapping(String(v), legacyBody[i] ?? "")}
          fallbackValue={legacyBody[i] ?? ""}
          onChange={(next) => updateMapping(String(v), next)}
          customFields={customFields}
          flowVariables={flowVariables}
        />
      ))}

      {slots.urlButtons.map((btn) => {
        const bp =
          cfg.buttonParams && typeof cfg.buttonParams === "object"
            ? (cfg.buttonParams as Record<string, string>)
            : {}
        return (
          <VarMappingRow
            key={btn.index}
            label={`URL button "${btn.text}" — {{1}}`}
            mapping={getMapping(`button.${btn.index}`, bp[String(btn.index)] ?? "")}
            fallbackValue={bp[String(btn.index)] ?? ""}
            onChange={(next) => updateMapping(`button.${btn.index}`, next)}
            customFields={customFields}
            flowVariables={flowVariables}
          />
        )
      })}

      {slots.bodyVars.length === 0 && !slots.headerVar && slots.urlButtons.length === 0 && (
        <p className="text-[11px] text-muted-foreground">{t("config.noTemplateVars")}</p>
      )}
    </div>
  )
}
