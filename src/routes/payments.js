import { Router } from 'express';
import { MercadoPagoConfig, Payment as MPPayment } from 'mercadopago';
import { randomUUID } from 'crypto';
import { prisma } from '../db.js';
import { auth } from '../middlewares/auth.js';

const router = Router();
const client = () => new MercadoPagoConfig({ accessToken: process.env.MERCADOPAGO_ACCESS_TOKEN });

function publicApiBase(req) {
  return process.env.API_PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}

function mapStatus(status) {
  if (status === 'approved') return 'APPROVED';
  if (status === 'rejected') return 'REJECTED';
  if (status === 'cancelled') return 'CANCELLED';
  if (status === 'refunded') return 'REFUNDED';
  return 'PENDING';
}

async function activateUserFromPayment(pay) {
  if (!pay || pay.status !== 'APPROVED') return null;
  const plan = pay.planId ? await prisma.plan.findUnique({ where: { id: pay.planId } }) : null;
  const months = plan?.months || Number(process.env.PLAN_MONTHS || 1);
  const user = await prisma.user.findUnique({ where: { id: pay.userId } });
  const base = user?.accessUntil && new Date(user.accessUntil) > new Date() ? new Date(user.accessUntil) : new Date();
  const until = new Date(base);
  until.setMonth(until.getMonth() + months);
  return prisma.user.update({
    where: { id: pay.userId },
    data: { accessStatus: 'ACTIVE', accessUntil: until }
  });
}

async function syncMercadoPagoPayment(mpId) {
  const mp = new MPPayment(client());
  const info = await mp.get({ id: mpId });
  const localId = Number(info.external_reference || info.metadata?.payment_id || info.metadata?.paymentId);
  const status = mapStatus(info.status);
  if (!localId) return { info, payment: null };

  const previous = await prisma.payment.findUnique({ where: { id: localId } });
  const pay = await prisma.payment.update({
    where: { id: localId },
    data: {
      providerPaymentId: String(mpId),
      status,
      approvedAt: status === 'APPROVED' && !previous?.approvedAt ? new Date() : undefined,
      raw: JSON.stringify(info)
    }
  });

  if (status === 'APPROVED' && previous?.status !== 'APPROVED') await activateUserFromPayment(pay);
  return { info, payment: pay };
}

router.get('/plans', async (req, res) => {
  const plans = await prisma.plan.findMany({ where: { active: true }, orderBy: { price: 'asc' } });
  res.json({ plans });
});

async function getCheckoutPlan(planId) {
  if (planId) {
    const plan = await prisma.plan.findFirst({ where: { id: Number(planId), active: true } });
    if (plan) return plan;
  }
  let plan = await prisma.plan.findFirst({ where: { active: true }, orderBy: { price: 'asc' } });
  if (!plan) {
    plan = await prisma.plan.create({
      data: {
        name: process.env.PLAN_NAME || 'Crawler NFS-e Pro',
        price: Number(process.env.PLAN_PRICE || 49.9),
        months: Number(process.env.PLAN_MONTHS || 1),
        active: true
      }
    });
  }
  return plan;
}

router.post('/checkout', auth, async (req, res) => {
  try {
    if (!process.env.MERCADOPAGO_ACCESS_TOKEN) {
      return res.status(500).json({ error: 'Configure MERCADOPAGO_ACCESS_TOKEN no .env da API.' });
    }

    const plan = await getCheckoutPlan(req.body?.planId);
    const amount = Number(plan.price);
    const localPayment = await prisma.payment.create({
      data: { userId: req.user.id, planId: plan.id, amount, status: 'PENDING' }
    });

    const body = {
      transaction_amount: amount,
      description: `${plan.name} - ${plan.months} mês(es)`,
      payment_method_id: 'pix',
      external_reference: String(localPayment.id),
      notification_url: `${publicApiBase(req)}/api/payments/webhook`,
      metadata: {
        payment_id: localPayment.id,
        user_id: req.user.id,
        plan_id: plan.id
      },
      payer: {
        email: req.user.email,
        first_name: req.user.name || 'Cliente'
      }
    };

    const response = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': randomUUID()
      },
      body: JSON.stringify(body)
    });

    const text = await response.text();
    let mpData = {};
    try { mpData = text ? JSON.parse(text) : {}; } catch { mpData = { raw: text }; }

    if (!response.ok) {
      await prisma.payment.update({
        where: { id: localPayment.id },
        data: { status: 'REJECTED', raw: JSON.stringify(mpData) }
      });
      return res.status(500).json({
        error: mpData.message || mpData.error || 'Mercado Pago recusou a criação do Pix.',
        details: mpData
      });
    }

    const tx = mpData?.point_of_interaction?.transaction_data || {};
    const qrCode = tx.qr_code || null;
    const qrCodeBase64 = tx.qr_code_base64 || null;
    const ticketUrl = tx.ticket_url || null;

    const mappedStatus = mapStatus(mpData.status);
    const payment = await prisma.payment.update({
      where: { id: localPayment.id },
      data: {
        providerPaymentId: String(mpData.id),
        status: mappedStatus,
        approvedAt: mappedStatus === 'APPROVED' ? new Date() : undefined,
        qrCode,
        qrCodeBase64,
        ticketUrl,
        raw: JSON.stringify(mpData)
      }
    });

    if (mappedStatus === 'APPROVED') await activateUserFromPayment(payment);

    res.json({
      paymentId: payment.id,
      mercadoPagoPaymentId: String(mpData.id),
      status: payment.status,
      qrCode,
      qrCodeBase64,
      qrCodeDataUrl: qrCodeBase64 ? `data:image/png;base64,${qrCodeBase64}` : null,
      pixCopyPaste: qrCode,
      checkoutUrl: ticketUrl,
      ticketUrl,
      plan
    });
  } catch (e) {
    console.error('checkout pix error', e);
    res.status(500).json({ error: e.message || 'Erro ao gerar Pix Mercado Pago.' });
  }
});

router.get('/status/:id', auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const payment = await prisma.payment.findFirst({
      where: { id, userId: req.user.id },
      include: { plan: true }
    });
    if (!payment) return res.status(404).json({ error: 'Pagamento não encontrado.' });

    let current = payment;
    if (payment.providerPaymentId && payment.status === 'PENDING') {
      const synced = await syncMercadoPagoPayment(payment.providerPaymentId);
      if (synced.payment) {
        current = await prisma.payment.findUnique({ where: { id }, include: { plan: true } });
      }
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    res.json({
      ok: true,
      payment: current,
      approved: current.status === 'APPROVED',
      license: (() => {
        const ms = user.accessUntil ? new Date(user.accessUntil).getTime() - Date.now() : 0;
        const daysRemaining = ms > 0 ? Math.ceil(ms / 86400000) : 0;
        return {
          accessStatus: user.accessStatus,
          accessUntil: user.accessUntil,
          active: user.accessStatus === 'ACTIVE' && user.accessUntil && new Date(user.accessUntil) > new Date(),
          daysRemaining,
          expiresSoon: daysRemaining > 0 && daysRemaining <= 3
        };
      })()
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Erro ao consultar pagamento.' });
  }
});

router.post('/webhook', async (req, res) => {
  try {
    const type = req.body.type || req.body.action || req.body.topic;
    const id = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (id && (String(type).includes('payment') || req.body.topic === 'payment')) {
      await syncMercadoPagoPayment(id);
    }
    res.sendStatus(200);
  } catch (e) {
    console.error('webhook mp error', e);
    res.sendStatus(200);
  }
});

export default router;
