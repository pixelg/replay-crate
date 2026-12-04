-- Why each API is paused (#388), for the Background work page: a Retry-After, a refusal, or the
-- job lanes' circuit breaker. Additive; null for pauses recorded before it.
ALTER TABLE "call_budgets" ADD COLUMN "paused_reason" text;
