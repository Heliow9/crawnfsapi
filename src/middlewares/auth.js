import { prisma } from '../db.js';
import { verifyToken } from '../utils/jwt.js';
export async function auth(req,res,next){try{const h=req.headers.authorization||'';const token=h.startsWith('Bearer ')?h.slice(7):null;if(!token)return res.status(401).json({error:'Token ausente'});const payload=verifyToken(token);const user=await prisma.user.findUnique({where:{id:payload.id}});if(!user)return res.status(401).json({error:'Usuário inválido'});req.user=user;next()}catch{return res.status(401).json({error:'Sessão expirada ou inválida'})}}
export function admin(req,res,next){if(req.user?.role!=='ADMIN')return res.status(403).json({error:'Acesso admin necessário'});next()}
