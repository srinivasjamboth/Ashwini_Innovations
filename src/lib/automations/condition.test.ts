import { describe, expect, it } from 'vitest'

import {
  evaluateConditionRule,
  evaluateMultiCondition,
  validateMultiConditionConfig,
  type MultiConditionConfig,
} from './condition'
import { compileGraphToSteps, validateGraphConfig } from './graph'
import { describeNode, emptyContext, resolveNext } from './test-walk'
import type { AutomationEdgeRow, AutomationNodeRow } from './graph-types'

function node(id: string, type: AutomationNodeRow['type'], config: Record<string, unknown> = {}): AutomationNodeRow {
  return { id, automation_id: 'a', account_id: 'acct', type, config, position_x: 0, position_y: 0 }
}
function edge(id: string, source: string, target: string, handle: AutomationEdgeRow['source_handle'] = null): AutomationEdgeRow {
  return { id, automation_id: 'a', account_id: 'acct', source_node_id: source, target_node_id: target, source_handle: handle }
}

describe('Condition node evaluator', () => {
  it('evaluates all 8 operators correctly', () => {
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'equal', value: 'Mumbai' }, 'mumbai').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'not_equal', value: 'Mumbai' }, 'Delhi').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'contains', value: 'umb' }, 'Mumbai').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'not_contains', value: 'xyz' }, 'Mumbai').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'age', operator: 'greater_than', value: '18' }, '25').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'age', operator: 'greater_than', value: '18' }, '10').result).toBe(false)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'age', operator: 'less_than', value: '18' }, '10').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'note', operator: 'is_empty' }, '').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'note', operator: 'is_empty' }, 'hello').result).toBe(false)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'note', operator: 'is_not_empty' }, 'hello').result).toBe(true)
    expect(evaluateConditionRule({ id: '1', attribute_id: 'note', operator: 'is_not_empty' }, '   ').result).toBe(false)
  })

  it('routes to Next Step (null) when attribute is unset regardless of operator', () => {
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'equal', value: 'Mumbai' }, undefined).result).toBeNull()
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'is_empty' }, undefined).result).toBeNull()
    expect(evaluateConditionRule({ id: '1', attribute_id: 'city', operator: 'is_not_empty' }, null).result).toBeNull()
  })

  it('routes to Next Step (null) when numeric comparison fails to parse', () => {
    expect(evaluateConditionRule({ id: '1', attribute_id: 'score', operator: 'greater_than', value: '10' }, 'abc').result).toBeNull()
    expect(evaluateConditionRule({ id: '1', attribute_id: 'score', operator: 'less_than', value: 'ten' }, '5').result).toBeNull()
    expect(evaluateConditionRule({ id: '1', attribute_id: 'score', operator: 'greater_than', value: '10' }, '').result).toBeNull()
  })

  it('combines multiple rows with AND and OR logic', () => {
    const andCfg: MultiConditionConfig = {
      logic: 'and',
      conditions: [
        { id: '1', attribute_id: 'city', operator: 'equal', value: 'Mumbai' },
        { id: '2', attribute_id: 'tier', operator: 'equal', value: 'gold' },
      ],
    }
    expect(evaluateMultiCondition(andCfg, (k) => ({ city: 'Mumbai', tier: 'gold' })[k]).branch).toBe('yes')
    expect(evaluateMultiCondition(andCfg, (k) => ({ city: 'Mumbai', tier: 'silver' })[k]).branch).toBe('no')
    expect(evaluateMultiCondition(andCfg, (k) => ({ city: 'Mumbai' } as Record<string, string>)[k]).branch).toBe('next')

    const orCfg: MultiConditionConfig = { ...andCfg, logic: 'or' }
    expect(evaluateMultiCondition(orCfg, (k) => ({ city: 'Mumbai', tier: 'silver' })[k]).branch).toBe('yes')
    expect(evaluateMultiCondition(orCfg, (k) => ({ city: 'Delhi', tier: 'silver' })[k]).branch).toBe('no')
  })

  it('validates condition config server-side', () => {
    expect(validateMultiConditionConfig({ logic: 'and', conditions: [] }).length).toBeGreaterThan(0)
    expect(
      validateMultiConditionConfig({
        logic: 'and',
        conditions: [{ id: '1', attribute_id: '', operator: 'equal', value: '' }],
      }).length,
    ).toBe(2)
    expect(
      validateMultiConditionConfig({
        logic: 'and',
        conditions: [{ id: '1', attribute_id: 'city', operator: 'is_empty' }],
      }),
    ).toEqual([])
    expect(
      validateMultiConditionConfig({
        logic: 'or',
        conditions: [{ id: '1', attribute_id: 'city', operator: 'is_not_empty' }],
      }),
    ).toEqual([])
  })

  it('routes Test Flow simulator down When True, When False, and Next Step for matching/non-matching/unset contact', () => {
    const condNode = node('cond', 'condition', {
      logic: 'and',
      conditions: [{ id: 'r1', attribute_id: 'city-attr-id', operator: 'equal', value: 'Mumbai' }],
    })
    const edges = [
      edge('e-true', 'cond', 'node-true', 'yes'),
      edge('e-false', 'cond', 'node-false', 'no'),
      edge('e-next', 'cond', 'node-next', 'next'),
    ]
    const emptyRes = { tagNames: {}, templates: {}, flowNames: {} }

    // (a) matching
    const ctxMatch = { ...emptyContext(), contact: { name: 'A', fields: { 'city-attr-id': 'Mumbai' }, tagIds: [] } }
    const pMatch = describeNode(condNode, ctxMatch, emptyRes)
    expect(pMatch.nextHandle).toBe('yes')
    expect(resolveNext(edges, 'cond', pMatch.nextHandle)).toBe('node-true')

    // (b) non-matching
    const ctxMismatch = { ...emptyContext(), contact: { name: 'B', fields: { 'city-attr-id': 'Delhi' }, tagIds: [] } }
    const pMismatch = describeNode(condNode, ctxMismatch, emptyRes)
    expect(pMismatch.nextHandle).toBe('no')
    expect(resolveNext(edges, 'cond', pMismatch.nextHandle)).toBe('node-false')

    // (c) unset
    const ctxUnset = { ...emptyContext(), contact: { name: 'C', fields: {}, tagIds: [] } }
    const pUnset = describeNode(condNode, ctxUnset, emptyRes)
    expect(pUnset.nextHandle).toBe('next')
    expect(resolveNext(edges, 'cond', pUnset.nextHandle)).toBe('node-next')
  })
})

describe('Removed Google Sheet and Meta CAPI nodes', () => {
  it('blocks publish and compiles removed actions to noop', () => {
    const nodes = [
      node('s', 'starting_step'),
      node('gs', 'google_sheet', { spreadsheet: 'leads' }),
      node('mc', 'meta_capi', { event_type: 'Purchase' }),
    ]
    const edges = [edge('e1', 's', 'gs'), edge('e2', 'gs', 'mc')]
    const issues = validateGraphConfig(nodes, edges)
    expect(issues.some((i) => i.path === 'nodes.gs' && /Removed node type/i.test(i.message))).toBe(true)
    expect(issues.some((i) => i.path === 'nodes.mc' && /Removed node type/i.test(i.message))).toBe(true)

    const compiled = compileGraphToSteps(nodes, edges)
    expect(compiled[0].step_type).toBe('noop')
    expect(compiled[1].step_type).toBe('noop')
  })
})
