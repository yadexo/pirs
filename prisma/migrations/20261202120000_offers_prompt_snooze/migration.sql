-- "Not now" on the offers question shown after a client turns notifications
-- on: the question is not asked again before this time. Nullable and empty
-- for everyone, so nothing about existing clients changes.
ALTER TABLE "CustomerProfile" ADD COLUMN "offersPromptSnoozedUntil" TIMESTAMP(3);
