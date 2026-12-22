-- AlterTable
ALTER TABLE "ProcessedMessage" ADD COLUMN     "addresses" TEXT[] DEFAULT ARRAY[]::TEXT[];
