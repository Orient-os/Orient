#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { assertLocalHttpHost } = require('./src/core/config/local-bind-policy');
const isSameOrigin = require('./src/interfaces/http/same-origin');
const recordAuthenticationActivity = require('./src/interfaces/http/record-authentication-activity');

const ROOT = __dirname;
const WEB_ROOT = path.join(ROOT, 'website');
const COOKIE = 'orient_owner_session';
const {
  isAllowedNewPassword, isAllowedNewOwnerPassword,
  PASSWORD_POLICY_MESSAGE, OWNER_PASSWORD_POLICY_MESSAGE, renderPasswordPolicy
} = require('./src/core/security/password-policy');
const MAX_BODY_BYTES = 8192;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, record) {
  if (!record || typeof password !== 'string' || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
  const actual = crypto.scryptSync(password, record.salt, 64);
  const expected = Buffer.from(record.hash, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function createOwnerServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.ORIENT_DATA_DIR || path.join(ROOT, '.orient-data'));
  const stateFile = path.join(dataDir, 'owner.json');
  const log = options.log || console.log;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dataDir, 0o700); } catch {}

  let state;
  let createdBootstrap = false;
  const identity = options.identity || null;
  if (identity) {
    for (const method of ['login', 'authenticate', 'verifyCsrf', 'changePassword', 'logout', 'status']) {
      if (typeof identity[method] !== 'function') throw new TypeError('A compatible shared owner identity service is required');
    }
    // The canonical identity service owns owner.json and its session lifecycle.
    // Do not create a parallel owner password record or in-memory owner sessions.
    state = { version: 1, username: 'Admin', mustChangePassword: identity.status().passwordChangeRequired };
  } else {
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (state.version !== 1 || !state.password || typeof state.mustChangePassword !== 'boolean') {
        throw new Error('Invalid owner state format');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read owner credentials safely: ' + error.message);
      const bootstrapPassword = options.bootstrapPassword || process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD || process.env.ORIENT_OWNER_PASSWORD;
      if (!bootstrapPassword) {
        throw new Error('First-run owner setup requires ORIENT_OWNER_BOOTSTRAP_PASSWORD; no credential was generated or logged.');
      }
      if (!isAllowedNewOwnerPassword(bootstrapPassword)) {
        throw Object.assign(new RangeError('Bootstrap password does not meet the password policy'), {
          code: 'OWNER_PASSWORD_POLICY_REJECTED'
        });
      }
      state = {
        version: 1,
        username: 'Admin',
        password: hashPassword(bootstrapPassword),
        mustChangePassword: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      const fd = fs.openSync(stateFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8' });
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      try { fs.chmodSync(stateFile, 0o600); } catch {}
      createdBootstrap = true;
      log('ORIENT owner identity initialized. Sign in as Admin and replace the configured bootstrap password immediately.');
    }
  
  
  }

  const usersFile = path.join(dataDir, 'users.json');
  let users = [];
  try {
    users = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    if (!Array.isArray(users)) throw new Error('Invalid user store format');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read user records safely: ' + error.message);
    const fd = fs.openSync(usersFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, '[]\n', 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.chmodSync(usersFile, 0o600); } catch {}
  }
  const userSessions = new Map();
  const earlyUserSessionRevocation=options.earlyUserSessionRevocation===true;
  const chatLifecycle=earlyUserSessionRevocation?options.userChatLifecycle:null;
  function revokeUserSessions(userId){
    chatLifecycle?.revokeAccount(userId);
    for(const [token,session] of userSessions)if(session.userId===userId)userSessions.delete(token);
  }
  const sessions = new Map();
  const attempts = new Map();
  const registrationAttempts = new Map();
  const activityAudit = options.activityAudit || null;

  function getAccountMetrics({ now = new Date().toISOString() } = {}) {
    const at=Date.parse(now); if(!Number.isFinite(at))throw new TypeError('Invalid account metrics time');
    let recent=0,disabled=0; for(const user of users){if(user.disabled===true)disabled++;const created=Date.parse(user.createdAt);if(Number.isFinite(created)&&created>=at-7*86400000&&created<=at)recent++;}
    return {registeredAccounts:users.length,newAccountsLast7Days:recent,disabledAccounts:disabled};
  }

  function persistUsers(nextUsers) {
    const temp = usersFile + '.tmp.' + process.pid + '.' + crypto.randomUUID();
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(nextUsers, null, 2) + '\n', 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try {
      fs.renameSync(temp, usersFile);
      try { fs.chmodSync(usersFile, 0o600); } catch {}
      const dirFd = fs.openSync(dataDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (error) { try { fs.unlinkSync(temp); } catch {} throw error; }
    users = nextUsers;
  }

  function userSessionFor(req) {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)orient_user_session=([A-Za-z0-9_-]+)/);
    if (!match) return null;
    const session = userSessions.get(match[1]);
    const account = users.find(user => user.id === session?.userId);
    if (!account || account.disabled) { if(session)chatLifecycle?.revokeSession(session.userId,session.sessionId);userSessions.delete(match[1]); return null; }
    if (!session || session.expiresAt <= Date.now()) { if(session)chatLifecycle?.revokeSession(session.userId,session.sessionId);userSessions.delete(match[1]); return null; }
    return { token: match[1], ...session };
  }

  function startUserSession(token, user) {
    userSessions.set(token, {
      userId: user.id,
      username: user.username,
      role: 'user',
      sessionId: crypto.randomUUID(),
      csrfToken: crypto.randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + 8 * 60 * 60 * 1000
    });
  }

  function resolveUserSession(req) {
    const session = userSessionFor(req);
    return session ? { userId: session.userId, sessionId: session.sessionId, csrfToken: session.csrfToken,
      ...(chatLifecycle?{expiresAt:session.expiresAt}:{}) } : null;
  }

  // Called only after the logout handler resolves and validates the request.
  // The fence and deletion are one synchronous decision (no await).
  function logoutUserSession(req){
    const session=userSessionFor(req);
    if(session){chatLifecycle?.revokeSession(session.userId,session.sessionId);userSessions.delete(session.token);}
  }

  function userCookie(token, req) {
    const secure = req.socket.encrypted ? '; Secure' : '';
    return 'orient_user_session=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800' + secure;
  }

  function persist(nextState) {
    const temp = stateFile + '.tmp.' + process.pid + '.' + crypto.randomUUID();
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(nextState, null, 2) + '\n', { encoding: 'utf8' });
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try {
      fs.renameSync(temp, stateFile);
      try { fs.chmodSync(stateFile, 0o600); } catch {}
      const dirFd = fs.openSync(dataDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw error;
    }
    state = nextState;
  }

  function ownerPasswordChangeRequired() {
    return identity ? identity.status().passwordChangeRequired : state.mustChangePassword;
  }

  function sessionFor(req) {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)orient_owner_session=([A-Za-z0-9_-]+)/);
    if (!match) return null;
    if (identity) {
      const session = identity.authenticate(match[1]);
      return session ? { token: match[1], ...session } : null;
    }
    const session = sessions.get(match[1]);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(match[1]);
      return null;
    }
    return { token: match[1], ...session };
  }

  function sessionCookie(token, req) {
    const secure = req.socket.encrypted ? '; Secure' : '';
    return COOKIE + '=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800' + secure;
  }

  function clearCookie(req) {
    const secure = req.socket.encrypted ? '; Secure' : '';
    return COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' + secure;
  }

  const handler = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    const url = new URL(req.url, 'http://localhost');
    const ip = req.socket.remoteAddress || 'unknown';

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const owner = sessionFor(req);
      if (owner) return sendJson(res, 200, { username: 'Admin', email: identity ? identity.status().email : undefined, role: 'owner', passwordChangeRequired: ownerPasswordChangeRequired() });
      const session = userSessionFor(req);
      if (session) return sendJson(res, 200, { username: session.username, role: 'user' });
      return sendJson(res, 401, { error: 'Authentication required' });
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/auth/')) {
      if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Request origin rejected' });
      const authAttempt = attempts.get(ip) || { count: 0, until: 0 };
      if (authAttempt.until > Date.now() && authAttempt.count >= 10) return sendJson(res, 429, { error: 'Too many login attempts. Wait 15 minutes.' }, { 'Retry-After': String(Math.ceil((authAttempt.until - Date.now()) / 1000)) });
      let body;
      try { body = await readJsonBody(req); }
      catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }

      if (url.pathname === '/api/auth/register') {
        const signupAttempt = registrationAttempts.get(ip) || { count: 0, until: 0 };
        if (signupAttempt.until > Date.now() && signupAttempt.count >= 10) return sendJson(res, 429, { error: 'Too many registration attempts. Wait 15 minutes.' }, { 'Retry-After': String(Math.ceil((signupAttempt.until - Date.now()) / 1000)) });
        const nextSignup = signupAttempt.until > Date.now() ? signupAttempt : { count: 0, until: Date.now() + 15 * 60 * 1000 };
        nextSignup.count += 1;
        registrationAttempts.set(ip, nextSignup);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = body.password;
        if (!/^[A-Za-z0-9_ -]{3,32}$/.test(username)) return sendJson(res, 400, { error: 'اسم المستخدم يجب أن يكون من 3 إلى 32 حرفًا أو رقمًا.' });
        if (username.toLowerCase() === 'admin') return sendJson(res, 400, { error: 'اسم المستخدم محجوز.' });
        if (!isAllowedNewPassword(password)) return sendJson(res, 400, { error: PASSWORD_POLICY_MESSAGE });
        if (users.some(user => user.username.toLowerCase() === username.toLowerCase())) return sendJson(res, 409, { error: 'اسم المستخدم مستخدم بالفعل.' });
        const user = { id: crypto.randomUUID(), username, password: hashPassword(password), role: 'user', createdAt: new Date().toISOString(), disabled: false };
        try { persistUsers([...users, user]); }
        catch { return sendJson(res, 500, { error: 'تعذر حفظ الحساب بأمان.' }); }
        const token = crypto.randomBytes(32).toString('base64url');
        startUserSession(token, user);
        return sendJson(res, 201, { ok: true, username, role: 'user' }, { 'Set-Cookie': userCookie(token, req) });
      }

      if (url.pathname === '/api/auth/login') {
        const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : typeof body.username === 'string' ? body.username.trim() : '';
        if (!identifier || typeof body.password !== 'string') return sendJson(res, 400, { error: 'أدخل البريد الإلكتروني أو اسم المستخدم وكلمة المرور.' });
        const ownerStatus = identity ? identity.status() : null;
        if (identity && identifier.toLowerCase() === String(ownerStatus.email || '').toLowerCase()) {
          const result = await identity.login({ email: identifier, password: body.password, sourceIp: ip });
          if (!result.ok) {
            if (result.code === 'OWNER_LOGIN_FAILED') void recordAuthenticationActivity(activityAudit, 'owner_login_failed');
            const status = result.code === 'OWNER_LOGIN_RATE_LIMITED' || result.code === 'OWNER_SESSION_LIMIT_REACHED' ? 429 : 401;
            return sendJson(res, status, { error: 'بيانات الدخول غير صحيحة.' });
          }
          void recordAuthenticationActivity(activityAudit, 'owner_login_success');
          attempts.delete(ip);
          const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
          return sendJson(res, 200, { ok: true, username: 'Admin', role: 'owner', email: ownerStatus.email, csrfToken: result.csrfToken, expiresAt: result.expiresAt, passwordChangeRequired: result.passwordChangeRequired },
            { 'Set-Cookie': sessionCookie(result.token, req).replace('Max-Age=28800', 'Max-Age=' + maxAge) });
        }
        const user = users.find(item => item.username.toLowerCase() === identifier.toLowerCase());
        if (!user || user.disabled || !verifyPassword(body.password, user.password)) {
          void recordAuthenticationActivity(activityAudit, 'user_login_failed');
          const next = authAttempt.until > Date.now() ? authAttempt : { count: 0, until: Date.now() + 15 * 60 * 1000 };
          next.count += 1; attempts.set(ip, next);
          return sendJson(res, 401, { error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
        }
        void recordAuthenticationActivity(activityAudit, 'user_login_success');
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('base64url');
        startUserSession(token, user);
        return sendJson(res, 200, { ok: true, username: user.username, role: 'user' }, { 'Set-Cookie': userCookie(token, req) });
      }

      if (url.pathname === '/api/auth/password') {
        const session = userSessionFor(req);
        if (!session) return sendJson(res, 401, { error: 'Authentication required' });
        if (typeof body.currentPassword !== 'string' || typeof body.password !== 'string' ||
            typeof body.confirmPassword !== 'string') {
          return sendJson(res, 400, { error: 'أكمل حقول كلمة المرور.' });
        }
        if (!isAllowedNewPassword(body.password)) {
          return sendJson(res, 400, { error: PASSWORD_POLICY_MESSAGE });
        }
        if (body.password !== body.confirmPassword) {
          return sendJson(res, 400, { error: 'كلمتا المرور الجديدتان غير متطابقتين.' });
        }
        const currentUser = users.find(user => user.id === session.userId);
        if (!currentUser || !verifyPassword(body.currentPassword, currentUser.password)) {
          const next = authAttempt.until > Date.now() ? authAttempt : { count: 0, until: Date.now() + 15 * 60 * 1000 };
          next.count += 1;
          attempts.set(ip, next);
          return sendJson(res, 401, { error: 'كلمة المرور الحالية غير صحيحة.' });
        }
        if (verifyPassword(body.password, currentUser.password)) {
          return sendJson(res, 400, { error: 'اختر كلمة مرور مختلفة عن الحالية.' });
        }
        const nextUsers = users.map(user => user.id === currentUser.id
          ? { ...user, password: hashPassword(body.password), updatedAt: new Date().toISOString() }
          : user);
        try { persistUsers(nextUsers); }
        catch { chatLifecycle?.revokeAccount(currentUser.id,{uncertain:true});return sendJson(res, 500, { error: 'تعذر حفظ كلمة المرور بأمان.' }); }
        attempts.delete(ip);
        const updatedUser=nextUsers.find(user=>user.id===currentUser.id);
        if(earlyUserSessionRevocation)revokeUserSessions(currentUser.id);
        await options.onUserPairingRevoked?.(currentUser.id);
        if(!earlyUserSessionRevocation)revokeUserSessions(currentUser.id);
        // A subsequent account change can supersede this rotation while
        // pairing cleanup is outstanding. Do not issue an older session.
        else if(users.find(user=>user.id===currentUser.id)!==updatedUser)
          return sendJson(res,409,{error:'Account changed',code:'USER_ACCOUNT_CHANGED'});
        const token = crypto.randomBytes(32).toString('base64url');
        startUserSession(token, currentUser);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': userCookie(token, req) });
      }

      if (url.pathname === '/api/auth/logout') {
        logoutUserSession(req);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'orient_user_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'PATCH' && /^\/api\/owner\/users\/[0-9a-f-]{36}$/i.test(url.pathname)) {
      const session = sessionFor(req);
      if (!session) return sendJson(res, 401, { error: 'Owner authentication required' });
      if (identity && (!isSameOrigin(req) || !identity.verifyCsrf(session, req.headers['x-orient-csrf']))) {
        return sendJson(res, 403, { error: 'Owner CSRF validation failed', code: 'OWNER_CSRF_REJECTED' });
      }
      if (ownerPasswordChangeRequired()) return sendJson(res, 403, { error: 'Password change required' });
      if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Request origin rejected' });
      let body;
      try { body = await readJsonBody(req); }
      catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
      if (typeof body.disabled !== 'boolean') return sendJson(res, 400, { error: 'A boolean disabled value is required.' });
      const userId = url.pathname.slice('/api/owner/users/'.length);
      const index = users.findIndex(user => user.id === userId);
      if (index < 0) return sendJson(res, 404, { error: 'User not found.' });
      const nextUsers = users.map((user, userIndex) => userIndex === index ? { ...user, disabled: body.disabled } : user);
      try { persistUsers(nextUsers); }
      catch { chatLifecycle?.revokeAccount(userId,{uncertain:true});return sendJson(res, 500, { error: 'Could not safely save the account status.' }); }
      if (body.disabled) {
        if(earlyUserSessionRevocation)revokeUserSessions(userId);
        await options.onUserPairingRevoked?.(userId);
        if(!earlyUserSessionRevocation)revokeUserSessions(userId);
      }
      const updated = users[index];
      return sendJson(res, 200, { ok: true, user: { id: updated.id, username: updated.username, disabled: updated.disabled } });
    }

    if (req.method === 'GET' && url.pathname === '/api/owner/users') {
      const session = sessionFor(req);
      if (!session) return sendJson(res, 401, { error: 'Owner authentication required' });
      if (ownerPasswordChangeRequired()) return sendJson(res, 403, { error: 'Password change required' });
      return sendJson(res, 200, { count: users.length, users: users.map(({ id, username, role, createdAt, disabled }) => ({ id, username, role, createdAt, disabled })) });
    }

    if (req.method === 'GET' && url.pathname === '/api/owner/status') {
      return sendJson(res, 200, { ownerExists: true, passwordChangeRequired: ownerPasswordChangeRequired() });
    }

    if (req.method === 'GET' && url.pathname === '/api/owner/me') {
      const session = sessionFor(req);
      if (!session) return sendJson(res, 401, { error: 'Authentication required' });
      return sendJson(res, 200, { username: 'Admin', passwordChangeRequired: ownerPasswordChangeRequired(), csrfToken: session.csrfToken, expiresAt: session.expiresAt });
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/owner/')) {
      if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Request origin rejected' });
      const attempt = attempts.get(ip) || { count: 0, until: 0 };
      if (attempt.until > Date.now() && attempt.count >= 10) {
        return sendJson(res, 429, { error: 'Too many attempts. Wait 15 minutes.' }, { 'Retry-After': String(Math.ceil((attempt.until - Date.now()) / 1000)) });
      }
      let body;
      try { body = await readJsonBody(req); }
      catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }

      if (identity && !['/api/owner/login', '/api/owner/password', '/api/owner/logout'].includes(url.pathname)) {
        const ownerSession = sessionFor(req);
        if (!ownerSession) return sendJson(res, 401, { error: 'Owner authentication required' });
        if (!identity.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
          return sendJson(res, 403, { error: 'Owner CSRF validation failed', code: 'OWNER_CSRF_REJECTED' });
        }
      }

      const userStatusMatch = url.pathname.match(/^\/api\/owner\/users\/([0-9a-f-]{36})\/status$/i);
      if (userStatusMatch) {
        const ownerSession = sessionFor(req);
        if (!ownerSession) return sendJson(res, 401, { error: 'Owner authentication required' });
        if (ownerPasswordChangeRequired()) return sendJson(res, 403, { error: 'Password change required' });
        if (typeof body.disabled !== 'boolean') return sendJson(res, 400, { error: 'disabled must be a boolean.' });
        const userId = userStatusMatch[1];
        const target = users.find(user => user.id === userId);
        if (!target) return sendJson(res, 404, { error: 'Account not found.' });
        const nextUsers = users.map(user => user.id === userId ? { ...user, disabled: body.disabled, updatedAt: new Date().toISOString() } : user);
        try { persistUsers(nextUsers); }
        catch { chatLifecycle?.revokeAccount(userId,{uncertain:true});return sendJson(res, 500, { error: 'Could not safely update the account.' }); }
        if (body.disabled) {
          if(earlyUserSessionRevocation)revokeUserSessions(userId);
          await options.onUserPairingRevoked?.(userId);
          if(!earlyUserSessionRevocation)revokeUserSessions(userId);
        }
        return sendJson(res, 200, { ok: true, id: userId, disabled: body.disabled });
      }

      if (url.pathname === '/api/owner/login') {
        if (identity) {
          if (body.username !== 'Admin' || typeof body.password !== 'string') {
            return sendJson(res, 401, { error: 'Invalid username or password' });
          }
          const result = await identity.login({ username: 'Admin', password: body.password, sourceIp: ip });
          if (!result.ok) {
            if (result.code === 'OWNER_LOGIN_FAILED') void recordAuthenticationActivity(activityAudit, 'owner_login_failed');
            const status = result.code === 'OWNER_SESSION_LIMIT_REACHED' ? 429 : 401;
            return sendJson(res, status, { error: 'Invalid username or password', code: result.code });
          }
          void recordAuthenticationActivity(activityAudit, 'owner_login_success');
          const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
          return sendJson(res, 200, {
            ok: true, username: 'Admin', csrfToken: result.csrfToken,
            expiresAt: result.expiresAt, passwordChangeRequired: result.passwordChangeRequired
          }, { 'Set-Cookie': sessionCookie(result.token, req).replace('Max-Age=28800', 'Max-Age=' + maxAge) });
        }
        if (typeof body.username !== 'string' || typeof body.password !== 'string' ||
            body.username !== 'Admin' || !verifyPassword(body.password, state.password)) {
          const next = attempt.until > Date.now() ? attempt : { count: 0, until: Date.now() + 15 * 60 * 1000 };
          next.count += 1;
          attempts.set(ip, next);
          void recordAuthenticationActivity(activityAudit, 'owner_login_failed');
          return sendJson(res, 401, { error: 'Invalid username or password' });
        }
        void recordAuthenticationActivity(activityAudit, 'owner_login_success');
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('base64url');
        sessions.set(token, { expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
        return sendJson(res, 200, { ok: true, username: 'Admin', passwordChangeRequired: ownerPasswordChangeRequired() }, { 'Set-Cookie': sessionCookie(token, req) });
      }

      if (url.pathname === '/api/owner/password') {
        const session = sessionFor(req);
        if (!session) return sendJson(res, 401, { error: 'Authentication required' });
        if (identity) {
          if (!isSameOrigin(req) || !identity.verifyCsrf(session, req.headers['x-orient-csrf'])) {
            return sendJson(res, 403, { error: 'Owner CSRF validation failed', code: 'OWNER_CSRF_REJECTED' });
          }
          const result = await identity.changePassword({
            token: session.token, password: body.password, confirmPassword: body.confirmPassword
          });
          if (!result.ok) {
            const status = result.code === 'OWNER_AUTH_REQUIRED' ? 401 :
              result.code === 'OWNER_PASSWORD_POLICY_REJECTED' || result.code === 'OWNER_PASSWORD_CONFIRMATION_MISMATCH' || result.code === 'OWNER_PASSWORD_REUSE_REJECTED' ? 400 : 500;
            return sendJson(res, status, { error: result.code === 'OWNER_PASSWORD_POLICY_REJECTED' ? OWNER_PASSWORD_POLICY_MESSAGE : 'Could not change owner password', code: result.code });
          }
          const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
          return sendJson(res, 200, { ok: true, passwordChangeRequired: false, csrfToken: result.csrfToken, expiresAt: result.expiresAt }, {
            'Set-Cookie': sessionCookie(result.token, req).replace('Max-Age=28800', 'Max-Age=' + maxAge)
          });
        }
        if (!isAllowedNewOwnerPassword(body.password)) {
          return sendJson(res, 400, { error: OWNER_PASSWORD_POLICY_MESSAGE });
        }
        if (body.password !== body.confirmPassword) {
          return sendJson(res, 400, { error: 'Passwords do not match.' });
        }
        if (ownerPasswordChangeRequired() && verifyPassword(body.password, state.password)) {
          return sendJson(res, 400, { error: 'Choose a new password, not the temporary password.' });
        }
        const nextState = { ...state, password: hashPassword(body.password), mustChangePassword: false, updatedAt: new Date().toISOString() };
        try { persist(nextState); }
        catch { return sendJson(res, 500, { error: 'Could not safely save the new password. No changes were confirmed.' }); }
        // Password rotation invalidates every pre-existing owner session, including
        // sessions created with the temporary password before the first-run change.
        for (const token of sessions.keys()) sessions.delete(token);
        const replacementToken = crypto.randomBytes(32).toString('base64url');
        sessions.set(replacementToken, { expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
        return sendJson(res, 200, { ok: true, passwordChangeRequired: false }, { 'Set-Cookie': sessionCookie(replacementToken, req) });
      }

      if (url.pathname === '/api/owner/logout') {
        const session = sessionFor(req);
        if (identity) {
          if (!session) return sendJson(res, 401, { error: 'Authentication required' });
          if (!isSameOrigin(req) || !identity.verifyCsrf(session, req.headers['x-orient-csrf'])) {
            return sendJson(res, 403, { error: 'Owner CSRF validation failed', code: 'OWNER_CSRF_REJECTED' });
          }
          identity.logout(session.token);
        } else if (session) sessions.delete(session.token);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie(req) });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
    }

    if (req.method === 'GET' && (url.pathname === '/account' || url.pathname === '/account/' || url.pathname === '/account.html')) {
      const userSession = userSessionFor(req);
      const ownerSession = sessionFor(req);
      const target = ownerSession || userSession ? '/account.html' : '/auth';
      if (url.pathname !== target && !(target === '/account.html' && url.pathname === '/account.html')) {
        res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (target === '/account.html' && !userSession && !ownerSession) {
        res.writeHead(302, { Location: '/auth', 'Cache-Control': 'no-store' });
        return res.end();
      }
    }

    if (req.method === 'GET' && url.pathname === '/owner.html') {
      const target = sessionFor(req) ? '/account.html' : '/auth';
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (req.method === 'GET' && (url.pathname === '/owner' || url.pathname === '/owner/' || url.pathname === '/dashboard.html')) {
      const ownerSession = sessionFor(req);
      const target = !ownerSession ? '/auth' : ownerPasswordChangeRequired() ? '/account.html' : '/dashboard.html';
      if (url.pathname !== target) {
        res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
        return res.end();
      }
    }


    const pathname = url.pathname === '/' ? '/index.html' : url.pathname === '/auth' || url.pathname === '/auth/' ? '/auth.html' : url.pathname === '/account' || url.pathname === '/account/' ? '/account.html' : url.pathname;
    let filePath;
    try { filePath = path.resolve(WEB_ROOT, '.' + decodeURIComponent(pathname)); }
    catch { return sendJson(res, 400, { error: 'Invalid path' }); }
    if (!filePath.startsWith(WEB_ROOT + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
    if (filePath === path.join(WEB_ROOT, 'auth.html') || filePath === path.join(WEB_ROOT, 'account.html')) {
      let html;
      try {
        html = await fs.promises.readFile(filePath, 'utf8');
        if (req.method !== 'HEAD') html = renderPasswordPolicy(html);
      } catch (error) {
        return error.code === 'ENOENT' || error.code === 'EISDIR'
          ? sendJson(res, 404, { error: 'Not found' })
          : sendJson(res, 500, { error: 'Could not read page' });
      }
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : html);
    }
    let stat;
    try { stat = fs.statSync(filePath); }
    catch { return sendJson(res, 404, { error: 'Not found' }); }
    if (!stat.isFile()) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': path.extname(filePath) === '.html' ? 'no-store' : 'public, max-age=300' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  };
  const server = http.createServer(handler);

  return {
    server, handler, stateFile, dataDir, createdBootstrap, resolveUserSession,
    getAccountMetrics, logoutUserSession
  };
}

if (require.main === module) {
  const host = assertLocalHttpHost(process.env.ORIENT_HOST || '127.0.0.1');
  // Standalone website startup shares the same barrier as Runtime and backup.
  const config = require('./src/core/config');
  const { resolveOwnerDataRoot } = require('./src/core/config/owner-data-root');
  const { acquireMaintenanceLock } = require('./src/infrastructure/backup/maintenance-lock');
  const { runStartupRecoveryGate } = require('./src/infrastructure/backup/startup-recovery-gate');
  const ownerDataRoot = resolveOwnerDataRoot({ repoRoot: ROOT });
  const maintenanceLock = acquireMaintenanceLock({ repoRoot: ROOT, kind: 'runtime' });
  runStartupRecoveryGate({
    repoRoot: ROOT, config, ownerDataRoot, persistenceMode: config.persistenceMode
  });
  const { server } = createOwnerServer({ dataDir: ownerDataRoot });
  server.once('close', () => {
    try { maintenanceLock.release(); } catch (error) {
      process.stderr.write('ORIENT maintenance lock release failed: ' + (error.code || error.message) + '\n');
      process.exitCode = 1;
    }
  });
  const port = Number(process.env.PORT || 8080);
  server.listen(port, host, () => {
    console.log('ORIENT website + owner authentication running at http://' + host + ':' + port);
    if (host === '127.0.0.1') console.log('Local-only binding is enabled. Do not expose this server directly to the public internet.');
  });
}

module.exports = { createOwnerServer, hashPassword, verifyPassword };
