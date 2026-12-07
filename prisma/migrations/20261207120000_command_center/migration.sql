-- KickShot Command Center: the stored inbox (every DM and comment on a
-- connected account, plus the account's own DM echoes) and the per-account
-- away message with its once-per-person-per-cooldown log. Additive only.

-- CreateEnum
CREATE TYPE "InboxKind" AS ENUM ('DM', 'COMMENT');

-- CreateEnum
CREATE TYPE "InboxDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateTable
CREATE TABLE "InboxItem" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "kind" "InboxKind" NOT NULL,
    "direction" "InboxDirection" NOT NULL,
    "externalId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "contactUsername" TEXT,
    "text" TEXT NOT NULL,
    "mediaId" TEXT,
    "hasAttachment" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutoReplyRule" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "message" TEXT NOT NULL,
    "cooldownHours" INTEGER NOT NULL DEFAULT 24,
    "skipWhenRelayed" BOOLEAN NOT NULL DEFAULT true,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutoReplyRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutoReplyLog" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutoReplyLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InboxItem_workspaceId_occurredAt_idx" ON "InboxItem"("workspaceId", "occurredAt");

-- CreateIndex
CREATE INDEX "InboxItem_instagramAccountId_contactId_idx" ON "InboxItem"("instagramAccountId", "contactId");

-- CreateIndex
CREATE UNIQUE INDEX "InboxItem_instagramAccountId_externalId_key" ON "InboxItem"("instagramAccountId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "AutoReplyRule_instagramAccountId_key" ON "AutoReplyRule"("instagramAccountId");

-- CreateIndex
CREATE INDEX "AutoReplyRule_workspaceId_idx" ON "AutoReplyRule"("workspaceId");

-- CreateIndex
CREATE INDEX "AutoReplyLog_ruleId_contactId_createdAt_idx" ON "AutoReplyLog"("ruleId", "contactId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AutoReplyLog_ruleId_messageId_key" ON "AutoReplyLog"("ruleId", "messageId");

-- AddForeignKey
ALTER TABLE "InboxItem" ADD CONSTRAINT "InboxItem_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxItem" ADD CONSTRAINT "InboxItem_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutoReplyRule" ADD CONSTRAINT "AutoReplyRule_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutoReplyRule" ADD CONSTRAINT "AutoReplyRule_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutoReplyLog" ADD CONSTRAINT "AutoReplyLog_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "AutoReplyRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;
