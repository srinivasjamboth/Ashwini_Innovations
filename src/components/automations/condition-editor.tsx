"use client"

import { Fragment } from "react"
import { Filter, PlusCircle, Trash2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useResources } from "@/components/automations/automation-resources"
import {
  blankConditionRule,
  CONDITION_OPERATOR_LABELS,
  CONDITION_OPERATORS,
  normalizeConditionConfig,
  operatorNeedsValue,
  type ConditionLogic,
  type ConditionOperator,
  type ConditionRule,
  type MultiConditionConfig,
} from "@/lib/automations/condition"
import { cn } from "@/lib/utils"

const BUILTIN_ATTR_OPTIONS = [
  { id: "name", label: "Name" },
  { id: "phone", label: "Phone" },
  { id: "email", label: "Email" },
  { id: "company", label: "Company" },
] as const

interface ConditionEditorProps {
  config: Record<string, unknown>
  onChange: (next: MultiConditionConfig) => void
  /** Compact mode renders neatly inside the canvas node card. */
  compact?: boolean
}

/**
 * Shared Condition rule editor used both inside the Condition node card on
 * the canvas and inside the right-side NodeConfigPanel.
 * Uses `nodrag nopan` and stops pointer propagation so typing/selecting on
 * the canvas never triggers node dragging or canvas panning.
 */
export function ConditionEditor({
  config,
  onChange,
  compact = false,
}: ConditionEditorProps) {
  const { customFields } = useResources()
  const model = normalizeConditionConfig(config)

  const emit = (next: MultiConditionConfig) => onChange(next)

  const updateLogic = (logic: ConditionLogic) => {
    emit({ ...model, logic })
  }

  const updateRule = (id: string, patch: Partial<ConditionRule>) => {
    emit({
      ...model,
      conditions: model.conditions.map((r) => {
        if (r.id !== id) return r
        const next: ConditionRule = { ...r, ...patch }
        if (!operatorNeedsValue(next.operator)) {
          delete next.value
        } else if (next.value === undefined) {
          next.value = ""
        }
        return next
      }),
    })
  }

  const addRule = () => {
    emit({
      ...model,
      conditions: [...model.conditions, blankConditionRule()],
    })
  }

  const removeRule = (id: string) => {
    const remaining = model.conditions.filter((r) => r.id !== id)
    emit({
      ...model,
      conditions: remaining.length > 0 ? remaining : [blankConditionRule()],
    })
  }

  return (
    <div
      className={cn("nodrag nopan space-y-2")}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        <Filter className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span>Continue only when these conditions are true:</span>
      </div>

      <div className="space-y-1.5">
        {model.conditions.map((rule, idx) => {
          const needsValue = operatorNeedsValue(rule.operator)
          const attrInCustom = customFields.some((f) => f.id === rule.attribute_id)
          const attrInBuiltin = BUILTIN_ATTR_OPTIONS.some((b) => b.id === rule.attribute_id)
          const unknownSavedAttr =
            Boolean(rule.attribute_id) && !attrInCustom && !attrInBuiltin

          return (
            <Fragment key={rule.id}>
              {idx > 0 && (
                <div className="flex justify-center py-0.5">
                  <select
                    aria-label="Condition join logic"
                    value={model.logic}
                    onChange={(e) => updateLogic(e.target.value as ConditionLogic)}
                    className="rounded-full border border-border bg-primary/10 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary focus:border-primary focus:outline-none"
                  >
                    <option value="and">AND</option>
                    <option value="or">OR</option>
                  </select>
                </div>
              )}

              <div
                className={cn(
                  "rounded-md border border-border bg-background/60 p-2 space-y-1.5",
                  compact && "p-1.5",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <label className="text-[10px] font-medium text-muted-foreground">
                    Attribute
                  </label>
                  <button
                    type="button"
                    aria-label="Delete condition"
                    onClick={() => removeRule(rule.id)}
                    className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-red-500/10 hover:text-red-500"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>

                <select
                  aria-label="Attribute"
                  value={rule.attribute_id}
                  onChange={(e) => updateRule(rule.id, { attribute_id: e.target.value })}
                  className={cn(
                    "w-full rounded border border-border bg-muted px-2 py-1 text-xs text-foreground focus:border-primary focus:outline-none",
                    !rule.attribute_id && "text-muted-foreground",
                  )}
                >
                  <option value="">Select an attribute</option>
                  {customFields.length > 0 && (
                    <optgroup label="Contact Attributes">
                      {customFields.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.field_name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Contact Fields">
                    {BUILTIN_ATTR_OPTIONS.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.label}
                      </option>
                    ))}
                  </optgroup>
                  {unknownSavedAttr && (
                    <option value={rule.attribute_id}>
                      {rule.attribute_id}
                    </option>
                  )}
                </select>

                <div>
                  <label className="mb-0.5 block text-[10px] font-medium text-muted-foreground">
                    Operator
                  </label>
                  <select
                    aria-label="Operator"
                    value={rule.operator}
                    onChange={(e) =>
                      updateRule(rule.id, { operator: e.target.value as ConditionOperator })
                    }
                    className="w-full rounded border border-border bg-muted px-2 py-1 text-xs text-foreground focus:border-primary focus:outline-none"
                  >
                    {CONDITION_OPERATORS.map((op) => (
                      <option key={op} value={op}>
                        {CONDITION_OPERATOR_LABELS[op]}
                      </option>
                    ))}
                  </select>
                </div>

                {needsValue && (
                  <div>
                    <label className="mb-0.5 block text-[10px] font-medium text-muted-foreground">
                      Value
                    </label>
                    <Input
                      aria-label="Value"
                      value={rule.value ?? ""}
                      onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                      placeholder="Enter a value"
                      className="h-7 bg-muted px-2 text-xs text-foreground placeholder:text-muted-foreground"
                    />
                  </div>
                )}
              </div>
            </Fragment>
          )
        })}
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={addRule}
        className="h-7 w-full gap-1.5 border-dashed border-border text-xs font-medium hover:border-primary hover:text-primary"
      >
        <PlusCircle className="h-3.5 w-3.5" />
        + Add Condition
      </Button>
    </div>
  )
}
