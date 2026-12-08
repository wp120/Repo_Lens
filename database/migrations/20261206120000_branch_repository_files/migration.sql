-- CreateTable
CREATE TABLE "branch_repository_files" (
    "id" UUID NOT NULL,
    "branch_index_id" UUID NOT NULL,
    "ingestion_attempt" INTEGER NOT NULL,
    "file_path" VARCHAR(1024) NOT NULL,
    "blob_sha" VARCHAR(40),
    "size_bytes" INTEGER,
    "is_indexable" BOOLEAN NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "branch_repository_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "branch_repository_files_branch_attempt_idx" ON "branch_repository_files"("branch_index_id", "ingestion_attempt");

-- CreateIndex
CREATE INDEX "branch_repository_files_branch_active_idx" ON "branch_repository_files"("branch_index_id", "is_active");

-- CreateIndex
CREATE INDEX "branch_repository_files_branch_attempt_indexable_idx" ON "branch_repository_files"("branch_index_id", "ingestion_attempt", "is_indexable");

-- CreateIndex
CREATE UNIQUE INDEX "branch_repository_files_attempt_path_uidx" ON "branch_repository_files"("branch_index_id", "ingestion_attempt", "file_path");

-- AddForeignKey
ALTER TABLE "branch_repository_files" ADD CONSTRAINT "branch_repository_files_branch_index_id_fkey" FOREIGN KEY ("branch_index_id") REFERENCES "branch_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
