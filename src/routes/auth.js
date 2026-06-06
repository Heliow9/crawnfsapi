import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../db.js';
import { signToken } from '../utils/jwt.js';
import { auth } from '../middlewares/auth.js';
import { registerDevice, validateUsage, writeAccessLog } from '../services/accessControl.js';

const router = Router();
const authSchema = z.object({
  name: z.string().optional(),
  email: z.string().email(),
  password: z.string().min(6),
  browserId: z.string().optional(),
  deviceName: z.string().optional()
});

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, accessStatus: user.accessStatus, accessUntil: user.accessUntil };
}

router.post('/register', async (req, res) => {
  let email = req.body?.email || null;
  try {
    const data = authSchema.parse(req.body);
    email = data.email;
    const exists = await prisma.user.findUnique({ where: { email: data.email } });
    if (exists) {
      await writeAccessLog(req, { email, action: 'REGISTER', success: false, message: 'E-mail já cadastrado' });
      return res.status(409).json({ error: 'E-mail já cadastrado' });
    }
    const password = await bcrypt.hash(data.password, 10);
    const user = await prisma.user.create({ data: { name: data.name, email: data.email, password } });
    await registerDevice(user.id, req, data.browserId, data.deviceName);
    await writeAccessLog(req, { userId: user.id, email: user.email, action: 'REGISTER', success: true, message: 'Cadastro criado' });
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    await writeAccessLog(req, { email, action: 'REGISTER', success: false, message: e.message });
    res.status(400).json({ error: e.message });
  }
});

router.post('/login', async (req, res) => {
  let email = req.body?.email || null;
  try {
    const data = authSchema.pick({ email: true, password: true, browserId: true, deviceName: true }).parse(req.body);
    email = data.email;
    const user = await prisma.user.findUnique({ where: { email: data.email } });
    if (!user || !(await bcrypt.compare(data.password, user.password))) {
      await writeAccessLog(req, { email, action: 'LOGIN', success: false, message: 'Login ou senha inválidos' });
      return res.status(401).json({ error: 'Login ou senha inválidos' });
    }
    await registerDevice(user.id, req, data.browserId, data.deviceName);
    await writeAccessLog(req, { userId: user.id, email: user.email, action: 'LOGIN', success: true, message: 'Login realizado' });
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    await writeAccessLog(req, { email, action: 'LOGIN', success: false, message: e.message });
    res.status(400).json({ error: e.message });
  }
});

router.get('/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

router.get('/me/license', auth, async (req, res) => {
  const result = await validateUsage(req, 'LICENSE_CHECK');
  res.json(result);
});

router.post('/validate-usage', auth, async (req, res) => {
  const action = String(req.body?.action || 'USAGE_CHECK');
  const result = await validateUsage(req, action);
  res.json(result);
});

router.post('/access-log', auth, async (req, res) => {
  await writeAccessLog(req, { userId: req.user.id, email: req.user.email, action: String(req.body?.action || 'EXTENSION_EVENT'), success: req.body?.success !== false, message: String(req.body?.message || '') });
  res.json({ ok: true });
});

router.post('/download-log', auth, async (req, res) => {
  const validation = await validateUsage(req, 'DOWNLOAD_LOG');
  if (!validation.ok) return res.status(403).json(validation);
  try {
    const schema = z.object({
      kind: z.string().optional(), period: z.string().optional(), fileType: z.string().optional(),
      quantity: z.coerce.number().int().min(0).default(1), notesCount: z.coerce.number().int().min(0).default(0),
      status: z.string().optional(), message: z.string().optional()
    });
    const data = schema.parse(req.body || {});
    const log = await prisma.downloadLog.create({ data: { userId: req.user.id, browserId: req.headers['x-browser-id'] ? String(req.headers['x-browser-id']) : null, ...data, status: data.status || 'SUCCESS' } });
    res.json({ ok: true, log });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

export default router;
