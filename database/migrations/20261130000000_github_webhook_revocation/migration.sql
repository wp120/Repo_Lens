-- Phase 7: webhook delivery ledger, installation state, and per-installation
-- repository access metadata. Additive only; no changes to search_vector.

ALTER TABLE "github_app_installations"
  ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "uninstalled_at" TIMESTAMPTZ(6);

ALTER TABLE "repositories"
  ADD COLUMN "is_private" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "github_installation_repositories" (
    "id" UUID NOT NULL,
    "installation_ref_id" UUID NOT NULL,
    "github_repo_id" BIGINT NOT NULL,
    "is_accessible" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_installation_repositories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "github_installation_repositories_installation_ref_id_github_repo_id_key" ON "github_installation_repositories"("installation_ref_id", "github_repo_id");
CREATE INDEX "github_installation_repositories_github_repo_id_idx" ON "github_installation_repositories"("github_repo_id");

ALTER TABLE "github_installation_repositories"
  ADD CONSTRAINT "github_installation_repositories_installation_ref_id_fkey"
  FOREIGN KEY ("installation_ref_id") REFERENCES "github_app_installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "github_webhook_deliveries" (
    "delivery_id" VARCHAR(64) NOT NULL,
    "event" VARCHAR(64) NOT NULL,
    "action" VARCHAR(64),
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "github_webhook_deliveries_pkey" PRIMARY KEY ("delivery_id")
);

CREATE INDEX "github_webhook_deliveries_status_idx" ON "github_webhook_deliveries"("status");
