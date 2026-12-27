-- ============================================================
-- 063_automation_condition_next_handle.sql
--
-- Allow the Condition node's third output handle ('next' — "Next Step")
-- across automation_edges, automation_steps, and
-- automation_pending_executions so unevaluable conditions (missing
-- attribute value or non-numeric comparison) route cleanly instead of
-- stalling or treating missing data as false.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. automation_edges.source_handle
ALTER TABLE public.automation_edges
  DROP CONSTRAINT IF EXISTS automation_edges_source_handle_check;
ALTER TABLE public.automation_edges
  ADD CONSTRAINT automation_edges_source_handle_check
  CHECK (source_handle IN ('yes', 'no', 'next'));

-- 2. automation_steps.branch
ALTER TABLE public.automation_steps
  DROP CONSTRAINT IF EXISTS automation_steps_branch_check;
ALTER TABLE public.automation_steps
  ADD CONSTRAINT automation_steps_branch_check
  CHECK (branch IN ('yes', 'no', 'next'));

-- 3. automation_pending_executions.branch
ALTER TABLE public.automation_pending_executions
  DROP CONSTRAINT IF EXISTS automation_pending_executions_branch_check;
ALTER TABLE public.automation_pending_executions
  ADD CONSTRAINT automation_pending_executions_branch_check
  CHECK (branch IN ('yes', 'no', 'next'));
