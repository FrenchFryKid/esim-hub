/**
 * The external systems a service talks to, passed in explicitly so tests and the demo can swap
 * the real HTTP clients for in-memory fakes.
 */
import type { PrismaClient } from '@prisma/client';
import { config } from './config';
import { prisma } from './db';
import { HttpProviderClient, MockProviderClient, ProviderApi } from './integrations/provider/client';
import { HttpShopeeClient, MockShopeeClient, ShopeeApi } from './integrations/shopee/client';
import { HttpLazadaClient, LazadaApi, MockLazadaClient } from './integrations/lazada/client';
import { EsimDelivery, StubDelivery } from './orders/delivery';

export interface Deps {
  db: PrismaClient;
  provider: ProviderApi;
  shopee: ShopeeApi;
  lazada: LazadaApi;
  delivery: EsimDelivery;
  now: () => Date;
}

export function createDeps(overrides: Partial<Deps> = {}): Deps {
  const mock = config.integrationMode === 'mock';
  return {
    db: prisma,
    provider: mock ? MockProviderClient.fromFile(config.provider.catalogueFile) : new HttpProviderClient(config.provider),
    shopee: mock ? new MockShopeeClient() : new HttpShopeeClient(config.shopee),
    lazada: mock ? new MockLazadaClient() : new HttpLazadaClient(config.lazada),
    delivery: new StubDelivery(true),
    now: () => new Date(),
    ...overrides,
  };
}
