-- CreateTable
CREATE TABLE "ProcessedMessage" (
    "accountEmail" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "parserVersion" INTEGER NOT NULL,
    "facturas" JSONB NOT NULL,
    "fallidas" JSONB NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessedMessage_pkey" PRIMARY KEY ("accountEmail","direction","messageId")
);

-- AddForeignKey
ALTER TABLE "ProcessedMessage" ADD CONSTRAINT "ProcessedMessage_accountEmail_fkey" FOREIGN KEY ("accountEmail") REFERENCES "GmailAccount"("email") ON DELETE CASCADE ON UPDATE CASCADE;

