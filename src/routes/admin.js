import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../db.js';
import { auth, admin } from '../middlewares/auth.js';

const router = Router();

router.post('/bootstrap-admin', async (req, res) => {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return res.status(400).json({ error: 'Configure ADMIN_EMAIL e ADMIN_PASSWORD no .env' });

  const hash = await bcrypt.hash(password, 10);
  const user = await prisma.user.upsert({
    where: { email },
    update: { role: 'ADMIN', password: hash, accessStatus: 'ACTIVE', accessUntil: new Date('2999-12-31T23:59:59.000Z') },
    create: { email, password: hash, role: 'ADMIN', accessStatus: 'ACTIVE', accessUntil: new Date('2999-12-31T23:59:59.000Z') }
  });
  res.json({ ok: true, email: user.email });
});

router.use(auth, admin);

router.get('/users', async (req, res) => {
  const users = await prisma.user.findMany({
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      accessStatus: true,
      accessUntil: true,
      createdAt: true,
      devices: { orderBy: { lastSeen: 'desc' }, take: 5 },
      _count: { select: { payments: true, devices: true } }
    }
  });
  res.json({ users });
});

router.patch('/users/:id/access', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const schema = z.object({
      accessStatus: z.enum(['ACTIVE', 'INACTIVE', 'BLOCKED', 'EXPIRED']),
      accessUntil: z.string().datetime().nullable().optional()
    });
    const data = schema.parse(req.body);
    const user = await prisma.user.update({
      where: { id },
      data: { accessStatus: data.accessStatus, accessUntil: data.accessUntil ? new Date(data.accessUntil) : null }
    });
    res.json({ user });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

const planSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional().nullable(),
  price: z.coerce.number().positive(),
  months: z.coerce.number().int().positive(),
  active: z.boolean().optional()
});

router.get('/plans', async (req, res) => {
  const plans = await prisma.plan.findMany({ orderBy: [{ active: 'desc' }, { price: 'asc' }] });
  res.json({ plans });
});

router.post('/plans', async (req, res) => {
  try {
    const data = planSchema.parse(req.body);
    const plan = await prisma.plan.create({ data });
    res.json({ plan });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.patch('/plans/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const data = planSchema.partial().parse(req.body);
    const plan = await prisma.plan.update({ where: { id }, data });
    res.json({ plan });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.delete('/plans/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const used = await prisma.payment.count({ where: { planId: id } });
    if (used) {
      const plan = await prisma.plan.update({ where: { id }, data: { active: false } });
      return res.json({ ok: true, plan, message: 'Plano já tinha pagamentos; foi desativado.' });
    }
    await prisma.plan.delete({ where: { id } });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/payments', async (req, res) => {
  const payments = await prisma.payment.findMany({
    orderBy: { createdAt: 'desc' },
    include: { user: { select: { email: true, name: true } }, plan: true },
    take: 200
  });
  res.json({ payments });
});

router.get('/devices', async (req, res) => {
  const devices = await prisma.device.findMany({
    orderBy: { lastSeen: 'desc' },
    include: { user: { select: { email: true, name: true } } },
    take: 300
  });
  res.json({ devices });
});

router.patch('/devices/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const schema = z.object({ blocked: z.boolean() });
    const data = schema.parse(req.body);
    const device = await prisma.device.update({ where: { id }, data });
    res.json({ device });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});


router.get('/access-logs', async (req, res) => {
  const logs = await prisma.accessLog.findMany({
    orderBy: { createdAt: 'desc' },
    include: { user: { select: { email: true, name: true } } },
    take: 300
  });
  res.json({ logs });
});

router.get('/download-logs', async (req, res) => {
  const logs = await prisma.downloadLog.findMany({
    orderBy: { createdAt: 'desc' },
    include: { user: { select: { email: true, name: true } } },
    take: 300
  });
  const daily = await prisma.downloadLog.groupBy({
    by: ['userId'],
    _sum: { quantity: true, notesCount: true },
    _count: { id: true },
    orderBy: { _count: { id: 'desc' } },
    take: 100
  });
  res.json({ logs, daily });
});


router.get('/sharing-alerts', async (req, res) => {
  const days = Number(process.env.DEVICE_WINDOW_DAYS || 30);
  const maxDevices = Number(process.env.MAX_ACTIVE_DEVICES_PER_USER || 1);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const users = await prisma.user.findMany({
    include: { devices: { where: { blocked: false, lastSeen: { gte: since } }, orderBy: { lastSeen: 'desc' } } },
    orderBy: { updatedAt: 'desc' },
    take: 500
  });
  const alerts = users
    .filter(u => u.devices.length > maxDevices)
    .map(u => ({ userId: u.id, email: u.email, name: u.name, deviceCount: u.devices.length, limit: maxDevices, devices: u.devices }));
  res.json({ alerts, days, maxDevices });
});

export default router;
