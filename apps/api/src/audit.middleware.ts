import { Request, Response, NextFunction } from 'express';
import { prisma } from './prisma.js';

/** nginx's convention for a client that left before the response. */
const CLIENT_CLOSED_REQUEST = 499;

/**
 * Records who called which endpoint and the outcome. Deliberately stores no request body, token,
 * API key or email content — only the key id, route, target account, status, IP and correlation id.
 * Register it after authentication and before the permission checks, so denied requests are recorded
 * too. The row is written when the response closes, also if the client left before it (status 499).
 */
export const auditAccess = (req: Request, res: Response, next: NextFunction): void => {
  const record = () => {
    const candidate = req.body?.accountEmail ?? req.query?.accountEmail ?? req.params?.email;
    const accountEmail = typeof candidate === 'string' && candidate ? candidate.slice(0, 254) : null;

    // req.route is only set once a route matched; fall back to the path for unmatched requests.
    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : req.path;

    prisma.auditLog
      .create({
        data: {
          apiKeyId: req.auth?.keyId ?? null,
          action: `${req.method} ${route}`.slice(0, 200),
          accountEmail,
          statusCode: res.writableFinished ? res.statusCode : CLIENT_CLOSED_REQUEST,
          ip: req.ip ?? null,
          correlationId: req.correlationId ?? null,
        },
      })
      .catch((err: unknown) => console.error('Failed to write audit log:', err));
  };
  // `close` was already emitted if the client left while the key was being checked.
  if (res.destroyed) record();
  else res.on('close', record);
  next();
};
