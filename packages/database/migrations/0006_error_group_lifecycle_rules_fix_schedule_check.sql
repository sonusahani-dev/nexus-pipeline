-- 0006 follow-up (task 3.6 defect fix, found by the migration test suite): a scheduled rule must carry BOTH window_seconds and
-- eval_interval_seconds. In 0006 the scheduled branch of the CHECK evaluated to NULL (which a CHECK treats as PASS) when either column was NULL,
-- so a threshold or metric rule could be stored that the sweeper (which treats "eval_interval_seconds IS NOT NULL" as "scheduled", see
-- list_rule_tenants) would silently never evaluate.
-- 0006 is already applied and is never edited (forward-only rule), so the correction is this separate migration. It is named so that it
-- sorts directly after 0006 and before 0007 (incidents): the approved migration numbering is unchanged.

DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
  WHERE conrelid = 'public.rules'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%eval_interval_seconds >= 30%';
  IF c IS NULL THEN RAISE EXCEPTION 'expected the 0006 window/interval CHECK on public.rules was not found'; END IF;
  EXECUTE format('ALTER TABLE public.rules DROP CONSTRAINT %I', c);
END $$;

ALTER TABLE public.rules ADD CONSTRAINT rules_schedule_chk CHECK (
  (condition_type IN ('new_error_group', 'error_regression', 'deployment_failed') AND window_seconds IS NULL AND eval_interval_seconds IS NULL)
  OR (condition_type IN ('error_count_threshold', 'metric_threshold')
      AND window_seconds IS NOT NULL AND eval_interval_seconds IS NOT NULL
      AND window_seconds BETWEEN 30 AND 86400 AND eval_interval_seconds >= 30)
);

-- Rollback note: ALTER TABLE public.rules DROP CONSTRAINT rules_schedule_chk; then re-add the 0006 CHECK (not recommended: it re-opens the defect).
