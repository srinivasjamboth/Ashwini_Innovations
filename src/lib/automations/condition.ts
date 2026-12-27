// ============================================================
// Condition node — shared schema, validation, and evaluator.
//
// Single source of truth used by:
//   - graph.ts / validate.ts (server-side validation)
//   - engine.ts (runtime evaluation)
//   - test-walk.ts (client-side Test Flow simulator)
//   - condition node card + side panel UI
//
// Three output handles:
//   - 'yes'  → "When True"
//   - 'no'   → "When False"
//   - 'next' → "Next Step" (unevaluable: attribute unset or invalid number)
// ============================================================

export const CONDITION_OPERATORS = [
  'equal',
  'not_equal',
  'contains',
  'not_contains',
  'greater_than',
  'less_than',
  'is_empty',
  'is_not_empty',
] as const

export type ConditionOperator = (typeof CONDITION_OPERATORS)[number]

export type ConditionLogic = 'and' | 'or'

export type ConditionBranch = 'yes' | 'no' | 'next'

export const CONDITION_OPERATOR_LABELS: Record<ConditionOperator, string> = {
  equal: 'Equal to',
  not_equal: 'Not equal to',
  contains: 'Contains',
  not_contains: 'Does not contain',
  greater_than: 'Greater than',
  less_than: 'Less than',
  is_empty: 'Is empty',
  is_not_empty: 'Is not empty',
}

export const NO_VALUE_OPERATORS = new Set<ConditionOperator>([
  'is_empty',
  'is_not_empty',
])

export function isConditionOperator(v: unknown): v is ConditionOperator {
  return typeof v === 'string' && (CONDITION_OPERATORS as readonly string[]).includes(v)
}

export function operatorNeedsValue(op: ConditionOperator): boolean {
  return !NO_VALUE_OPERATORS.has(op)
}

export interface ConditionRule {
  id: string
  attribute_id: string
  operator: ConditionOperator
  value?: string
}

export interface MultiConditionConfig {
  logic: ConditionLogic
  conditions: ConditionRule[]
}

export const BUILTIN_CONTACT_ATTRIBUTES = ['name', 'email', 'company', 'phone'] as const
export type BuiltinContactAttribute = (typeof BUILTIN_CONTACT_ATTRIBUTES)[number]

export function isBuiltinContactAttribute(attrId: string): attrId is BuiltinContactAttribute {
  return (BUILTIN_CONTACT_ATTRIBUTES as readonly string[]).includes(attrId)
}

/** Generate a lightweight rule id safe in browser & Node. */
export function newConditionRuleId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `cond_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`
}

export function blankConditionRule(): ConditionRule {
  return {
    id: newConditionRuleId(),
    attribute_id: '',
    operator: 'equal',
    value: '',
  }
}

export function blankConditionConfig(): MultiConditionConfig {
  return {
    logic: 'and',
    conditions: [blankConditionRule()],
  }
}

/** True when a config uses the new multi-condition `{ logic, conditions }` shape. */
export function isMultiConditionConfig(cfg: unknown): cfg is MultiConditionConfig {
  return (
    typeof cfg === 'object' &&
    cfg !== null &&
    Array.isArray((cfg as { conditions?: unknown }).conditions)
  )
}

/** Normalize any stored condition config into the editable multi-condition shape. */
export function normalizeConditionConfig(cfg: Record<string, unknown> | null | undefined): MultiConditionConfig {
  if (!cfg || !isMultiConditionConfig(cfg)) {
    return blankConditionConfig()
  }
  const logic: ConditionLogic = cfg.logic === 'or' ? 'or' : 'and'
  const rawList = Array.isArray(cfg.conditions) ? cfg.conditions : []
  const conditions: ConditionRule[] = rawList.map((raw) => {
    const r = (raw ?? {}) as unknown as Record<string, unknown>
    const operator: ConditionOperator = isConditionOperator(r.operator) ? r.operator : 'equal'
    const base: ConditionRule = {
      id: typeof r.id === 'string' && r.id ? r.id : newConditionRuleId(),
      attribute_id: typeof r.attribute_id === 'string' ? r.attribute_id : '',
      operator,
    }
    if (operatorNeedsValue(operator)) {
      base.value = typeof r.value === 'string' ? r.value : r.value != null ? String(r.value) : ''
    }
    return base
  })
  return {
    logic,
    conditions: conditions.length > 0 ? conditions : [blankConditionRule()],
  }
}

