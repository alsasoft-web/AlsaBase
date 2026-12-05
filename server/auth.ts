import { Request, Response, NextFunction, Router } from "express";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db, DB_PATH, hashPassword, verifyPassword } from "./db";
import {
  getAllSettings,
  getClientIp,
  isIpInAllowedList,
  renderEmailTemplate,
  sendEmail,
} from "./settings";

function getOrCreateJwtSecret(): string {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim() !== "") {
    return process.env.JWT_SECRET.trim();
  }
  const secretFile = path.join(path.dirname(DB_PATH), ".jwt_secret");
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, "utf8").trim();
      if (saved) return saved;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretFile, generated, { encoding: "utf8", mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString("hex");
  }
}

const JWT_SECRET = getOrCreateJwtSecret();

// Track failed OTP/MFA verification attempts (max 5 before token invalidation)
const otpFailedAttempts = new Map<string, { count: number; expiresAt: number }>();

export function recordFailedOtpAttempt(key: string): boolean {
  const now = Date.now();
  const entry = otpFailedAttempts.get(key);
  const count = (entry && entry.expiresAt > now ? entry.count : 0) + 1;
  if (count >= 5) {
    otpFailedAttempts.delete(key);
    return true;
  }
  otpFailedAttempts.set(key, { count, expiresAt: now + 15 * 60 * 1000 });
  return false;
}

export function clearFailedOtpAttempts(key: string): void {
  otpFailedAttempts.delete(key);
}

// Periodically prune expired OTP attempt tracking entries every 5 minutes
const otpCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpFailedAttempts.entries()) {
    if (v.expiresAt <= now) {
      otpFailedAttempts.delete(k);
    }
  }
}, 300000);
if (otpCleanupTimer.unref) {
  otpCleanupTimer.unref();
}

export interface AuthPayload {
  id: string;
  email: string;
  username?: string;
  isSuperuser: boolean;
  role: string;
}

export function generateToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
}

export function verifyToken(token: string): AuthPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as AuthPayload;
  } catch {
    return null;
  }
}

export function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.substring(7);
  }
  if (req.query?.token && typeof req.query.token === "string") {
    return req.query.token;
  }
  return null;
}

export function authMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  const token = extractToken(req);
  if (token) {
    const payload = verifyToken(token);
    if (payload) {
      (req as any).auth = payload;
    }
  }
  next();
}

export function requireSuperuser(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const auth = (req as any).auth as AuthPayload | undefined;
  if (!auth || !auth.isSuperuser) {
    return res
      .status(403)
      .json({ error: "Superuser access required", code: 403 });
  }

  // Check Superuser IP whitelisting if enabled
  try {
    const settings = getAllSettings();
    if (
      settings.superuserIps.enabled &&
      Array.isArray(settings.superuserIps.allowedIps) &&
      settings.superuserIps.allowedIps.length > 0
    ) {
      const clientIp = getClientIp(req);
      if (!isIpInAllowedList(clientIp, settings.superuserIps.allowedIps)) {
        return res.status(403).json({
          error: `Superuser access is restricted from IP address: ${clientIp}`,
          code: 403,
        });
      }
    }
  } catch {
    // ignore if settings module not loaded yet
  }

  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const auth = (req as any).auth as AuthPayload | undefined;
  if (!auth) {
    return res
      .status(401)
      .json({ error: "Authentication required", code: 401 });
  }
  next();
}

export const authRouter = Router();

