-- The platform's own privacy notice and terms (AgencySettings), edited at
-- /agency/white-label. Two nullable columns: additive, safe before the deploy.
ALTER TABLE "AgencySettings" ADD COLUMN "privacyContent" TEXT;
ALTER TABLE "AgencySettings" ADD COLUMN "termsContent" TEXT;
