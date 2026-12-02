import { FastifyPluginAsync } from 'fastify';
import { prisma } from '../config/prisma.js';
import { SettingsService } from '../services/settingsService.js';
import { AdminChatService } from '../services/adminChatService.js';
import { wahaClient } from '../services/wahaClient.js';

export const CANCELLED_ORDER_STATUSES = [
  'Returned',
  'returned',
  'RETURNED',
  'Cancelled',
  'cancelled',
  'CANCELLED',
  'Canceled',
  'canceled',
  'CANCELED',
  'Rejected',
  'rejected',
  'REJECTED',
  'Invalid',
  'invalid',
  'INVALID',
  'Failed',
  'failed',
  'FAILED',
  'Refunded',
  'refunded',
  'REFUNDED',
];

export function isCancelledOrderStatus(status?: string | null): boolean {
  if (!status) return false;
  return CANCELLED_ORDER_STATUSES.includes(status.trim());
}

export const darazPostbackRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * Helper to process incoming Daraz Affiliate Postback with full Macro Support
   */
  const handlePostback = async (request: any, reply: any) => {
    try {
      const params = {
        ...(request.query as Record<string, any>),
        ...(typeof request.body === 'object' && request.body !== null ? (request.body as Record<string, any>) : {}),
      };

      fastify.log.info({ params }, '[DarazPostback] Received S2S conversion event');

      // 1. Extract Order & Conversion Parameters from Daraz Macros
      const orderId = String(
        params.order_id ||
          params.orderId ||
          params.trade_id ||
          params.order_sn ||
          params.transaction_id ||
          params._p_transaction ||
          params.id ||
          `daraz_${Date.now()}`
      );

      // Check if this is a Daraz "Run Test" mock ping or raw template verification ping
      const isTestOrder =
        orderId.toLowerCase().includes('test') ||
        orderId.includes('{_p_') ||
        orderId.includes('{') ||
        String(params.amount || '').includes('{_p_') ||
        String(params.payout || '').includes('{_p_') ||
        String(params.sub_order_id || '').toLowerCase().includes('test');

      // If it's Daraz's connection test / template verification, return success immediately without creating dummy order
      if (isTestOrder) {
        fastify.log.info({ orderId }, '[DarazPostback] Acknowledged Daraz verification test ping without saving dummy order');
        return reply.status(200).send({
          code: 0,
          msg: 'success',
          data: 'success',
          success: true,
          message: 'Mock test verification acknowledged successfully',
          orderId: orderId,
        });
      }

      const subOrderId = params.sub_order_id || params._p_sub_transaction || null;
      const subAffId = params.sub_aff_id || null;
      const subId = params.sub_id || params.sub1 || params.sub_id1 || params.post_id || null;
      const language = params.language || params.sub_id2 || (subAffId?.includes('sin') ? 'SINHALA' : 'TAMIL');

      const itemId = params.item_id || params._p_purchased_item_id || params.itemId || params.sku || null;
      const sku = params.sku || params._p_sku_daraz || null;
      const itemName = params.item_name || params.itemName || params.product_name || params.title || null;

      const category1 = params.category1 || params._p_cate_name_lv1 || null;
      const category2 = params.category2 || params._p_cate_name_lv2 || null;

      const deviceOs = params.device_os || params._device_os || null;
      const platform = params.platform || params._p_platform || null;
      const isNewUser = params.is_new_user === '1' || params._p_new_user === '1';

      const commissionRate = parseFloat(params.commission_rate || params._p_com_rate || '0') || 0;

      const orderAmount =
        parseFloat(
          params.amount ||
            params.order_amount ||
            params.orderAmount ||
            params._p_pay_amount ||
            params._p_sub_order_amount ||
            params.price ||
            params.pay_price ||
            params.gmv ||
            '0'
        ) || 0;

      const commissionAmount =
        parseFloat(
          params.payout ||
            params.commission ||
            params.commission_amount ||
            params.commissionAmount ||
            params._p_payout ||
            params._p_cps_payout ||
            params.revenue ||
            '0'
        ) || 0;

      const currency = params.currency || params._p_currency || 'LKR';
      const status = params.status || params._p_status || params.type || 'Order';

      // 2. Check existing order & Resolve Associated Deal/Post in Database
      const existingOrder = await prisma.darazOrder.findUnique({
        where: { orderId },
      });

      const isNewOrder = !existingOrder;
      const wasCancelled = existingOrder ? isCancelledOrderStatus(existingOrder.status) : false;
      const isNowCancelled = isCancelledOrderStatus(status);

      let resolvedPostId: string | null = existingOrder?.postId || null;
      if (subId && typeof subId === 'string' && subId.trim().length > 0) {
        const matchingPost = await prisma.post.findUnique({
          where: { id: subId.trim() },
          select: { id: true, ordersCount: true, actualRevenue: true, actualCommission: true },
        });

        if (matchingPost) {
          resolvedPostId = matchingPost.id;
        }
      }

      if (resolvedPostId && !isTestOrder) {
        const matchingPost = await prisma.post.findUnique({
          where: { id: resolvedPostId },
          select: { id: true, ordersCount: true, actualRevenue: true, actualCommission: true },
        });

        if (matchingPost) {
          if (isNewOrder && !isNowCancelled) {
            // Brand new confirmed order -> increment Post attribution
            await prisma.post.update({
              where: { id: matchingPost.id },
              data: {
                ordersCount: { increment: 1 },
                actualRevenue: { increment: orderAmount },
                actualCommission: { increment: commissionAmount },
              },
            });
          } else if (!isNewOrder && !wasCancelled && isNowCancelled) {
            // Existing order got Cancelled / Returned -> deduct previously attributed amounts
            const revToDeduct = existingOrder.orderAmount || orderAmount;
            const commToDeduct = existingOrder.commissionAmount || commissionAmount;
            await prisma.post.update({
              where: { id: matchingPost.id },
              data: {
                ordersCount: Math.max(0, matchingPost.ordersCount - 1),
                actualRevenue: Math.max(0, matchingPost.actualRevenue - revToDeduct),
                actualCommission: Math.max(0, matchingPost.actualCommission - commToDeduct),
              },
            });
          } else if (!isNewOrder && wasCancelled && !isNowCancelled) {
            // Previously cancelled order was reinstated -> re-add attribution
            const revToAdd = orderAmount > 0 ? orderAmount : existingOrder.orderAmount;
            const commToAdd = commissionAmount > 0 ? commissionAmount : existingOrder.commissionAmount;
            await prisma.post.update({
              where: { id: matchingPost.id },
              data: {
                ordersCount: { increment: 1 },
                actualRevenue: { increment: revToAdd },
                actualCommission: { increment: commToAdd },
              },
            });
          }
        }
      }

      // 3. Upsert Order in Database
      const order = await prisma.darazOrder.upsert({
        where: { orderId },
        create: {
          orderId,
          subOrderId,
          subAffId,
          subId,
          postId: resolvedPostId,
          language,
          itemId,
          sku,
          itemName,
          category1,
          category2,
          deviceOs,
          platform,
          isNewUser,
          commissionRate,
          orderAmount,
          commissionAmount,
          currency,
          status,
          rawPayload: params,
        },
        update: {
          status,
          postId: resolvedPostId || undefined,
          subOrderId: subOrderId || undefined,
          category1: category1 || undefined,
          category2: category2 || undefined,
          deviceOs: deviceOs || undefined,
          platform: platform || undefined,
          orderAmount: orderAmount > 0 ? orderAmount : undefined,
          commissionAmount: commissionAmount > 0 ? commissionAmount : undefined,
          rawPayload: params,
        },
      });

      fastify.log.info(
        `[DarazPostback] Upserted order ${orderId} (Status: ${status}, New: ${isNewOrder}, Cancelled: ${isNowCancelled}, Comm: ${commissionAmount} ${currency}, Post: ${resolvedPostId || 'None'})`
      );

      // 4. Notify Admin on WhatsApp in Real-Time (Skip automated spam on test orders)
      if (!isTestOrder) {
        try {
          let adminChatId = await AdminChatService.getAdminChatId();
          if (!adminChatId) {
            const fallbackPhone = await SettingsService.get('authorizedAdminPhone');
            if (fallbackPhone) {
              const cleanPhone = fallbackPhone.replace(/\D/g, '');
              adminChatId = cleanPhone.includes('@') ? cleanPhone : `${cleanPhone}@c.us`;
            }
          }

          if (adminChatId) {
            const effectiveAmount = orderAmount > 0 ? orderAmount : existingOrder?.orderAmount || 0;
            const effectiveComm = commissionAmount > 0 ? commissionAmount : existingOrder?.commissionAmount || 0;
            const amountFormatted = effectiveAmount > 0 ? `Rs. ${effectiveAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}` : '—';
            const commFormatted = effectiveComm > 0 ? `Rs. ${effectiveComm.toLocaleString('en-US', { minimumFractionDigits: 2 })}` : '—';
            const rateFormatted = commissionRate > 0 ? ` (${(commissionRate * 100).toFixed(1)}%)` : '';
            const resolvedLang = language || existingOrder?.language || 'TAMIL';
            const channelText = resolvedLang === 'SINHALA' ? 'KH Daraz [SINHALA]' : 'KH Daraz [TAMIL]';
            const resolvedOs = deviceOs || existingOrder?.deviceOs;
            const resolvedPlatform = platform || existingOrder?.platform;
            const deviceText = resolvedOs ? `${resolvedOs} (${resolvedPlatform || 'App'})` : 'Mobile/App';
            const resolvedItem = itemName || existingOrder?.itemName;
            const resolvedCat1 = category1 || existingOrder?.category1;
            const resolvedCat2 = category2 || existingOrder?.category2;

            let headerTitle = '🎉 *புதிய Daraz ஆர்டர் பதிவாகியுள்ளது!*';
            let footerNote = '_Daraz Affiliate Real-time Webhook_';

            if (isNowCancelled) {
              headerTitle = '❌ *Daraz ஆர்டர் ரத்து / Return செய்யப்பட்டது!*';
              footerNote = '💡 _இந்த ஆர்டருக்கான கமிஷன் Dashboard கணக்கிலிருந்து கழிக்கப்பட்டது._';
            } else if (!isNewOrder) {
              headerTitle = `🔄 *Daraz ஆர்டர் நிலை மாற்றம் (${existingOrder.status} ➡️ ${status})*`;
            }

            const alertMsg =
              `${headerTitle}\n\n` +
              `📦 *Order ID:* \`${orderId}\`\n` +
              (resolvedItem ? `🛍️ *பொருள்:* ${resolvedItem}\n` : '') +
              (resolvedCat1 ? `📂 *பிரிவு:* ${resolvedCat1}${resolvedCat2 ? ` > ${resolvedCat2}` : ''}\n` : '') +
              `💰 *விற்பனை தொகை:* ${amountFormatted}\n` +
              `💵 *${isNowCancelled ? 'கழிக்கப்பட்ட கமிஷன்' : 'உங்கள் கமிஷன்'}:* ${isNowCancelled ? '-' : ''}${commFormatted}${rateFormatted}\n` +
              `👥 *சேனல்:* ${channelText}\n` +
              `📱 *சாதனம்:* ${deviceText}\n` +
              (isNewUser ? `⭐ *வாடிக்கையாளர்:* புதிய பயனர் (New User!)\n` : '') +
              `⚡ *நிலை:* ${status}\n\n` +
              footerNote;

            await wahaClient.sendTextMessage(adminChatId, alertMsg);
            fastify.log.info(`[DarazPostback] Sent WhatsApp alert to Admin (${adminChatId}) for order ${orderId}`);
          } else {
            fastify.log.warn('[DarazPostback] Admin phone not configured in SystemSetting (adminPhone); skipping WhatsApp alert.');
          }
        } catch (notifyErr: any) {
          fastify.log.warn(`[DarazPostback] WhatsApp admin notification failed: ${notifyErr.message}`);
        }
      }

      return reply.status(200).send({
        code: 0,
        msg: 'success',
        data: 'success',
        success: true,
        message: isTestOrder ? 'Mock test verification acknowledged successfully' : 'Postback processed successfully',
        orderId: order.orderId,
      });
    } catch (err: any) {
      fastify.log.error(err, '[DarazPostback] Error handling postback');
      // Always return 200 to prevent Daraz S2S retry storm in case of non-fatal payload parsing
      return reply.status(200).send({ success: false, error: err.message });
    }
  };

  /**
   * Daraz Affiliate Webhook: GET & POST
   */
  fastify.get('/api/webhooks/daraz/postback', handlePostback);
  fastify.post('/api/webhooks/daraz/postback', handlePostback);

  /**
   * GET /api/orders
   * Retrieve real Daraz orders captured via Postback
   */
  fastify.get('/api/orders', async (request, reply) => {
    try {
      const orders = await prisma.darazOrder.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          post: {
            select: {
              id: true,
              mediaUrl: true,
              rawPayload: true,
            },
          },
        },
      });

      const totalOrders = await prisma.darazOrder.count();
      const confirmedOrders = await prisma.darazOrder.count({
        where: {
          status: { notIn: CANCELLED_ORDER_STATUSES },
        },
      });

      const totals = await prisma.darazOrder.aggregate({
        where: {
          status: { notIn: CANCELLED_ORDER_STATUSES },
        },
        _sum: {
          orderAmount: true,
          commissionAmount: true,
        },
      });

      return reply.send({
        success: true,
        totalOrders,
        confirmedOrders,
        totalSalesVolume: totals._sum.orderAmount || 0,
        totalRealCommission: totals._sum.commissionAmount || 0,
        orders,
      });
    } catch (err: any) {
      fastify.log.error(err);
      return reply.status(500).send({ success: false, error: err.message });
    }
  });
};
