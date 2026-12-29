import type { FilterQuery } from 'mongoose';
import { Payment, type IPayment, type PaymentDocument } from './payment.model';
import { Invoice, type InvoiceDocument } from './invoice.model';
import { Subscription } from '../memberships/subscription.model';
import { MembershipPlan } from '../memberships/membershipPlan.model';
import { User, type UserDocument } from '../users/user.model';
import { Gym } from '../gyms/gym.model';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { ROLES, PAYMENT_STATUS, PAYMENT_PURPOSE, SUBSCRIPTION_STATUS, INVOICE_STATUS, CURRENCY } from '../../config/constants';
import { parseListQuery } from '../../utils/pagination';
import { numericId } from '../../utils/ids';
import { getPaymentGateway } from '../../services/payments/index';
import { membershipService } from '../memberships/membership.service';
import { notificationService } from '../notifications/notification.service';
import { logger } from '../../config/logger';
import {
  buildReceiptPdf,
  formatInrFromPaise,
  formatReceiptDate,
  type ReceiptPdfLine,
} from '../../utils/receiptPdf';
import type { Ctx, Paginated } from '../../types/index';
import type { CheckoutInput, VerifyInput, ListQuery } from './payment.validators';

export type PaymentReceiptListItem = {
  _id: string;
  receiptNumber: string;
  memberName: string;
  memberEmail?: string;
  description: string;
  amountPaise: number;
  currency: string;
  status: string;
  provider: string;
  orderId?: string;
  paymentId?: string;
  paidAt?: string;
  createdAt: string;
  purpose: string;
};

export type PaymentReceiptFile = {
  filename: string;
  mime: 'application/pdf';
  base64: string;
};

