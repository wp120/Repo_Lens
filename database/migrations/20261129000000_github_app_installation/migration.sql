-- CreateTable
CREATE TABLE "github_app_installations" (
    "id" UUID NOT NULL,
    "installation_id" BIGINT NOT NULL,
    "user_id" UUID NOT NULL,
    "github_connection_id" UUID NOT NULL,
    "github_user_id" BIGINT NOT NULL,
    "account_id" BIGINT NOT NULL,
    "account_login" VARCHAR(255) NOT NULL,
    "account_type" VARCHAR(32) NOT NULL,
    "repository_selection" VARCHAR(16) NOT NULL,
    "permissions" JSONB NOT NULL,
    "github_created_at" TIMESTAMPTZ(6) NOT NULL,
    "github_updated_at" TIMESTAMPTZ(6) NOT NULL,
    "suspended_at" TIMESTAMPTZ(6),
    "suspended_by" VARCHAR(255),
    "is_suspended" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "github_app_installations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_app_installations_installation_id_key" ON "github_app_installations"("installation_id");

-- CreateIndex
CREATE INDEX "github_app_installations_user_id_idx" ON "github_app_installations"("user_id");

-- CreateIndex
CREATE INDEX "github_app_installations_github_connection_id_idx" ON "github_app_installations"("github_connection_id");

-- AddForeignKey
ALTER TABLE "github_app_installations" ADD CONSTRAINT "github_app_installations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_app_installations" ADD CONSTRAINT "github_app_installations_github_connection_id_fkey" FOREIGN KEY ("github_connection_id") REFERENCES "github_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
