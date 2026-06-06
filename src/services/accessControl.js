import { prisma } from '../db.js';

export function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.trim()) return xf.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}

export function browserIdFromReq(req) {
  return req.headers['x-browser-id'] ? String(req.headers['x-browser-id']) : (req.body?.browserId ? String(req.body.browserId) : null);
}

export async function writeAccessLog(req, { userId = null, email = null, action, success = true, message = '', browserId = undefined } = {}) {
  try {
    await prisma.accessLog.create({
      data: {
        userId,
        email,
        action: action || 'EVENT',
        success: Boolean(success),
        message: message || '',
        ip: clientIp(req),
        userAgent: req.headers['user-agent'] || null,
        browserId: browserId === undefined ? browserIdFromReq(req) : browserId
      }
    });
  } catch (e) {
    console.error('access log error', e.message);
  }
}

export async function registerDevice(userId, req, browserId, deviceName) {
  if (!browserId) return null;
  const existing = await prisma.device.findUnique({ where: { browserId } });
  if (existing && existing.userId !== userId) {
    await writeAccessLog(req, {
      userId,
      action: 'DEVICE_SHARED_BROWSER_ID',
      success: false,
      message: `Browser ID já estava vinculado ao usuário ${existing.userId}`,
      browserId
    });
  }
  return prisma.device.upsert({
    where: { browserId },
    update: {
      userId,
      name: deviceName || existing?.name || 'Chrome Extension',
      userAgent: req.headers['user-agent'] || null,
      ip: clientIp(req),
      lastSeen: new Date()
    },
    create: {
      userId,
      browserId,
      name: deviceName || 'Chrome Extension',
      userAgent: req.headers['user-agent'] || null,
      ip: clientIp(req),
      lastSeen: new Date()
    }
  });
}

function isExpired(user) {
  return user.accessStatus === 'ACTIVE' && user.accessUntil && new Date(user.accessUntil) <= new Date();
}

function isActive(user) {
  return user.accessStatus === 'ACTIVE' && user.accessUntil && new Date(user.accessUntil) > new Date();
}

function licensePayload(user, extra = {}) {
  const now = new Date();
  const accessUntil = user?.accessUntil || null;
  const ms = accessUntil ? new Date(accessUntil).getTime() - now.getTime() : 0;
  const daysRemaining = ms > 0 ? Math.ceil(ms / 86400000) : 0;
  return {
    accessUntil,
    daysRemaining,
    expiresSoon: daysRemaining > 0 && daysRemaining <= 3,
    ...extra
  };
}

export async function validateUsage(req, action = 'USAGE_CHECK') {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) return { ok: false, status: 'INVALID', message: 'Usuário inválido.' };

  const browserId = browserIdFromReq(req);
  let device = null;
  if (browserId) {
    device = await prisma.device.findUnique({ where: { browserId } });
    if (!device) device = await registerDevice(user.id, req, browserId, 'Chrome Extension');
    else if (device.userId !== user.id) {
      await writeAccessLog(req, { userId: user.id, email: user.email, action: 'ACCOUNT_SHARING_DETECTED', success: false, message: `Dispositivo pertence ao usuário ${device.userId}`, browserId });
      return licensePayload(user, { ok: false, status: 'BLOCKED', message: 'Este navegador está vinculado a outra conta.' });
    } else {
      await prisma.device.update({ where: { browserId }, data: { lastSeen: new Date(), ip: clientIp(req), userAgent: req.headers['user-agent'] || null } });
    }
    if (device?.blocked) {
      await writeAccessLog(req, { userId: user.id, email: user.email, action, success: false, message: 'Dispositivo bloqueado', browserId });
      return licensePayload(user, { ok: false, status: 'BLOCKED', message: 'Este dispositivo foi bloqueado pelo administrador.' });
    }
  }

  const days = Number(process.env.DEVICE_WINDOW_DAYS || 30);
  const maxDevices = Number(process.env.MAX_ACTIVE_DEVICES_PER_USER || 1);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const activeDevices = await prisma.device.findMany({
    where: { userId: user.id, blocked: false, lastSeen: { gte: since } },
    orderBy: { lastSeen: 'desc' }
  });
  if (maxDevices > 0 && activeDevices.length > maxDevices) {
    await writeAccessLog(req, {
      userId: user.id,
      email: user.email,
      action: 'ACCOUNT_SHARING_DETECTED',
      success: false,
      message: `Conta usada em ${activeDevices.length} dispositivos nos últimos ${days} dias. Limite: ${maxDevices}.`,
      browserId
    });
    return licensePayload(user, { ok: false, status: 'DEVICE_LIMIT', message: 'Conta em uso em mais dispositivos que o permitido. Entre em contato com o suporte.' });
  }

  if (user.accessStatus === 'BLOCKED') {
    await writeAccessLog(req, { userId: user.id, email: user.email, action, success: false, message: 'Usuário bloqueado', browserId });
    return licensePayload(user, { ok: false, status: 'BLOCKED', message: 'Conta bloqueada pelo administrador.' });
  }
  if (isExpired(user)) {
    await prisma.user.update({ where: { id: user.id }, data: { accessStatus: 'EXPIRED' } });
    await writeAccessLog(req, { userId: user.id, email: user.email, action, success: false, message: 'Acesso expirado', browserId });
    return licensePayload(user, { ok: false, status: 'EXPIRED', message: 'Acesso expirado.' });
  }
  if (!isActive(user)) {
    await writeAccessLog(req, { userId: user.id, email: user.email, action, success: false, message: 'Acesso inativo', browserId });
    return licensePayload(user, { ok: false, status: user.accessStatus, message: 'Acesso inativo, expirado ou bloqueado.' });
  }

  await writeAccessLog(req, { userId: user.id, email: user.email, action, success: true, message: 'Acesso liberado', browserId });
  return licensePayload(user, { ok: true, status: user.accessStatus, message: 'Acesso liberado.' });
}