/** Validate a multi-condition config; returns leaf-path issues. */
export function validateMultiConditionConfig(
  cfg: Record<string, unknown>,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = []
  const rawLogic = cfg.logic
  if (rawLogic !== undefined && rawLogic !== 'and' && rawLogic !== 'or') {
    issues.push({ path: 'logic', message: 'condition logic must be "and" or "or"' })
  }
  const list = Array.isArray(cfg.conditions) ? cfg.conditions : []
  if (list.length === 0) {
    issues.push({ path: 'conditions', message: 'at least one condition row is required' })
    return issues
  }
  list.forEach((raw, idx) => {
    const r = (raw ?? {}) as Record<string, unknown>
    const attrId = typeof r.attribute_id === 'string' ? r.attribute_id.trim() : ''
    if (!attrId) {
      issues.push({
        path: `conditions[${idx}].attribute_id`,
        message: `condition ${idx + 1}: attribute is required`,
      })
    }
    if (!isConditionOperator(r.operator)) {
      issues.push({
        path: `conditions[${idx}].operator`,
        message: `condition ${idx + 1}: valid operator is required`,
      })
      return
    }
    if (operatorNeedsValue(r.operator)) {
      const val = typeof r.value === 'string' ? r.value : r.value != null ? String(r.value) : ''
      if (!val.trim()) {
        issues.push({
          path: `conditions[${idx}].value`,
          message: `condition ${idx + 1}: value is required`,
        })
      }
    }
  })
  return issues
}

function parseStrictNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

/**
 * Evaluate a single condition rule against a stored attribute value.
 * Returns `null` when the rule cannot be evaluated (attribute unset, or
 * numeric parse failure on `greater_than` / `less_than`) — callers route
 * to `'next'` ("Next Step").
 */
export function evaluateConditionRule(
  rule: ConditionRule,
  storedValue: string | number | null | undefined,
): { result: boolean | null; reason: string } {
  // Attribute has no value set at all → always route to Next Step regardless of operator.
  if (storedValue === undefined || storedValue === null) {
    return {
      result: null,
      reason: `attribute "${rule.attribute_id}" has no value set → Next Step`,
    }
  }

  const stored = String(storedValue)
  const expected = rule.value != null ? String(rule.value) : ''

  switch (rule.operator) {
    case 'is_empty': {
      const ok = stored.trim() === ''
      return { result: ok, reason: `"${stored}" is ${ok ? '' : 'not '}empty` }
    }
    case 'is_not_empty': {
      const ok = stored.trim() !== ''
      return { result: ok, reason: `"${stored}" is ${ok ? 'not ' : ''}empty` }
    }
    case 'equal': {
      const ok = stored.trim().toLowerCase() === expected.trim().toLowerCase()
      return { result: ok, reason: `"${stored}" ${ok ? '==' : '!='} "${expected}"` }
    }
    case 'not_equal': {
      const ok = stored.trim().toLowerCase() !== expected.trim().toLowerCase()
      return { result: ok, reason: `"${stored}" ${ok ? '!=' : '=='} "${expected}"` }
    }
    case 'contains': {
      const ok = stored.toLowerCase().includes(expected.toLowerCase())
      return { result: ok, reason: `"${stored}" ${ok ? 'contains' : 'does not contain'} "${expected}"` }
    }
    case 'not_contains': {
      const ok = !stored.toLowerCase().includes(expected.toLowerCase())
      return { result: ok, reason: `"${stored}" ${ok ? 'does not contain' : 'contains'} "${expected}"` }
    }
    case 'greater_than': {
      const a = parseStrictNumber(stored)
      const b = parseStrictNumber(expected)
      if (a === null || b === null) {
        return {
          result: null,
          reason: `cannot compare non-numeric values ("${stored}" > "${expected}") → Next Step`,
        }
      }
      const ok = a > b
      return { result: ok, reason: `${a} ${ok ? '>' : '<='} ${b}` }
    }
    case 'less_than': {
      const a = parseStrictNumber(stored)
      const b = parseStrictNumber(expected)
      if (a === null || b === null) {
        return {
          result: null,
          reason: `cannot compare non-numeric values ("${stored}" < "${expected}") → Next Step`,
        }
      }
      const ok = a < b
      return { result: ok, reason: `${a} ${ok ? '<' : '>='} ${b}` }
    }
  }
}

/**
 * Evaluate a multi-condition config (`AND` / `OR`) against a lookup
 * function. If any rule cannot be evaluated (attribute unset or numeric
 * parse failure), routes to `'next'` ("Next Step").
 */
export function evaluateMultiCondition(
  cfg: MultiConditionConfig,
  getAttrValue: (attributeId: string) => string | number | null | undefined,
): { branch: ConditionBranch; reason: string } {
  const logic: ConditionLogic = cfg.logic === 'or' ? 'or' : 'and'
  const rules = Array.isArray(cfg.conditions) ? cfg.conditions : []
  if (rules.length === 0) {
    return { branch: 'next', reason: 'no condition rows configured → Next Step' }
  }

  const outcomes = rules.map((rule) =>
    evaluateConditionRule(rule, getAttrValue(rule.attribute_id)),
  )

  const unevaluable = outcomes.find((o) => o.result === null)
  if (unevaluable) {
    return { branch: 'next', reason: unevaluable.reason }
  }

  const passed =
    logic === 'or'
      ? outcomes.some((o) => o.result === true)
      : outcomes.every((o) => o.result === true)

  const summary = outcomes.map((o) => o.reason).join(` ${logic.toUpperCase()} `)
  return {
    branch: passed ? 'yes' : 'no',
    reason: summary,
  }
}
