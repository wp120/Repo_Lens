-- AlterTable
ALTER TABLE "users"
    ADD COLUMN     "demo_lease_id" UUID,
    ADD COLUMN     "demo_lease_expires_at" TIMESTAMPTZ(6);
