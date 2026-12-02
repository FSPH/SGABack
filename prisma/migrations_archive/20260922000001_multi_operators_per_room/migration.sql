-- AlterTable
ALTER TABLE "rooms" ADD COLUMN "max_operators" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "room_occupancies" (
    "id" SERIAL NOT NULL,
    "room_id" INTEGER NOT NULL,
    "operator_id" INTEGER NOT NULL,
    "operator_name" TEXT,
    "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_occupancies_pkey" PRIMARY KEY ("id")
);

-- Migrate existing single-operator occupancy into room_occupancies
INSERT INTO "room_occupancies" ("room_id", "operator_id", "operator_name", "claimed_at", "createdAt", "updatedAt")
SELECT "id", "operator_id", "operator_name", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "rooms"
WHERE "operator_id" IS NOT NULL;

-- CreateIndex
CREATE INDEX "room_occupancies_room_id_idx" ON "room_occupancies"("room_id");

-- CreateIndex
CREATE INDEX "room_occupancies_operator_id_idx" ON "room_occupancies"("operator_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_occupancies_room_id_operator_id_key" ON "room_occupancies"("room_id", "operator_id");

-- AddForeignKey
ALTER TABLE "room_occupancies" ADD CONSTRAINT "room_occupancies_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Drop legacy single-occupant columns
ALTER TABLE "rooms" DROP COLUMN IF EXISTS "operator_id";
ALTER TABLE "rooms" DROP COLUMN IF EXISTS "operator_name";
