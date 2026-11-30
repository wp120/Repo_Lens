-- Phase 7: distinguish repositories ingested with installation authorization
-- from public repositories that merely appear in an installation's listing.
-- Additive only; no changes to search_vector.

ALTER TABLE "github_installation_repositories"
  ADD COLUMN "is_private" BOOLEAN NOT NULL DEFAULT false;