function createSuperuserRecord(
  email: string,
  password: string,
  customId?: string,
): { error?: { status: number; message: string }; record?: { id: string; email: string; now: string } } {
  if (!email || !password) {
    return { error: { status: 400, message: "Email and password required" } };
  }
  if (password.length < 8) {
    return {
      error: {
        status: 400,
        message: "Password must be at least 8 characters long.",
      },
    };
  }

  const cleanEmail = email.trim().toLowerCase();
  const existing = db
    .prepare("SELECT id FROM _superusers WHERE email = ?")
    .get(cleanEmail);
  if (existing) {
    return {
      error: {
        status: 409,
        message: "A superuser with this email already exists.",
      },
    };
  }

  const id = customId || crypto.randomUUID();
  const now = new Date().toISOString();
  const password_hash = hashPassword(password);

  db.prepare(`
    INSERT INTO _superusers (id, email, password_hash, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, cleanEmail, password_hash, now, now);

  return { record: { id, email: cleanEmail, now } };
}

// Check if initial superuser setup is required
authRouter.get('/superusers/has-initial', (_req: Request, res: Response) => {
  const countRow = db.prepare('SELECT COUNT(*) as count FROM _superusers').get() as { count: number };
  res.json({ hasSuperuser: countRow.count > 0 });
});

// Setup first superuser (Only allowed when no superusers exist)
authRouter.post('/superusers/setup', (req: Request, res: Response) => {
  const { email, password } = req.body;
  const countRow = db.prepare('SELECT COUNT(*) as count FROM _superusers').get() as { count: number };
  if (countRow.count > 0) {
    return res.status(400).json({ error: 'Initial superuser has already been created.' });
  }

  const result = createSuperuserRecord(email, password);
  if (result.error) {
    return res.status(result.error.status).json({ error: result.error.message });
  }

  const { id, email: cleanEmail } = result.record!;
  const payload: AuthPayload = {
    id,
    email: cleanEmail,
    isSuperuser: true,
    role: 'admin'
  };

  const token = generateToken(payload);
  return res.status(201).json({
    token,
    user: payload
  });
});

// Register a superuser account (Initial setup if none exist, otherwise requires an authenticated superuser)
authRouter.post('/superusers/register', (req: Request, res: Response) => {
  const handleRegister = () => {
    const { email, password } = req.body;
    const result = createSuperuserRecord(email, password);
    if (result.error) {
      return res.status(result.error.status).json({ error: result.error.message });
    }

    const { id, email: cleanEmail, now } = result.record!;
    const payload: AuthPayload = {
      id,
      email: cleanEmail,
      isSuperuser: true,
      role: 'admin'
    };

    const token = generateToken(payload);
    return res.status(201).json({
      token,
      user: {
        ...payload,
        created_at: now,
        updated_at: now,
      }
    });
  };

  const countRow = db.prepare('SELECT COUNT(*) as count FROM _superusers').get() as { count: number };
  if (countRow.count > 0) {
    return requireSuperuser(req, res, handleRegister);
  }
  return handleRegister();
});

// Superuser login
authRouter.post("/superusers/login", (req: Request, res: Response) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password required" });
  }

  const superuser = db
    .prepare("SELECT * FROM _superusers WHERE email = ?")
    .get(email) as any;
  if (!superuser || !verifyPassword(password, superuser.password_hash)) {
    return res.status(401).json({ error: "Invalid superuser credentials" });
  }

  const payload: AuthPayload = {
    id: superuser.id,
    email: superuser.email,
    isSuperuser: true,
    role: "admin",
  };

  const token = generateToken(payload);
  return res.json({
    token,
    user: {
      id: superuser.id,
      email: superuser.email,
      isSuperuser: true,
      role: "admin",
    },
  });
});

// Superuser info
authRouter.get(
  "/superusers/me",
  requireSuperuser,
  (req: Request, res: Response) => {
    const auth = (req as any).auth as AuthPayload;
    const superuser = db
      .prepare("SELECT id, email, created_at, updated_at FROM _superusers WHERE id = ?")
      .get(auth.id) as any;
    if (!superuser) {
      return res.status(404).json({ error: "Superuser not found" });
    }
    return res.json({
      ...superuser,
      created: superuser.created_at,
      updated: superuser.updated_at,
      isSuperuser: true,
      role: "admin",
    });
  },
);

// List all superusers (Superuser only)
authRouter.get(
  "/superusers",
  requireSuperuser,
  (_req: Request, res: Response) => {
    const rows = db
      .prepare(
        "SELECT id, email, created_at, updated_at FROM _superusers ORDER BY created_at ASC"
      )
      .all() as any[];
    const items = rows.map((r) => ({
      id: r.id,
      email: r.email,
      created: r.created_at,
      updated: r.updated_at,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
    return res.json({ items, total: items.length });
  }
);

// Create a new superuser account (Superuser only)
authRouter.post(
  "/superusers",
  requireSuperuser,
  (req: Request, res: Response) => {
    const { email, password } = req.body;
    const result = createSuperuserRecord(email, password, req.body.id);
    if (result.error) {
      return res.status(result.error.status).json({ error: result.error.message });
    }

    const { id, email: cleanEmail, now } = result.record!;
    return res.status(201).json({
      id,
      email: cleanEmail,
      created: now,
      updated: now,
      created_at: now,
      updated_at: now,
    });
  }
);

// Update a superuser account (Superuser only)
authRouter.patch(
  "/superusers/:id",
  requireSuperuser,
  (req: Request, res: Response) => {
    const id = String(req.params.id);
    const existing = db
      .prepare("SELECT * FROM _superusers WHERE id = ?")
      .get(id) as any;
    if (!existing) {
      return res.status(404).json({ error: "Superuser not found" });
    }

    const now = new Date().toISOString();
    let email = existing.email;
    let password_hash = existing.password_hash;

    if (req.body.email && req.body.email.trim()) {
      email = req.body.email.trim().toLowerCase();
      const duplicate = db
        .prepare("SELECT id FROM _superusers WHERE email = ? AND id != ?")
        .get(email, id);
      if (duplicate) {
        return res
          .status(409)
          .json({ error: "A superuser with this email already exists." });
      }
    }

    if (
      req.body.password &&
      typeof req.body.password === "string" &&
      req.body.password.trim() !== ""
    ) {
      if (req.body.password.length < 8) {
        return res
          .status(400)
          .json({ error: "Password must be at least 8 characters long." });
      }
      password_hash = hashPassword(req.body.password);
    }

    db.prepare(
      "UPDATE _superusers SET email = ?, password_hash = ?, updated_at = ? WHERE id = ?"
    ).run(email, password_hash, now, id);

    return res.json({
      id,
      email,
      created: existing.created_at,
      updated: now,
      created_at: existing.created_at,
      updated_at: now,
    });
  }
);

// Delete a superuser account (Superuser only, prevents deleting the last remaining superuser)
authRouter.delete(
  "/superusers/:id",
  requireSuperuser,
  (req: Request, res: Response) => {
    const id = String(req.params.id);
    const countRow = db
      .prepare("SELECT COUNT(*) as count FROM _superusers")
      .get() as { count: number };
    if (countRow.count <= 1) {
      return res.status(400).json({
        error: "Cannot delete the only remaining superuser account.",
      });
    }

    const result = db.prepare("DELETE FROM _superusers WHERE id = ?").run(id);
    if (result.changes === 0) {
      return res.status(404).json({ error: "Superuser not found" });
    }

    return res.json({ success: true, id });
  }
);

function getUsersTableColumns(): Set<string> {
  try {
    const tableCols = db.prepare(`PRAGMA table_info("users")`).all() as { name: string }[];
    return new Set(tableCols.map((c) => c.name));
  } catch {
    return new Set();
  }
}

function findUserByIdentity(identity: string, emailOnly = false): any {
  const colNames = getUsersTableColumns();
  if (colNames.size === 0) return null;

  const cleanIdentity = String(identity).trim();
  const conditions: string[] = [];
  const params: any[] = [];

  if (colNames.has("email")) {
    conditions.push("LOWER(email) = ?");
    params.push(cleanIdentity.toLowerCase());
  }
  if (!emailOnly) {
    if (colNames.has("username")) {
      conditions.push("username = ?");
      params.push(cleanIdentity);
    }
    if (colNames.has("name")) {
      conditions.push("name = ?");
      params.push(cleanIdentity);
    }
    if (colNames.has("display_name")) {
      conditions.push("display_name = ?");
      params.push(cleanIdentity);
    }
  }

  if (conditions.length === 0) return null;
  return db.prepare(`SELECT * FROM "users" WHERE ${conditions.join(" OR ")}`).get(...params) as any;
}

function findUserById(id: string): any {
  try {
    return db.prepare(`SELECT * FROM "users" WHERE id = ?`).get(id) as any;
  } catch {
    return null;
  }
}

function getUserPasswordHash(user: any): string | undefined {
  return user?.password || user?.password_hash;
}

function getUserDisplayUsername(user: any): string {
  return user?.username || user?.name || user?.display_name || user?.email?.split("@")[0] || user?.id;
}

// User registration (strictly for regular users, never superusers)
authRouter.post("/users/register", (req: Request, res: Response) => {
  const { username, email, password, isSuperuser, role } = req.body;
  if (
    isSuperuser === true ||
    (typeof role === "string" && ["admin", "superuser"].includes(role.trim().toLowerCase()))
  ) {
    return res.status(403).json({
      error: "Superuser registration is not allowed on /api/auth/users/register. Use /api/auth/superusers/register instead.",
    });
  }

  if (!username || !email || !password) {
    return res
      .status(400)
      .json({ error: "Username, email and password required" });
  }

  if (password.length < 6) {
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  }

  const colNames = getUsersTableColumns();
  if (colNames.size === 0) {
    return res.status(500).json({ error: "Users collection table is not initialized" });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const cleanUsername = String(username).trim();

  const existingByEmail = findUserByIdentity(cleanEmail, true);
  const existingByUsername = colNames.has("username") ? findUserByIdentity(cleanUsername, false) : null;
  if (existingByEmail || existingByUsername) {
    return res
      .status(409)
      .json({ error: "User with this email or username already exists" });
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const password_hash = hashPassword(password);

  const candidateValues: Record<string, any> = {
    id,
    email: cleanEmail,
    username: cleanUsername,
    password: password_hash,
    name: req.body.name || cleanUsername,
    display_name: req.body.display_name || req.body.name || cleanUsername,
    avatar: req.body.avatar || '',
    avatar_url: req.body.avatar_url || req.body.avatar || '',
    role: 'user',
    verified: 0,
    emailVisibility: 0,
    created_at: now,
    updated_at: now,
  };
  const insertCols = Object.keys(candidateValues).filter((c) => colNames.has(c));
  const placeholders = insertCols.map(() => '?').join(', ');
  const quotedCols = insertCols.map((c) => `"${c}"`).join(', ');

  try {
    db.prepare(`INSERT INTO "users" (${quotedCols}) VALUES (${placeholders})`).run(
      ...insertCols.map((c) => candidateValues[c])
    );
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }

  // Trigger verification email in background if email is enabled
  try {
    const settings = getAllSettings();
    if (settings.email.enabled) {
      const verifyToken = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      db.prepare(`
        INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
        VALUES (?, ?, ?, 'email_verification', ?, ?, ?)
      `).run(crypto.randomUUID(), id, email, verifyToken, expiresAt, now);

      const origin = req.get("origin") || req.get("host") || "http://localhost:8090";
      const actionUrl = `${origin.startsWith("http") ? origin : `http://${origin}`}/_/#/verify-email?token=${verifyToken}`;
      const { subject, body: emailBody } = renderEmailTemplate(settings.email.templates.verification, {
        ACTION_URL: actionUrl,
        TOKEN: verifyToken,
        USER_EMAIL: email,
      });

      sendEmail({ to: email, subject, html: emailBody }).catch((e: any) => {
        console.warn("[Auth] Failed to send welcome/verification email:", e.message);
      });
    }
  } catch {}

  const payload: AuthPayload = {
    id,
    email,
    username,
    isSuperuser: false,
    role: "user",
  };

  const token = generateToken(payload);
  return res.status(201).json({
    token,
    user: { id, username, email, role: "user", created_at: now },
  });
});