/** Razorpay webhook event shape (only the fields we consume). */
interface RazorpayWebhookEvent {
  event: string;
  payload?: { payment?: { entity?: { id: string; order_id: string } } };
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function requireTenant(ctx: Ctx): string {
  if (!ctx.tenantId) throw ApiError.badRequest('A gym context is required');
  return ctx.tenantId;
}

export const paymentService = {
  /** Start a checkout for a membership plan: pending subscription + gateway order. */
  async checkout(ctx: Ctx, { planId, memberId }: CheckoutInput) {
    const gym = requireTenant(ctx);
    const gateway = getPaymentGateway();

    const member: UserDocument | null =
      ctx.user.role === ROLES.MEMBER
        ? ctx.user
        : await User.findOne({ _id: memberId, gym, role: ROLES.MEMBER, deletedAt: null });
    if (!member) throw ApiError.notFound('Member not found in this gym');

    const plan = await MembershipPlan.findOne({ _id: planId, $or:[{gym},{sharedWith:gym,isActive:true}], deletedAt: null });
    if (!plan) throw ApiError.notFound('Plan not found');

    const now = new Date();
    // Extend from remaining endDate so online renew keeps unused days without a coverage gap.
    const currentActive = await Subscription.findOne({
      gym,
      member: member._id,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      endDate: { $gte: now },
    })
      .select('endDate')
      .lean();
    const start = now;
    const end =
      currentActive?.endDate && currentActive.endDate > now
        ? addDays(new Date(currentActive.endDate), plan.durationDays)
        : addDays(start, plan.durationDays);
    const sub = await Subscription.create({
      gym,
      member: member._id,
      plan: plan._id,
      planSnapshot: { name: plan.name, durationDays: plan.durationDays, pricePaise: plan.pricePaise },
      startDate: start,
      endDate: end,
      status: SUBSCRIPTION_STATUS.PENDING,
    });

    const order = await gateway.createOrder({
      amountPaise: plan.pricePaise,
      currency: CURRENCY,
      receipt: `sub_${sub._id}`,
      notes: { gymId: gym, subscriptionId: String(sub._id) },
    });

    const payment = await Payment.create({
      gym,
      member: member._id,
      subscription: sub._id,
      provider: env.payments.gateway,
      orderId: order.id,
      amountPaise: plan.pricePaise,
      currency: CURRENCY,
      status: PAYMENT_STATUS.CREATED,
      purpose: 'subscription',
      raw: order.raw as Record<string, unknown>,
    });

    sub.payment = payment._id;
    await sub.save();

    return {
      payment,
      subscription: sub,
      order: { id: order.id, amount: order.amount, currency: order.currency },
      keyId: env.payments.razorpay.keyId,
    };
  },

  /** Verify a client-confirmed payment signature and settle it. */
  async verify(ctx: Ctx, { orderId, paymentId, signature }: VerifyInput): Promise<PaymentDocument> {
    const gateway = getPaymentGateway();
    if (!gateway.verifyPaymentSignature({ orderId, paymentId, signature })) {
      throw ApiError.badRequest('Invalid payment signature');
    }
    const payment = await Payment.findOne({ orderId, gym: requireTenant(ctx), ...(ctx.user.role===ROLES.MEMBER?{member:ctx.user._id}:{}) });
    if (!payment) throw ApiError.notFound('Payment not found');
    if (payment.status === PAYMENT_STATUS.PAID) return payment; // idempotent
    await gateway.confirmPayment({
      paymentId,
      orderId,
      amountPaise: payment.amountPaise,
      currency: payment.currency,
    });
    await this.settlePayment(payment, paymentId);
    return payment;
  },

  /** Handle a signature-verified webhook event. */
  async handleWebhookEvent(event: RazorpayWebhookEvent): Promise<{ handled: boolean }> {
    const entity = event?.payload?.payment?.entity;
    if (!entity) return { handled: false };

    const payment = await Payment.findOne({ orderId: entity.order_id });
    if (!payment) {
      logger.warn({ orderId: entity.order_id }, 'Webhook for unknown order');
      return { handled: false };
    }

    if (
      (event.event === 'payment.captured' || event.event === 'payment.authorized') &&
      payment.status !== PAYMENT_STATUS.PAID
    ) {
      // For authorized (manual capture), confirmPayment captures then we settle.
      if (event.event === 'payment.authorized') {
        try {
          const gateway = getPaymentGateway();
          await gateway.confirmPayment({
            paymentId: entity.id,
            orderId: entity.order_id,
            amountPaise: payment.amountPaise,
            currency: payment.currency,
          });
        } catch (err) {
          logger.warn({ err, paymentId: entity.id }, 'Webhook authorized: capture/confirm failed');
          return { handled: false };
        }
      }
      await this.settlePayment(payment, entity.id);
    } else if (event.event === 'payment.failed') {
      payment.status = PAYMENT_STATUS.FAILED;
      payment.paymentId = entity.id;
      await payment.save();
    }
    return { handled: true };
  },

  /** Shared settlement: mark paid, activate subscription, issue invoice, notify. */
  async settlePayment(payment: PaymentDocument, providerPaymentId: string): Promise<PaymentDocument> {
    payment.status = PAYMENT_STATUS.PAID;
    payment.paymentId = providerPaymentId;
    payment.paidAt = new Date();
    await payment.save();

    if (payment.purpose === PAYMENT_PURPOSE.PLATFORM) {
      const { billingService } = await import('../billing/billing.service');
      await billingService.activateFromPayment(payment, providerPaymentId);
      return payment;
    }

    if (payment.subscription) await membershipService.activateSubscription(payment.subscription, payment._id);
    await this.createInvoice(payment);

    await notificationService.notify({
      gym: payment.gym,
      user: payment.member,
      type: 'payment',
      event: 'member.payment_success',
      title: 'Payment received',
      body: `We received your payment of ₹${(payment.amountPaise / 100).toFixed(2)}.`,
      data: { paymentId: String(payment._id), deepLink: 'PaymentHistory', amount: (payment.amountPaise / 100).toFixed(2) },
    });
    return payment;
  },

  async createInvoice(payment: PaymentDocument): Promise<InvoiceDocument> {
    const existing = await Invoice.findOne({ payment: payment._id });
    if (existing) return existing;
    const sub = payment.subscription ? await Subscription.findById(payment.subscription) : null;
    const description = sub?.planSnapshot?.name ? `Membership: ${sub.planSnapshot.name}` : 'Gym payment';
    return Invoice.create({
      gym: payment.gym,
      member: payment.member,
      payment: payment._id,
      number: `INV-${new Date().getFullYear()}-${numericId(8)}`,
      items: [{ description, quantity: 1, unitPricePaise: payment.amountPaise, amountPaise: payment.amountPaise }],
      subtotalPaise: payment.amountPaise,
      taxPaise: 0,
      totalPaise: payment.amountPaise,
      status: INVOICE_STATUS.PAID,
      paidAt: payment.paidAt ?? new Date(),
    });
  },

  async refund(ctx: Ctx, id: string): Promise<PaymentDocument> {
    const payment = await Payment.findOne({ _id: id, gym: requireTenant(ctx) });
    if (!payment) throw ApiError.notFound('Payment not found');
    if (payment.status !== PAYMENT_STATUS.PAID) throw ApiError.badRequest('Only paid payments can be refunded');

    if (payment.provider === 'manual' || !payment.paymentId) {
      // Cash / offline collection — no gateway call needed.
      payment.status = PAYMENT_STATUS.REFUNDED;
      payment.refundId = `manual_${numericId(8)}`;
      await payment.save();
    } else {
      const gateway = getPaymentGateway();
      const refund = await gateway.refund({
        paymentId: payment.paymentId,
        amountPaise: payment.amountPaise,
      });
      payment.status = PAYMENT_STATUS.REFUNDED;
      payment.refundId = refund.id;
      await payment.save();
    }

    if (payment.subscription) {
      await Subscription.updateOne(
        { _id: payment.subscription },
        { $set: { status: SUBSCRIPTION_STATUS.CANCELLED, cancelledAt: new Date() } },
      );
    }
    await Invoice.updateOne({ payment: payment._id }, { $set: { status: INVOICE_STATUS.VOID } });
    return payment;
  },

  async list(ctx: Ctx): Promise<Paginated<PaymentDocument>> {
    const q = (ctx.validatedQuery ?? {}) as ListQuery;
    const { page, limit, skip, sort } = parseListQuery(q);
    const filter: FilterQuery<IPayment> = {
      gym: requireTenant(ctx),
      purpose: { $ne: PAYMENT_PURPOSE.PLATFORM },
      'notes.purpose': { $ne: PAYMENT_PURPOSE.PLATFORM },
    };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;
    else if (q.memberId) filter.member = q.memberId;
    if (q.status) filter.status = q.status;
    const [items, total] = await Promise.all([
      Payment.find(filter).sort(sort).skip(skip).limit(limit).populate('member', 'name email'),
      Payment.countDocuments(filter),
    ]);
    return { items, page, limit, total };
  },

  async listInvoices(ctx: Ctx): Promise<Paginated<InvoiceDocument>> {
    const q = (ctx.validatedQuery ?? {}) as ListQuery;
    const { page, limit, skip, sort } = parseListQuery(q);
    const filter: Record<string, unknown> = {
      gym: requireTenant(ctx),
      number: { $not: /^FX-/ },
    };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;
    else if (q.memberId) filter.member = q.memberId;
    const [items, total] = await Promise.all([
      Invoice.find(filter).sort(sort).skip(skip).limit(limit).populate('member', 'name email'),
      Invoice.countDocuments(filter),
    ]);
    return { items, page, limit, total };
  },

  async getInvoice(ctx: Ctx, id: string): Promise<InvoiceDocument> {
    const filter: Record<string, unknown> = { _id: id, gym: requireTenant(ctx) };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;
    const invoice = await Invoice.findOne(filter).populate('member', 'name email');
    if (!invoice) throw ApiError.notFound('Invoice not found');
    return invoice;
  },

  /**
   * Paid / refunded membership payments for receipt history (excludes Fitzenix SaaS).
   * Prefer successful Razorpay settlements; still includes manual paid rows so owners
   * have a complete downloadable history.
   */
  async listReceipts(ctx: Ctx): Promise<Paginated<PaymentReceiptListItem>> {
    const q = (ctx.validatedQuery ?? {}) as ListQuery;
    const { page, limit, skip } = parseListQuery({
      ...q,
      sort: q.sort ?? 'paidAt',
      order: q.order ?? 'desc',
    });
    const gym = requireTenant(ctx);
    const filter: FilterQuery<IPayment> = {
      gym,
      status: { $in: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUNDED] },
      purpose: { $ne: PAYMENT_PURPOSE.PLATFORM },
      'notes.purpose': { $ne: PAYMENT_PURPOSE.PLATFORM },
    };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;
    else if (q.memberId) filter.member = q.memberId;
    if (q.status) filter.status = q.status;

    const [rows, total] = await Promise.all([
      Payment.find(filter)
        .sort({ paidAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('member', 'name email')
        .populate('subscription', 'planSnapshot')
        .lean(),
      Payment.countDocuments(filter),
    ]);

    const paymentIds = rows.map((p) => p._id);
    const invoices = await Invoice.find({ payment: { $in: paymentIds } })
      .select('payment number items')
      .lean();
    const invoiceByPayment = new Map(
      invoices.map((inv) => [String(inv.payment), inv] as const),
    );

    const items: PaymentReceiptListItem[] = rows.map((p) => {
      const member =
        p.member && typeof p.member === 'object' && 'name' in p.member
          ? (p.member as { name?: string; email?: string })
          : null;
      const sub =
        p.subscription && typeof p.subscription === 'object' && 'planSnapshot' in p.subscription
          ? (p.subscription as { planSnapshot?: { name?: string } })
          : null;
      const invoice = invoiceByPayment.get(String(p._id));
      const planName = sub?.planSnapshot?.name;
      const invoiceDesc = invoice?.items?.[0]?.description;
      const description =
        planName ? `Membership: ${planName}` : invoiceDesc || (p.purpose === 'manual' ? 'Manual payment' : 'Gym payment');
      return {
        _id: String(p._id),
        receiptNumber: invoice?.number || `RCP-${String(p._id).slice(-8).toUpperCase()}`,
        memberName: member?.name?.trim() || 'Member',
        memberEmail: member?.email,
        description,
        amountPaise: p.amountPaise,
        currency: p.currency || CURRENCY,
        status: p.status,
        provider: p.provider,
        orderId: p.orderId,
        paymentId: p.paymentId,
        paidAt: p.paidAt ? new Date(p.paidAt).toISOString() : undefined,
        createdAt: new Date(p.createdAt).toISOString(),
        purpose: p.purpose,
      };
    });

    return { items, page, limit, total };
  },

  /** Generate a downloadable PDF receipt for a paid/refunded payment. */
  async getReceiptPdf(ctx: Ctx, id: string): Promise<PaymentReceiptFile> {
    const gymId = requireTenant(ctx);
    const filter: FilterQuery<IPayment> = {
      _id: id,
      gym: gymId,
      status: { $in: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUNDED] },
      purpose: { $ne: PAYMENT_PURPOSE.PLATFORM },
    };
    if (ctx.user.role === ROLES.MEMBER) filter.member = ctx.user._id;

    const payment = await Payment.findOne(filter)
      .populate('member', 'name email phone')
      .populate('subscription', 'planSnapshot')
      .lean();
    if (!payment) throw ApiError.notFound('Receipt not found');

    const [gym, invoice] = await Promise.all([
      Gym.findById(gymId).select('name phone email address').lean(),
      Invoice.findOne({ payment: payment._id }).lean(),
    ]);

    const member =
      payment.member && typeof payment.member === 'object' && 'name' in payment.member
        ? (payment.member as { name?: string; email?: string; phone?: string })
        : null;
    const sub =
      payment.subscription &&
      typeof payment.subscription === 'object' &&
      'planSnapshot' in payment.subscription
        ? (payment.subscription as { planSnapshot?: { name?: string; durationDays?: number } })
        : null;

    const receiptNumber =
      invoice?.number || `RCP-${String(payment._id).slice(-8).toUpperCase()}`;
    const description =
      sub?.planSnapshot?.name
        ? `Membership: ${sub.planSnapshot.name}`
        : invoice?.items?.[0]?.description || 'Gym payment';

    const addressParts = [
      gym?.address?.line1,
      gym?.address?.line2,
      [gym?.address?.city, gym?.address?.state].filter(Boolean).join(', '),
      gym?.address?.pincode,
    ].filter(Boolean);

    const lines: ReceiptPdfLine[] = [
      { text: gym?.name || 'Fitzenix Gym', size: 14, bold: true, gapAfter: 14 },
      ...(addressParts.length
        ? addressParts.map((t) => ({ text: String(t), size: 10, gapAfter: 12 }))
        : [{ text: ' ', size: 8, gapAfter: 8 }]),
      ...(gym?.phone ? [{ text: `Phone: ${gym.phone}`, size: 10, gapAfter: 12 }] : []),
      { text: '-'.repeat(48), size: 10, gapAfter: 16 },
      { text: `Receipt No: ${receiptNumber}`, size: 11, bold: true, gapAfter: 14 },
      { text: `Status: ${String(payment.status).toUpperCase()}`, size: 11, gapAfter: 14 },
      {
        text: `Paid on: ${formatReceiptDate(payment.paidAt ?? payment.createdAt)}`,
        size: 11,
        gapAfter: 14,
      },
      { text: `Member: ${member?.name?.trim() || 'Member'}`, size: 11, gapAfter: 14 },
      ...(member?.email ? [{ text: `Email: ${member.email}`, size: 10, gapAfter: 12 }] : []),
      ...(member?.phone ? [{ text: `Phone: ${member.phone}`, size: 10, gapAfter: 12 }] : []),
      { text: ' ', size: 8, gapAfter: 8 },
      { text: 'Item', size: 11, bold: true, gapAfter: 12 },
      { text: description, size: 11, gapAfter: 12 },
      ...(sub?.planSnapshot?.durationDays
        ? [{ text: `Duration: ${sub.planSnapshot.durationDays} days`, size: 10, gapAfter: 12 }]
        : []),
      { text: ' ', size: 8, gapAfter: 8 },
      {
        text: `Amount: ${formatInrFromPaise(payment.amountPaise)}`,
        size: 13,
        bold: true,
        gapAfter: 16,
      },
      { text: `Payment method: ${payment.provider || 'razorpay'}`, size: 10, gapAfter: 12 },
      ...(payment.orderId ? [{ text: `Order ID: ${payment.orderId}`, size: 9, gapAfter: 11 }] : []),
      ...(payment.paymentId
        ? [{ text: `Payment ID: ${payment.paymentId}`, size: 9, gapAfter: 11 }]
        : []),
      { text: ' ', size: 8, gapAfter: 10 },
      { text: 'Thank you for your payment.', size: 10, gapAfter: 12 },
      { text: 'This is a computer-generated receipt.', size: 9, gapAfter: 10 },
    ];

    const pdf = buildReceiptPdf(lines, 'Payment Receipt');
    const safeName = receiptNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
    return {
      filename: `Fitzenix-Receipt-${safeName}.pdf`,
      mime: 'application/pdf',
      base64: pdf.toString('base64'),
    };
  },
};

export default paymentService;
