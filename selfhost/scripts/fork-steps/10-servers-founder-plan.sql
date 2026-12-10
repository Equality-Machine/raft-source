-- This fork (PR-A): every Server is on the internal `founder` plan, which no limit applies to:
-- full history for people and agents, no monthly upload quota, 200MB per file, agents can move
-- between computers, channels are never frozen, Pro themes. resolveServerBillingPlanSource
-- (shared/src/serverBillingEntitlement.ts) ranks this internal plan above subscriptions, AppSumo
-- and prepaid time, so nothing else overrides it. Runs on every deploy, so a Server created
-- since the last one is covered too.
UPDATE servers SET plan = 'founder', plan_downgraded_at = NULL WHERE plan <> 'founder' OR plan_downgraded_at IS NOT NULL;
