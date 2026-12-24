import { AuthError } from './auth.js';

/** Extract a raw Bearer token from an Authorization header without logging or trimming. */
export function extractBearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  const token = match[1];
  return token && !/\s/.test(token) ? token : null;
}

/** Verify the request Bearer token against the configured store and attach `req.auth`. */
export function authenticate(req, auth, now = new Date()) {
  if (!auth) {
    req.auth = null;
    return null;
  }
  const token = extractBearerToken(req);
  if (!token) {
    req.auth = null;
    return null;
  }
  const verified = auth.verifySession(token, now);
  const attach = value => {
    if (!value) { req.auth = null; return null; }
    req.auth = { user: value.user, session: value.session };
    return req.auth;
  };
  return verified && typeof verified.then === 'function' ? verified.then(attach) : attach(verified);
}

/** Require a valid, unrevoked, unexpired Bearer session for an active user. */
export function requireAuth(req, auth, now = new Date()) {
  if (!auth) {
    throw new AuthError('Authentication service unavailable', 503, 'AUTH_UNAVAILABLE');
  }
  const context = authenticate(req, auth, now);
  const requireContext = value => {
    if (!value) throw new AuthError('Authentication required', 401, 'UNAUTHORIZED');
    return value;
  };
  return context && typeof context.then === 'function' ? context.then(requireContext) : requireContext(context);
}

/** Build a middleware guard requiring a specific server-verified user role. */
export function requireRole(role) {
  return (req, auth, now = new Date()) => {
    const context = requireAuth(req, auth, now);
    const requireMatchingRole = value => {
      if (value.user.role !== role) throw new AuthError('Insufficient permissions', 403, 'FORBIDDEN');
      return value;
    };
    return context && typeof context.then === 'function' ? context.then(requireMatchingRole) : requireMatchingRole(context);
  };
}
