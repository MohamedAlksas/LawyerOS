-- CreateTable
CREATE TABLE "remembered_browser" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "credentialVersion" INTEGER NOT NULL DEFAULT 1,
    "deviceLabel" TEXT NOT NULL,
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "authMethod" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "remembered_browser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "remembered_browser_session" (
    "sessionId" TEXT NOT NULL,
    "rememberedBrowserId" TEXT NOT NULL,
    "freshUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "remembered_browser_session_pkey" PRIMARY KEY ("sessionId")
);

-- CreateIndex
CREATE UNIQUE INDEX "remembered_browser_tokenHash_key" ON "remembered_browser"("tokenHash");

-- CreateIndex
CREATE INDEX "remembered_browser_userId_idx" ON "remembered_browser"("userId");

-- CreateIndex
CREATE INDEX "remembered_browser_userId_revokedAt_expiresAt_idx" ON "remembered_browser"("userId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "remembered_browser_session_rememberedBrowserId_idx" ON "remembered_browser_session"("rememberedBrowserId");

-- AddForeignKey
ALTER TABLE "remembered_browser" ADD CONSTRAINT "remembered_browser_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remembered_browser_session" ADD CONSTRAINT "remembered_browser_session_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remembered_browser_session" ADD CONSTRAINT "remembered_browser_session_rememberedBrowserId_fkey" FOREIGN KEY ("rememberedBrowserId") REFERENCES "remembered_browser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
