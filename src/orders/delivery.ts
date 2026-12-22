/**
 * How an issued eSIM reaches the buyer. A stub: in production this would be
 *  - website: an email with the QR image (rendered from the LPA string) + the order page
 *  - Shopee:  a Shopee chat message (sellerchat API) with the QR, then ship_order for the
 *             virtual "shipment" so the order can complete
 *  - Lazada:  an IM message / email, then the digital-goods "ready to ship" + "delivered" calls
 * Only non-revoked units are ever passed in: the fulfilment service filters them.
 */
import type { Channel } from '@prisma/client';

export interface DeliveryMessage {
  channel: Channel;
  orderNo: string;
  externalOrderId: string;
  buyerEmail: string | null;
  esims: { unitId: string; iccid: string; qrCode: string; productCode: string }[];
}

export interface EsimDelivery {
  deliver(msg: DeliveryMessage): Promise<void>;
}

export class StubDelivery implements EsimDelivery {
  readonly sent: DeliveryMessage[] = [];
  constructor(private readonly log = false) {}
  async deliver(msg: DeliveryMessage) {
    this.sent.push(msg);
    if (this.log) {
      for (const e of msg.esims) console.log(`[delivery:${msg.channel}] ${msg.orderNo} -> ${msg.buyerEmail ?? 'channel chat'}: ${e.iccid} ${e.qrCode}`);
    }
  }
}
