-- CreateTable
CREATE TABLE "Destination" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "productCode" TEXT NOT NULL PRIMARY KEY,
    "destinationId" TEXT NOT NULL,
    "productType" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "netPriceUsdCents" INTEGER NOT NULL,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "dataLimited" BOOLEAN NOT NULL,
    "dataTotalMb" INTEGER,
    "dailyHighSpeedMb" INTEGER,
    "unlimited" BOOLEAN NOT NULL DEFAULT false,
    "dataKey" TEXT NOT NULL,
    "dataLabel" TEXT NOT NULL,
    "activeType" TEXT NOT NULL,
    "periodType" INTEGER,
    "cardType" TEXT,
    "limitSpeed" TEXT,
    "ruleDesc" TEXT,
    "providerModifiedAt" DATETIME,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "lastSyncedAt" DATETIME NOT NULL,
    "raw" TEXT NOT NULL,
    CONSTRAINT "ProviderProduct_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Shop" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "channel" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "externalShopId" TEXT,
    "region" TEXT NOT NULL DEFAULT 'MY',
    "currency" TEXT NOT NULL DEFAULT 'MYR'
);

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "markup" TEXT NOT NULL,
    "usdToMyr" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shopId" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "productType" TEXT NOT NULL,
    "groupKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier2Name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "externalItemId" TEXT,
    "publishedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Listing_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Listing_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ListingVariation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "listingId" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "productCode" TEXT NOT NULL,
    "tier1Index" INTEGER NOT NULL,
    "tier1Label" TEXT NOT NULL,
    "tier2Index" INTEGER NOT NULL,
    "tier2Label" TEXT NOT NULL,
    "sellerSku" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "priceOverrideSen" INTEGER,
    "pushedPriceSen" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "ListingVariation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ListingVariation_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ListingVariation_productCode_fkey" FOREIGN KEY ("productCode") REFERENCES "ProviderProduct" ("productCode") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PriceChange" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "variationId" TEXT NOT NULL,
    "oldSen" INTEGER,
    "newSen" INTEGER,
    "changedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PriceChange_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderNo" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "channelStatus" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "itemsTotalSen" INTEGER NOT NULL,
    "placedAt" DATETIME NOT NULL,
    "paidAt" DATETIME,
    "raw" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Order_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "externalLineId" TEXT NOT NULL,
    "variationId" TEXT,
    "productCode" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceSen" INTEGER NOT NULL,
    CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "ListingVariation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderItemId" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "productCode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "costUsdCents" INTEGER,
    "usdToMyr" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "providerOrderNo" TEXT,
    "latestActivationTime" DATETIME,
    "providerOrderStatus" TEXT,
    "profileState" TEXT,
    "activatedAt" DATETIME,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME,
    "failureReason" TEXT,
    "issuedAt" DATETIME,
    "deliveredAt" DATETIME,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProviderPurchase" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "esimUnitId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "providerOrderNo" TEXT,
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" DATETIME,
    CONSTRAINT "ProviderPurchase_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "reason" TEXT,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "buyerRefundSen" INTEGER NOT NULL,
    "requestedAt" DATETIME NOT NULL,
    "decidedAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RefundLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "refundId" TEXT NOT NULL,
    "esimUnitId" TEXT NOT NULL,
    "activeUnitId" TEXT,
    "buyerRefundSen" INTEGER NOT NULL,
    "unitStateAtRefund" TEXT NOT NULL,
    "daysUsedAtRefund" INTEGER,
    "providerCreditUsdCents" INTEGER,
    "providerCreditRecordedAt" DATETIME,
    "providerCreditRecordedBy" TEXT,
    "providerCreditNote" TEXT,
    CONSTRAINT "RefundLine_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RefundLine_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amountSen" INTEGER NOT NULL,
    "originalCurrency" TEXT NOT NULL,
    "originalMinor" INTEGER NOT NULL,
    "fxRate" TEXT,
    "source" TEXT NOT NULL,
    "externalRef" TEXT NOT NULL,
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LedgerEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "signatureValid" BOOLEAN NOT NULL,
    "receivedCount" INTEGER NOT NULL DEFAULT 1,
    "processedAt" DATETIME,
    "outcome" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OutboxJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "runAfter" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationId_productType_idx" ON "ProviderProduct"("destinationId", "productType");

-- CreateIndex
CREATE UNIQUE INDEX "Shop_channel_externalShopId_key" ON "Shop"("channel", "externalShopId");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_shopId_groupKey_key" ON "Listing"("shopId", "groupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_shopId_externalItemId_key" ON "Listing"("shopId", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_listingId_tier1Index_tier2Index_key" ON "ListingVariation"("listingId", "tier1Index", "tier2Index");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_shopId_productCode_key" ON "ListingVariation"("shopId", "productCode");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_shopId_sellerSku_key" ON "ListingVariation"("shopId", "sellerSku");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_shopId_externalSkuId_key" ON "ListingVariation"("shopId", "externalSkuId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_orderNo_key" ON "Order"("orderNo");

-- CreateIndex
CREATE INDEX "Order_placedAt_idx" ON "Order"("placedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_shopId_externalOrderId_key" ON "Order"("shopId", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_externalLineId_key" ON "OrderItem"("orderId", "externalLineId");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_iccid_key" ON "EsimUnit"("iccid");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE INDEX "EsimUnit_status_nextAttemptAt_idx" ON "EsimUnit"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_idempotencyKey_key" ON "ProviderPurchase"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_channelOrderNo_key" ON "ProviderPurchase"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_providerOrderNo_key" ON "ProviderPurchase"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_esimUnitId_attemptNo_key" ON "ProviderPurchase"("esimUnitId", "attemptNo");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_orderId_externalRefundId_key" ON "Refund"("orderId", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundLine_activeUnitId_key" ON "RefundLine"("activeUnitId");

-- CreateIndex
CREATE INDEX "RefundLine_esimUnitId_idx" ON "RefundLine"("esimUnitId");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_externalRef_key" ON "LedgerEntry"("externalRef");

-- CreateIndex
CREATE INDEX "LedgerEntry_orderId_idx" ON "LedgerEntry"("orderId");

-- CreateIndex
CREATE INDEX "LedgerEntry_occurredAt_idx" ON "LedgerEntry"("occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_dedupeKey_key" ON "InboundEvent"("dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxJob_dedupeKey_key" ON "OutboxJob"("dedupeKey");

-- CreateIndex
CREATE INDEX "OutboxJob_status_runAfter_idx" ON "OutboxJob"("status", "runAfter");