// User login (strictly for regular users, never superusers)
authRouter.post("/users/login", (req: Request, res: Response) => {
  const { identity, password, isSuperuser, role } = req.body; // identity can be email or username
  if (
    isSuperuser === true ||
    (typeof role === "string" && ["admin", "superuser"].includes(role.trim().toLowerCase()))
  ) {
    return res.status(403).json({
      error: "Superusers cannot log in via /api/auth/users/login. Use /api/auth/superusers/login instead.",
    });
  }
  if (!identity || !password) {
    return res
      .status(400)
      .json({ error: "Email/username and password required" });
  }

  const user = findUserByIdentity(identity, false);
  const passwordHash = getUserPasswordHash(user);
  if (!user || !passwordHash || !verifyPassword(password, passwordHash)) {
    return res.status(401).json({ error: "Invalid user credentials" });
  }

  const displayUsername = getUserDisplayUsername(user);
  const payload: AuthPayload = {
    id: user.id,
    email: user.email,
    username: displayUsername,
    isSuperuser: false,
    role: user.role || "user",
  };

  const token = generateToken(payload);
  return res.json({
    token,
    user: {
      id: user.id,
      username: displayUsername,
      email: user.email,
      role: user.role || "user",
      created_at: user.created_at,
    },
  });
});

// Current user profile (regular users only)
authRouter.get("/users/me", requireAuth, (req: Request, res: Response) => {
  const auth = (req as any).auth as AuthPayload;
  if (auth.isSuperuser) {
    return res.status(403).json({
      error: "Superuser tokens cannot be used on /api/auth/users/me. Use /api/auth/superusers/me instead.",
    });
  }

  const user = findUserById(auth.id);
  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }
  return res.json({
    id: user.id,
    username: getUserDisplayUsername(user),
    email: user.email,
    role: user.role || "user",
    created_at: user.created_at,
  });
});

