import type { Logger } from '@saga/observability';
import { envString, serviceRequest, ValidationError } from '@saga/shared';

const INVENTORY_URL = envString('INVENTORY_SERVICE_URL', 'http://localhost:3002');

export interface PricedSku {
  sku: string;
  productName: string;
  unitPriceCents: number;
  currency: string;
}

/**
 * order-service needs product names and prices. It does not own them.
 *
 * In a monolith this line would have been a JOIN:
 *
 *     SELECT o.*, p.name, p.price
 *       FROM orders o JOIN products p ON p.sku = o.sku
 *
 * Here it is a network call, and every single property of that JOIN is gone:
 *
 *   - It can fail.               A JOIN cannot.
 *   - It can time out.           A JOIN cannot.
 *   - It costs milliseconds.     A JOIN costs microseconds.
 *   - It returns a SNAPSHOT.     By the time we commit the order, the price
 *                                may already have changed. There is no shared
 *                                transaction to hold that read stable.
 *
 * That last point is worth sitting with, because it is the first crack in the
 * foundation. Even this read -- the easy, harmless-looking direction of
 * cross-service communication -- has already given up isolation. Phase 2 gives
 * up atomicity too, and then we are properly in trouble.
 */
export async function fetchPrices(skus: string[], logger: Logger): Promise<Map<string, PricedSku>> {
  const response = await serviceRequest<{ prices: PricedSku[]; unknownSkus: string[] }>({
    method: 'POST',
    url: `${INVENTORY_URL}/catalog/price-quote`,
    body: { skus },
    target: 'inventory-service',
    timeoutMs: 2_000,
    logger,
  });

  if (response.unknownSkus.length > 0) {
    // inventory-service is the authority on what a valid SKU is. We simply
    // relay its verdict; guessing would mean two services disagreeing about
    // what exists.
    throw new ValidationError(`Unknown SKU(s): ${response.unknownSkus.join(', ')}`, {
      unknownSkus: response.unknownSkus,
    });
  }

  return new Map(response.prices.map((p) => [p.sku, p]));
}
