import jwt from 'jsonwebtoken';
export function signToken(user){return jwt.sign({id:user.id,email:user.email,role:user.role},process.env.JWT_SECRET,{expiresIn:process.env.JWT_EXPIRES_IN||'7d'})}
export function verifyToken(token){return jwt.verify(token,process.env.JWT_SECRET)}