// --- EMAIL AUTHENTICATION ENDPOINTS ---

// 1. Password Reset Request
authRouter.post(["/request-password-reset", "/users/request-password-reset", "/superusers/request-password-reset"], async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const cleanEmail = email.trim().toLowerCase();
    const isSuperuserRoute = req.path.startsWith("/superusers/");
    const isUserRoute = req.path.startsWith("/users/");
    const user = !isSuperuserRoute
      ? findUserByIdentity(cleanEmail, true)
      : null;
    const superuser = !isUserRoute && !user
      ? (db.prepare("SELECT id, email FROM _superusers WHERE email = ?").get(cleanEmail) as any)
      : null;

    if (!user && !superuser) {
      return res.json({ success: true, message: "If this email is registered, a password reset email has been sent." });
    }

    const targetUser = user || superuser;
    const resetToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 minutes
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
      VALUES (?, ?, ?, 'password_reset', ?, ?, ?)
    `).run(crypto.randomUUID(), targetUser.id, cleanEmail, resetToken, expiresAt, now);

    const settings = getAllSettings();
    if (settings.email.enabled) {
      const origin = req.get("origin") || req.get("host") || "http://localhost:8090";
      const actionUrl = `${origin.startsWith("http") ? origin : `http://${origin}`}/_/#/reset-password?token=${resetToken}`;

      const { subject, body } = renderEmailTemplate(settings.email.templates.passwordReset, {
        ACTION_URL: actionUrl,
        TOKEN: resetToken,
        USER_EMAIL: cleanEmail,
      });

      await sendEmail({
        to: cleanEmail,
        subject,
        html: body,
      });

      return res.json({ success: true, message: "Password reset instructions sent to your email." });
    } else {
      const isSuperuserReq = Boolean((req as any).auth?.isSuperuser);
      return res.json({
        success: true,
        message: "If this email is registered, a password reset token has been generated (Email delivery disabled in settings).",
        ...(isSuperuserReq ? { token: resetToken } : {}),
      });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 2. Confirm Password Reset
authRouter.post(["/confirm-password-reset", "/users/confirm-password-reset", "/superusers/confirm-password-reset", "/reset-password"], (req: Request, res: Response) => {
  const { token, password } = req.body;
  if (!token || !password) {
    return res.status(400).json({ error: "Token and new password are required" });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters" });
  }

  const now = new Date().toISOString();
  const authRow = db.prepare("SELECT * FROM _auth_tokens WHERE token = ? AND type = 'password_reset' AND expires_at > ?").get(token, now) as any;
  if (!authRow) {
    return res.status(400).json({ error: "Invalid or expired password reset token" });
  }

  const newHash = hashPassword(password);
  db.prepare("UPDATE _superusers SET password_hash = ?, updated_at = ? WHERE id = ?").run(newHash, now, authRow.user_id);
  try {
    db.prepare(`UPDATE "users" SET password = ?, updated_at = ? WHERE id = ?`).run(newHash, now, authRow.user_id);
  } catch {}
  db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(authRow.id);

  return res.json({ success: true, message: "Password has been successfully reset. You can now log in." });
});

// 3. Email Verification Request
authRouter.post(["/request-verification", "/users/request-verification"], async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = findUserByIdentity(cleanEmail, true);
    if (!user) {
      return res.json({ success: true, message: "If this email is registered, a verification link has been sent." });
    }

    const verifyToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
      VALUES (?, ?, ?, 'email_verification', ?, ?, ?)
    `).run(crypto.randomUUID(), user.id, cleanEmail, verifyToken, expiresAt, now);

    const settings = getAllSettings();
    if (settings.email.enabled) {
      const origin = req.get("origin") || req.get("host") || "http://localhost:8090";
      const actionUrl = `${origin.startsWith("http") ? origin : `http://${origin}`}/_/#/verify-email?token=${verifyToken}`;

      const { subject, body } = renderEmailTemplate(settings.email.templates.verification, {
        ACTION_URL: actionUrl,
        TOKEN: verifyToken,
        USER_EMAIL: cleanEmail,
      });

      await sendEmail({
        to: cleanEmail,
        subject,
        html: body,
      });

      return res.json({ success: true, message: "Verification link sent to your email." });
    } else {
      const isSuperuserReq = Boolean((req as any).auth?.isSuperuser);
      return res.json({
        success: true,
        message: "Verification token generated (Email delivery disabled in settings).",
        ...(isSuperuserReq ? { token: verifyToken } : {}),
      });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 4. Confirm Email Verification
authRouter.post(["/confirm-verification", "/users/confirm-verification"], (req: Request, res: Response) => {
  const { token } = req.body;
  if (!token) {
    return res.status(400).json({ error: "Verification token is required" });
  }

  const now = new Date().toISOString();
  const authRow = db.prepare("SELECT * FROM _auth_tokens WHERE token = ? AND type = 'email_verification' AND expires_at > ?").get(token, now) as any;
  if (!authRow) {
    return res.status(400).json({ error: "Invalid or expired verification token" });
  }

  try {
    db.prepare(`UPDATE "users" SET verified = 1, updated_at = ? WHERE id = ?`).run(now, authRow.user_id);
  } catch {}

  db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(authRow.id);
  return res.json({ success: true, message: "Email address verified successfully." });
});

// 5. Email Change Request
authRouter.post(["/request-email-change", "/users/request-email-change"], requireAuth, async (req: Request, res: Response) => {
  try {
    const auth = (req as any).auth as AuthPayload;
    if (auth.isSuperuser) {
      return res.status(403).json({
        error: "Superusers cannot use user email change endpoints.",
      });
    }
    const { newEmail } = req.body;
    if (!newEmail) {
      return res.status(400).json({ error: "New email address is required" });
    }

    const cleanNewEmail = newEmail.trim().toLowerCase();
    const existing = db.prepare(`SELECT id FROM "users" WHERE LOWER(email) = ? AND id != ?`).get(cleanNewEmail, auth.id);
    if (existing) {
      return res.status(409).json({ error: "This email address is already in use." });
    }

    const changeToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, new_email, expires_at, created_at)
      VALUES (?, ?, ?, 'email_change', ?, ?, ?, ?)
    `).run(crypto.randomUUID(), auth.id, auth.email, changeToken, cleanNewEmail, expiresAt, now);

    const settings = getAllSettings();
    if (settings.email.enabled) {
      const origin = req.get("origin") || req.get("host") || "http://localhost:8090";
      const actionUrl = `${origin.startsWith("http") ? origin : `http://${origin}`}/_/#/confirm-email-change?token=${changeToken}`;

      const { subject, body } = renderEmailTemplate(settings.email.templates.confirmEmailChange, {
        ACTION_URL: actionUrl,
        TOKEN: changeToken,
        USER_EMAIL: cleanNewEmail,
      });

      await sendEmail({
        to: cleanNewEmail,
        subject,
        html: body,
      });

      return res.json({ success: true, message: "Confirmation email sent to new address." });
    } else {
      return res.json({
        success: true,
        message: "Email change token generated (Email delivery disabled in settings).",
        ...(auth.isSuperuser ? { token: changeToken } : {}),
      });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 6. Confirm Email Change
authRouter.post(["/confirm-email-change", "/users/confirm-email-change"], (req: Request, res: Response) => {
  const { token, password } = req.body;
  if (!token) {
    return res.status(400).json({ error: "Token is required" });
  }

  const now = new Date().toISOString();
  const authRow = db.prepare("SELECT * FROM _auth_tokens WHERE token = ? AND type = 'email_change' AND expires_at > ?").get(token, now) as any;
  if (!authRow || !authRow.new_email) {
    return res.status(400).json({ error: "Invalid or expired email change token" });
  }

  if (password) {
    const user = findUserById(authRow.user_id);
    const passwordHash = getUserPasswordHash(user);
    if (user && passwordHash && !verifyPassword(password, passwordHash)) {
      return res.status(401).json({ error: "Invalid password confirmation" });
    }
  }

  db.prepare(`UPDATE "users" SET email = ?, updated_at = ? WHERE id = ?`).run(authRow.new_email, now, authRow.user_id);

  db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(authRow.id);
  return res.json({ success: true, message: "Email address updated successfully.", email: authRow.new_email });
});

// 7. OTP Request (One-Time Password)
authRouter.post(["/request-otp", "/users/request-otp"], async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = findUserByIdentity(cleanEmail, true);
    if (!user) {
      return res.status(404).json({ error: "No account found with this email" });
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes
    const now = new Date().toISOString();

    db.prepare("DELETE FROM _auth_tokens WHERE email = ? AND type = 'otp'").run(cleanEmail);
    clearFailedOtpAttempts(`otp:${cleanEmail}`);

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
      VALUES (?, ?, ?, 'otp', ?, ?, ?)
    `).run(crypto.randomUUID(), user.id, cleanEmail, otpCode, expiresAt, now);

    const settings = getAllSettings();
    if (settings.email.enabled) {
      const { subject, body } = renderEmailTemplate(settings.email.templates.otp, {
        OTP: otpCode,
        OTP_CODE: otpCode,
        USER_EMAIL: cleanEmail,
      });

      await sendEmail({
        to: cleanEmail,
        subject,
        html: body,
      });

      return res.json({ success: true, message: "OTP verification code sent to your email." });
    } else {
      const isSuperuserReq = Boolean((req as any).auth?.isSuperuser);
      return res.json({
        success: true,
        message: "OTP generated (Email delivery disabled in settings).",
        ...(isSuperuserReq ? { otp: otpCode } : {}),
      });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 8. Verify OTP & Login
authRouter.post(["/verify-otp", "/users/verify-otp"], (req: Request, res: Response) => {
  const { email, otp } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ error: "Email and OTP code are required" });
  }

  const cleanEmail = email.trim().toLowerCase();
  const now = new Date().toISOString();
  const authRow = db.prepare("SELECT * FROM _auth_tokens WHERE email = ? AND token = ? AND type = 'otp' AND expires_at > ?").get(cleanEmail, String(otp).trim(), now) as any;

  if (!authRow) {
    if (recordFailedOtpAttempt(`otp:${cleanEmail}`)) {
      db.prepare("DELETE FROM _auth_tokens WHERE email = ? AND type = 'otp'").run(cleanEmail);
    }
    return res.status(400).json({ error: "Invalid or expired OTP verification code" });
  }

  clearFailedOtpAttempts(`otp:${cleanEmail}`);

  const user = findUserById(authRow.user_id);
  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }

  db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(authRow.id);

  const displayUsername = getUserDisplayUsername(user);
  const payload: AuthPayload = {
    id: user.id,
    email: user.email,
    username: displayUsername,
    isSuperuser: false,
    role: user.role || "user",
  };

  const token = generateToken(payload);
  return res.json({
    token,
    user: {
      id: user.id,
      username: displayUsername,
      email: user.email,
      role: user.role || "user",
      created_at: user.created_at,
    },
  });
});
