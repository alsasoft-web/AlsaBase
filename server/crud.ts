import { Router, Request, Response } from 'express';
import crypto from 'node:crypto';
import { db, hashPassword, verifyPassword } from './db';
import { getCollection, listCollections, createCollection, updateCollection, deleteCollection, sanitizeIdentifier, FieldDef, getTableIndexes, createTableIndex, dropTableIndex, getTableColumnNames } from './schema';
import { AuthPayload, requireSuperuser, generateToken, requireAuth, authRouter, recordFailedOtpAttempt, clearFailedOtpAttempts } from './auth';
import { broadcastRecordEvent } from './events';
import { saveRecordFile, deleteRecordFiles, deleteCollectionFiles, FILES_DIR } from './files';
import path from 'node:path';
import fs from 'node:fs';
import { getAllSettings, renderEmailTemplate, sendEmail } from './settings';

export const collectionsRouter = Router();

function getParam(param: string | string[] | undefined): string {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
}

// Helper to evaluate single-record access rule
export function evaluateRule(
  rule: string | null | undefined,
  auth: AuthPayload | undefined,
  record?: any
): boolean {
  // Superusers / Admins always bypass all collection rules
  if (auth && auth.isSuperuser) return true;

  // null or undefined means "Locked" (Admin / Superuser only)
  if (rule === null || rule === undefined) return false;

  const trimmed = rule.trim();

  // Empty string or 'public' means open to everyone
  if (trimmed === '' || trimmed.toLowerCase() === 'public') return true;

  // Explicit 'admin' keyword means admin/superuser only
  if (trimmed.toLowerCase() === 'admin') return !!(auth && auth.isSuperuser);

  // 'auth' keyword
  if (trimmed.toLowerCase() === 'auth') return !!auth;

  // Simple token / id check: @request.auth.id != "" or @request.auth.id != ''
  if (
    trimmed.includes('@request.auth.id') &&
    (trimmed.includes('!= ""') || trimmed.includes("!= ''") || trimmed.includes('!= null'))
  ) {
    if (!auth || !auth.id) return false;
    if (
      trimmed === '@request.auth.id != ""' ||
      trimmed === "@request.auth.id != ''" ||
      trimmed === '@request.auth.id != null'
    ) {
      return true;
    }
  }

  // If unauthenticated guest check: @request.auth.id = "" or @request.auth.id = ''
  if (
    trimmed === '@request.auth.id = ""' ||
    trimmed === "@request.auth.id = ''" ||
    trimmed === '@request.auth.id = null'
  ) {
    return !auth || !auth.id;
  }

  // If no auth but the rule explicitly requires @request.auth
  if (!auth && trimmed.includes('@request.auth')) {
    return false;
  }

  // If record is provided, evaluate field expressions e.g. "id = @request.auth.id" or "user = @request.auth.id"
  if (record) {
    // Handle standard ownership checks
    if (trimmed === 'id = @request.auth.id' || trimmed === 'id == @request.auth.id') {
      return !!(auth && auth.id && String(record.id) === String(auth.id));
    }
    if (trimmed === 'user = @request.auth.id' || trimmed === 'user == @request.auth.id') {
      return !!(auth && auth.id && String(record.user) === String(auth.id));
    }
    if (trimmed === 'userId = @request.auth.id' || trimmed === 'userId == @request.auth.id') {
      return !!(auth && auth.id && String(record.userId) === String(auth.id));
    }
    if (trimmed === 'author = @request.auth.id' || trimmed === 'author == @request.auth.id') {
      return !!(auth && auth.id && String(record.author) === String(auth.id));
    }

    // Dynamic evaluation for collection rule syntax
    try {
      let expr = trimmed
        .replace(/@request\.auth\.id/g, JSON.stringify(auth?.id || ''))
        .replace(/@request\.auth\.email/g, JSON.stringify(auth?.email || ''))
        .replace(/@request\.auth\.username/g, JSON.stringify(auth?.username || ''))
        .replace(/@request\.auth\.role/g, JSON.stringify(auth?.role || ''))
        .replace(/!==/g, '!==')
        .replace(/!=(?!=)/g, '!==')
        .replace(/===/g, '===')
        .replace(/==(?!=)/g, '===')
        .replace(/(?<![=!<>])=(?!=)/g, '===');

      const recordContext = { ...record };
      const keys = Object.keys(recordContext);
      const values = Object.values(recordContext);
      const func = new Function(...keys, `try { return Boolean(${expr}); } catch(e) { return false; }`);
      return Boolean(func(...values));
    } catch {
      return false;
    }
  }

  return !!auth;
}

// Translates a collection listRule into a SQL WHERE clause fragment and parameters
export function ruleToSqlWhere(
  rule: string | null | undefined,
  auth?: AuthPayload
): { sql?: string; params?: any[]; allowed: boolean } {
  // Superusers bypass all rules
  if (auth && auth.isSuperuser) {
    return { allowed: true };
  }

  // null / undefined means Locked (Admin only)
  if (rule === null || rule === undefined) {
    return { allowed: false };
  }

  const trimmed = rule.trim();

  // Public access
  if (trimmed === '' || trimmed.toLowerCase() === 'public') {
    return { allowed: true };
  }

  // Admin only
  if (trimmed.toLowerCase() === 'admin') {
    return { allowed: !!(auth && auth.isSuperuser) };
  }

  // Authenticated users only
  if (
    trimmed.toLowerCase() === 'auth' ||
    trimmed === '@request.auth.id != ""' ||
    trimmed === "@request.auth.id != ''" ||
    trimmed === '@request.auth.id != null'
  ) {
    if (!auth || !auth.id) return { allowed: false };
    return { allowed: true };
  }

  // If rule requires @request.auth but user is not logged in
  if (!auth && trimmed.includes('@request.auth')) {
    return { allowed: false };
  }

  // Owner filter: id = @request.auth.id
  if (trimmed === 'id = @request.auth.id' || trimmed === 'id == @request.auth.id') {
    if (!auth || !auth.id) return { allowed: false };
    return { sql: `"id" = ?`, params: [auth.id], allowed: true };
  }

  // Field filter: user = @request.auth.id
  if (trimmed === 'user = @request.auth.id' || trimmed === 'user == @request.auth.id') {
    if (!auth || !auth.id) return { allowed: false };
    return { sql: `"user" = ?`, params: [auth.id], allowed: true };
  }

  // Field filter: userId = @request.auth.id
  if (trimmed === 'userId = @request.auth.id' || trimmed === 'userId == @request.auth.id') {
    if (!auth || !auth.id) return { allowed: false };
    return { sql: `"userId" = ?`, params: [auth.id], allowed: true };
  }

  // Field filter: author = @request.auth.id
  if (trimmed === 'author = @request.auth.id' || trimmed === 'author == @request.auth.id') {
    if (!auth || !auth.id) return { allowed: false };
    return { sql: `"author" = ?`, params: [auth.id], allowed: true };
  }

  // General SQL conversion for expressions
  try {
    let sqlExpr = trimmed;
    const params: any[] = [];

    if (auth && auth.id) {
      sqlExpr = sqlExpr.replace(/@request\.auth\.id/g, `'${auth.id.replace(/'/g, "''")}'`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.email/g, `'${(auth.email || '').replace(/'/g, "''")}'`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.username/g, `'${(auth.username || '').replace(/'/g, "''")}'`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.role/g, `'${(auth.role || '').replace(/'/g, "''")}'`);
    } else {
      sqlExpr = sqlExpr.replace(/@request\.auth\.id/g, `''`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.email/g, `''`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.username/g, `''`);
      sqlExpr = sqlExpr.replace(/@request\.auth\.role/g, `''`);
    }

    sqlExpr = sqlExpr.replace(/&&/g, 'AND').replace(/\|\|/g, 'OR').replace(/==/g, '=').replace(/!=/g, '<>');

    return { sql: `(${sqlExpr})`, params, allowed: true };
  } catch {
    return { allowed: !!auth };
  }
}

// Parses special filter expressions (e.g. id = 123 || title = "game" or price > 50) into safe parameterized SQL
export function parseFilterExpression(
  filterStr: string,
  col: any
): { sql?: string; params?: any[] } {
  if (!filterStr || typeof filterStr !== 'string') return {};
  const trimmed = filterStr.trim();
  if (!trimmed) return {};

  const tableCols = getTableColumnNames(col.name);
  const validColMap = new Map<string, string>();
  validColMap.set('id', 'id');
  if (tableCols.has('created_at')) {
    validColMap.set('created_at', 'created_at');
    if (!col.fields?.some((f: any) => f.name.toLowerCase() === 'created')) {
      validColMap.set('created', 'created_at');
    }
  }
  if (tableCols.has('updated_at')) {
    validColMap.set('updated_at', 'updated_at');
    if (!col.fields?.some((f: any) => f.name.toLowerCase() === 'updated')) {
      validColMap.set('updated', 'updated_at');
    }
  }
  for (const f of col.fields || []) {
    validColMap.set(f.name.toLowerCase(), f.name);
  }

  // Split on top-level logical connectors (&&, ||, AND, OR) outside quotes
  const clauses: { logic: 'AND' | 'OR'; expr: string }[] = [];
  let nextLogic: 'AND' | 'OR' = 'AND';
  let current = '';
  let inQuote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inQuote) {
      if (ch === inQuote && trimmed[i - 1] !== '\\') {
        inQuote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      continue;
    }

    const rest = trimmed.slice(i);
    const logicMatch = rest.match(/^\s+(&&|\|\||AND|OR)\s+/i);
    if (logicMatch) {
      const expr = current.trim();
      if (expr) clauses.push({ logic: nextLogic, expr });
      const op = logicMatch[1].toUpperCase();
      nextLogic = op === '||' || op === 'OR' ? 'OR' : 'AND';
      current = '';
      i += logicMatch[0].length - 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) {
    clauses.push({ logic: nextLogic, expr: current.trim() });
  }

  const sqlParts: string[] = [];
  const params: any[] = [];

  for (const item of clauses) {
    let clauseExpr = item.expr.trim();
    while (clauseExpr.startsWith('(') && clauseExpr.endsWith(')')) {
      clauseExpr = clauseExpr.slice(1, -1).trim();
    }
    // Match: column operator value
    const match = clauseExpr.match(/^([a-zA-Z0-9_]+)\s*(=|==|!=|<>|~=|~|!~|>=|<=|>|<|LIKE|NOT\s+LIKE|ILIKE)\s*(.+)$/i);
    if (!match) continue;

    const rawCol = match[1].trim().toLowerCase();
    const rawOp = match[2].trim().toUpperCase();
    let valStr = match[3].trim();

    const actualColName = validColMap.get(rawCol);
    if (!actualColName) continue;

    // Strip outer quotes if provided
    if (
      (valStr.startsWith('"') && valStr.endsWith('"')) ||
      (valStr.startsWith("'") && valStr.endsWith("'"))
    ) {
      valStr = valStr.slice(1, -1);
    }

    let sqlOp = '=';
    let paramVal: any = valStr;

    if (rawOp === '=' || rawOp === '==') {
      if (valStr.toLowerCase() === 'null') {
        if (sqlParts.length > 0) sqlParts.push(item.logic);
        sqlParts.push(`"${actualColName}" IS NULL`);
        continue;
      }
      sqlOp = '=';
      paramVal = valStr;
    } else if (rawOp === '!=' || rawOp === '<>') {
      if (valStr.toLowerCase() === 'null') {
        if (sqlParts.length > 0) sqlParts.push(item.logic);
        sqlParts.push(`"${actualColName}" IS NOT NULL`);
        continue;
      }
      sqlOp = '!=';
      paramVal = valStr;
    } else if (rawOp === '~' || rawOp === '~=' || rawOp === 'LIKE' || rawOp === 'ILIKE') {
      sqlOp = 'LIKE';
      paramVal = `%${valStr}%`;
    } else if (rawOp === '!~' || rawOp === 'NOT LIKE') {
      sqlOp = 'NOT LIKE';
      paramVal = `%${valStr}%`;
    } else if (rawOp === '>=' || rawOp === '<=' || rawOp === '>' || rawOp === '<') {
      sqlOp = rawOp;
      paramVal = valStr;
    }

    // Type coercion
    const fieldDef = (col.fields || []).find((f: FieldDef) => f.name === actualColName);
    if (fieldDef && fieldDef.type === 'number' && !isNaN(Number(paramVal))) {
      paramVal = Number(paramVal);
    } else if (fieldDef && fieldDef.type === 'bool') {
      paramVal =
        paramVal === true ||
        paramVal === 1 ||
        paramVal === '1' ||
        paramVal === 'true' ||
        paramVal === 'True' ||
        paramVal === 't' ||
        paramVal === 'T' ||
        paramVal === 'yes' ||
        paramVal === 'YES' ||
        (typeof paramVal === 'string' && paramVal.trim().toLowerCase() === 'true')
          ? 1
          : 0;
    }

    if (sqlParts.length > 0) {
      sqlParts.push(item.logic);
    }
    sqlParts.push(`"${actualColName}" ${sqlOp} ?`);
    params.push(paramVal);
  }

  if (sqlParts.length === 0) return {};

  return {
    sql: `(${sqlParts.join(' ')})`,
    params,
  };
}

// Convert input values according to field definition
export function formatFieldValue(field: FieldDef, value: any): any {
  if (value === undefined || value === null) return null;
  if (field.type === 'number') return Number(value);
  if (field.type === 'bool') {
    return value === true ||
      value === 1 ||
      value === 'true' ||
      value === 'True' ||
      value === '1' ||
      value === 't' ||
      value === 'T' ||
      value === 'yes' ||
      value === 'YES' ||
      (typeof value === 'string' && value.trim().toLowerCase() === 'true')
      ? 1
      : 0;
  }
  if (field.type === 'json') return typeof value === 'string' ? value : JSON.stringify(value);
  if (field.type === 'relation' && Array.isArray(value)) return JSON.stringify(value);
  if (field.type === 'file') return typeof value === 'string' ? value : (value?.name || String(value));
  if (field.type === 'date') return new Date(value).toISOString();
  return String(value);
}

// Format retrieved database row with privacy and serialization checks
export function formatRecordOutput(
  fields: FieldDef[],
  row: any,
  auth?: AuthPayload,
  isAuthCollection?: boolean
): any {
  if (!row) return null;
  const formatted: any = { ...row };

  delete formatted.password;
  delete formatted.password_hash;
  delete formatted.tokenKey;

  const userFieldNames = new Set(fields.map((f) => f.name.toLowerCase()));
  if (!formatted.created && formatted.created_at && !userFieldNames.has('created')) formatted.created = formatted.created_at;
  if (!formatted.updated && formatted.updated_at && !userFieldNames.has('updated')) formatted.updated = formatted.updated_at;

  const rowKeys = Object.keys(row);

  for (const field of fields) {
    if (field.name === 'password' || field.name === 'tokenKey') {
      delete formatted[field.name];
    }

    let val = row[field.name];
    if (val === undefined) {
      const lowerName = field.name.toLowerCase();
      const matchedKey = rowKeys.find((k) => k.toLowerCase() === lowerName);
      if (matchedKey !== undefined) {
        val = row[matchedKey];
      }
    }

    if (val !== null && val !== undefined) {
      if (field.type === 'bool') {
        formatted[field.name] =
          val === 1 ||
          val === true ||
          val === '1' ||
          val === 'true' ||
          val === 'True' ||
          val === 't' ||
          val === 'T' ||
          val === 'yes' ||
          val === 'YES' ||
          (typeof val === 'string' && val.trim().toLowerCase() === 'true');
      } else if (field.type === 'json' || field.type === 'file') {
        try {
          formatted[field.name] = typeof val === 'string' ? JSON.parse(val) : val;
        } catch {
          formatted[field.name] = val;
        }
      } else if (
        field.type === 'relation' &&
        field.maxSelect &&
        field.maxSelect > 1 &&
        typeof val === 'string' &&
        val.trim().startsWith('[')
      ) {
        try {
          formatted[field.name] = JSON.parse(val);
        } catch {
          formatted[field.name] = val;
        }
      } else {
        formatted[field.name] = val;
      }
    } else if (field.type === 'bool') {
      formatted[field.name] = false;
    }
  }

  // Enforce emailVisibility for auth collections or records containing email
  const isAuth = isAuthCollection || fields.some((f) => f.name === 'emailVisibility');
  if (isAuth && ('email' in formatted || 'email' in row)) {
    const isSuperuser = !!(auth && auth.isSuperuser);
    const isOwner = !!(auth && auth.id === row.id);
    const isEmailVisible =
      row.emailVisibility === 1 ||
      row.emailVisibility === true ||
      row.emailVisibility === 'true';

    // If not superuser, not owner, and emailVisibility is false -> sanitize to empty string
    if (!isSuperuser && !isOwner && !isEmailVisible) {
      formatted.email = '';
    }
  }

  return formatted;
}

// Expand relation fields on formatted records when ?expand=field1,field2 or ?expand=* is passed
export function expandRecords(
  col: any,
  items: any[],
  expandParam: string | undefined,
  auth?: AuthPayload
): any[] {
  if (!expandParam || !items || items.length === 0) return items;
  const requestedFields = expandParam
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (requestedFields.length === 0) return items;

  const expandAll = requestedFields.includes('*');
  const relationFields = (col.fields || []).filter(
    (f: FieldDef) =>
      (f.type === 'relation' || Boolean(f.relationCollection)) &&
      f.relationCollection &&
      (expandAll || requestedFields.includes(f.name))
  );

  if (relationFields.length === 0) return items;

  for (const field of relationFields) {
    if (!field.relationCollection) continue;
    const targetCol = getCollection(field.relationCollection);
    if (!targetCol) continue;

    let targetField = 'id';
    try {
      targetField = field.relationField ? sanitizeIdentifier(field.relationField) : 'id';
    } catch {
      targetField = 'id';
    }

    const isTargetAuth = targetCol.type === 'auth' || targetCol.name === 'users';

    // Collect all unique foreign key IDs across all items
    const idsToFetch = new Set<string>();
    for (const item of items) {
      const rawVal = item[field.name];
      if (rawVal === undefined || rawVal === null || rawVal === '') continue;
      if (Array.isArray(rawVal)) {
        for (const v of rawVal) {
          if (v) idsToFetch.add(String(v));
        }
      } else {
        idsToFetch.add(String(rawVal));
      }
    }

    if (idsToFetch.size === 0) continue;

    const idsArray = Array.from(idsToFetch);
    const placeholders = idsArray.map(() => '?').join(', ');
    const recordsMap = new Map<string, any>();

    try {
      const rows = db
        .prepare(`SELECT * FROM "${targetCol.name}" WHERE "${targetField}" IN (${placeholders})`)
        .all(...idsArray) as any[];

      for (const r of rows) {
        if (evaluateRule(targetCol.rules?.view, auth, r)) {
          const formatted = formatRecordOutput(targetCol.fields, r, auth, isTargetAuth);
          recordsMap.set(String(r[targetField]), formatted);
        }
      }

      for (const item of items) {
        const rawVal = item[field.name];
        if (rawVal === undefined || rawVal === null || rawVal === '') continue;
        if (Array.isArray(rawVal)) {
          const expandedList = rawVal
            .map((v) => recordsMap.get(String(v)))
            .filter(Boolean);
          item.expand = item.expand || {};
          item.expand[field.name] = expandedList;
        } else {
          const expandedRec = recordsMap.get(String(rawVal));
          if (expandedRec) {
            item.expand = item.expand || {};
            item.expand[field.name] = expandedRec;
          }
        }
      }
    } catch {
      // Ignore expand lookup errors for invalid target columns
    }
  }

  return items;
}

// --- SCHEMA MANAGEMENT (Superuser Only) ---

collectionsRouter.get('/', requireSuperuser, (_req: Request, res: Response) => {
  const collections = listCollections();
  res.json({ items: collections, total: collections.length });
});

collectionsRouter.get('/:name/schema', requireSuperuser, (req: Request, res: Response) => {
  const name = getParam(req.params.name);
  const col = getCollection(name);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  res.json(col);
});

collectionsRouter.get('/:name', requireSuperuser, (req: Request, res: Response) => {
  const name = getParam(req.params.name);
  const col = getCollection(name);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  res.json(col);
});

collectionsRouter.post('/', requireSuperuser, (req: Request, res: Response) => {
  try {
    const created = createCollection(req.body);
    res.status(201).json(created);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

collectionsRouter.patch('/:name', requireSuperuser, (req: Request, res: Response) => {
  try {
    const name = getParam(req.params.name);
    const updated = updateCollection(name, req.body);
    res.json(updated);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

collectionsRouter.delete('/:name/truncate', requireSuperuser, (req: Request, res: Response) => {
  const name = getParam(req.params.name);
  const col = getCollection(name);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  try {
    const resRun = db.prepare(`DELETE FROM "${col.name}"`).run();
    deleteCollectionFiles(col.name);
    res.json({ success: true, changes: resRun.changes });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

collectionsRouter.delete('/:name', requireSuperuser, (req: Request, res: Response) => {
  const name = getParam(req.params.name);
  if (name === 'users' || name === '_superusers') {
    return res.status(400).json({ error: `Cannot delete core system collection ${name}` });
  }
  const deleted = deleteCollection(name);
  if (!deleted) return res.status(404).json({ error: 'Collection not found' });
  deleteCollectionFiles(name);
  res.json({ success: true });
});

// --- INDEX MANAGEMENT (Superuser Only) ---

// Get all active SQLite indexes for a collection/table
collectionsRouter.get('/:name/indexes', requireSuperuser, (req: Request, res: Response) => {
  try {
    const name = getParam(req.params.name);
    const indexes = getTableIndexes(name);
    res.json({ items: indexes, total: indexes.length });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Create an index for a collection/table
collectionsRouter.post('/:name/indexes', requireSuperuser, (req: Request, res: Response) => {
  try {
    const name = getParam(req.params.name);
    const result = createTableIndex(name, req.body);
    res.status(201).json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Drop an index from a collection/table
collectionsRouter.delete('/:name/indexes/:indexName', requireSuperuser, (req: Request, res: Response) => {
  try {
    const name = getParam(req.params.name);
    const indexName = getParam(req.params.indexName);
    const result = dropTableIndex(name, indexName);
    res.json({ success: result });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// --- RECORD CRUD ---

// List records with pagination, search, sort, and filter
collectionsRouter.get('/:collection/records', (req: Request, res: Response) => {
  try {
    const collectionName = getParam(req.params.collection);
    const col = getCollection(collectionName);
    if (!col) return res.status(404).json({ error: `Collection '${collectionName}' not found` });

    const auth = (req as any).auth as AuthPayload | undefined;
    const ruleCheck = ruleToSqlWhere(col.rules?.list, auth);
    if (!ruleCheck.allowed) {
      return res.status(403).json({ error: 'Access denied to list records', code: 403 });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 30));
    const offset = (page - 1) * limit;

    // Sorting
    const tableCols = getTableColumnNames(col.name);
    const hasCreatedAt = tableCols.has('created_at');
    const hasUpdatedAt = tableCols.has('updated_at');

    const defaultSortParam = hasCreatedAt ? '-created_at' : (tableCols.has('id') ? '-id' : '');
    const sortParam = (req.query.sort as string) || defaultSortParam;
    const isDesc = sortParam.startsWith('-');
    let rawSortField = sortParam.replace(/^[-+]/, '');

    if (rawSortField === 'created' && hasCreatedAt && !col.fields.some((f) => f.name.toLowerCase() === 'created')) {
      rawSortField = 'created_at';
    }
    if (rawSortField === 'updated' && hasUpdatedAt && !col.fields.some((f) => f.name.toLowerCase() === 'updated')) {
      rawSortField = 'updated_at';
    }

    let sortField = hasCreatedAt ? 'created_at' : (tableCols.has('id') ? 'id' : 'rowid');
    try {
      const sanitized = sanitizeIdentifier(rawSortField);
      if (tableCols.has(sanitized.toLowerCase()) || sanitized.toLowerCase() === 'id' || sanitized.toLowerCase() === 'rowid') {
        sortField = sanitized;
      }
    } catch {
      // keep fallback sortField
    }
    const sortOrder = isDesc ? 'DESC' : 'ASC';

    // Search & Filter
    const whereClauses: string[] = [];
    const params: any[] = [];

    if (ruleCheck.sql) {
      whereClauses.push(ruleCheck.sql);
      if (ruleCheck.params && ruleCheck.params.length > 0) {
        params.push(...ruleCheck.params);
      }
    }

    const searchQuery = req.query.search as string;
    if (searchQuery && col.fields.length > 0) {
      const textFields = col.fields.filter((f: FieldDef) => f.type === 'text');
      if (textFields.length > 0) {
        const searchTerms = textFields.map((f: FieldDef) => `"${f.name}" LIKE ?`).join(' OR ');
        whereClauses.push(`(${searchTerms})`);
        for (let i = 0; i < textFields.length; i++) {
          params.push(`%${searchQuery}%`);
        }
      }
    }

    // Support explicit id filter in query parameter ?id=123
    if (req.query.id !== undefined && req.query.id !== '') {
      whereClauses.push(`"id" = ?`);
      params.push(String(req.query.id));
    }

    // Exact match filters for field query params
    for (const field of col.fields) {
      if (req.query[field.name] !== undefined && req.query[field.name] !== '') {
        whereClauses.push(`"${field.name}" = ?`);
        params.push(formatFieldValue(field, req.query[field.name]));
      }
    }

    // Special filter expression (e.g. ?filter=id = 123 || title = "game")
    const filterQuery = req.query.filter as string;
    if (filterQuery && typeof filterQuery === 'string' && filterQuery.trim() !== '') {
      try {
        const parsed = parseFilterExpression(filterQuery, col);
        if (parsed.sql) {
          whereClauses.push(parsed.sql);
          if (parsed.params && parsed.params.length > 0) {
            params.push(...parsed.params);
          }
        }
      } catch (filterErr: any) {
        console.warn(`[Filter Parse Error]`, filterErr?.message);
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRow = db.prepare(`SELECT COUNT(*) as total FROM "${col.name}" ${whereSql}`).get(...params) as { total: number };
    const total = countRow ? countRow.total : 0;
    const totalPages = Math.ceil(total / limit) || 1;

    let rows: any[] = [];
    try {
      rows = db.prepare(`
        SELECT * FROM "${col.name}"
        ${whereSql}
        ORDER BY "${sortField}" ${sortOrder}
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];
    } catch {
      // Fallback order by created_at DESC or id DESC in case sort column is invalid on SQLite
      const fallbackSortCol = hasCreatedAt ? 'created_at' : (tableCols.has('id') ? 'id' : 'rowid');
      rows = db.prepare(`
        SELECT * FROM "${col.name}"
        ${whereSql}
        ORDER BY "${fallbackSortCol}" DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];
    }

    const isAuth = col.type === 'auth' || col.name === 'users';
    let formattedItems = rows.map((r) => formatRecordOutput(col.fields, r, auth, isAuth));
    if (req.query.expand && typeof req.query.expand === 'string') {
      formattedItems = expandRecords(col, formattedItems, req.query.expand, auth);
    }

    res.json({
      page,
      limit,
      total,
      totalPages,
      items: formattedItems
    });
  } catch (err: any) {
    console.error(`[Records Error]`, err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

// Get single record
collectionsRouter.get('/:collection/records/:id', (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const recordId = getParam(req.params.id);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const auth = (req as any).auth as AuthPayload | undefined;
  const row = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(recordId) as any;
  if (!row) return res.status(404).json({ error: 'Record not found' });

  if (!evaluateRule(col.rules?.view, auth, row)) {
    return res.status(403).json({ error: 'Access denied to view record', code: 403 });
  }

  const isAuth = col.type === 'auth' || col.name === 'users';
  const formatted = formatRecordOutput(col.fields, row, auth, isAuth);
  if (req.query.expand && typeof req.query.expand === 'string') {
    expandRecords(col, [formatted], req.query.expand, auth);
  }
  res.json(formatted);
});

// Create record
collectionsRouter.post('/:collection/records', (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const auth = (req as any).auth as AuthPayload | undefined;
  if (!evaluateRule(col.rules?.create, auth, req.body)) {
    return res.status(403).json({ error: 'Access denied to create record', code: 403 });
  }

  const id = req.body.id || crypto.randomUUID();
  const now = new Date().toISOString();
  const isAuth = col.type === 'auth' || col.name === 'users' || col.name === '_superusers';
  const bodyData = { ...req.body };
  delete bodyData.tokenKey;

  // Dedicated handling for _superusers collection
  if (col.name === '_superusers') {
    const password = bodyData.password;
    if (!password || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    const cleanEmail = String(bodyData.email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return res.status(400).json({ error: 'A valid email is required.' });
    }
    const existing = db.prepare("SELECT id FROM _superusers WHERE email = ?").get(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'A superuser with this email already exists.' });
    }
    const password_hash = hashPassword(password);
    db.prepare(`
      INSERT INTO _superusers (id, email, password_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, cleanEmail, password_hash, now, now);
    const createdRec = {
      id,
      email: cleanEmail,
      created: now,
      updated: now,
      created_at: now,
      updated_at: now,
    };
    broadcastRecordEvent('create', '_superusers', createdRec);
    return res.status(201).json(createdRec);
  }

  // Auto-hash password for auth collections or password fields
  if (bodyData.password && typeof bodyData.password === 'string' && bodyData.password.trim() !== '') {
    bodyData.password = hashPassword(bodyData.password);
  } else if (isAuth) {
    // Generate a secure default random hash if password omitted
    bodyData.password = hashPassword(crypto.randomBytes(16).toString('hex'));
  }

  // Save physical files to data/files/<collection>/<recordId>/<filename>
  try {
    for (const field of col.fields) {
      if (field.type === 'file' || field.name === 'avatar') {
        if (bodyData[field.name]) {
          bodyData[field.name] = saveRecordFile(col.name, id, bodyData[field.name], field);
        }
      }
    }
  } catch (fileErr: any) {
    return res.status(400).json({ error: fileErr.message });
  }

  const tableCols = getTableColumnNames(col.name);
  const hasCreatedAt = tableCols.has('created_at');
  const hasUpdatedAt = tableCols.has('updated_at');

  const fieldNames: string[] = ['id'];
  const placeholders: string[] = ['?'];
  const values: any[] = [id];

  if (hasCreatedAt) {
    fieldNames.push('created_at');
    placeholders.push('?');
    values.push(now);
  }
  if (hasUpdatedAt) {
    fieldNames.push('updated_at');
    placeholders.push('?');
    values.push(now);
  }

  for (const field of col.fields) {
    if (field.required && (bodyData[field.name] === undefined || bodyData[field.name] === null || bodyData[field.name] === '')) {
      return res.status(400).json({ error: `Field '${field.name}' is required` });
    }
    if (bodyData[field.name] !== undefined) {
      const colIdent = sanitizeIdentifier(field.name.trim().toLowerCase());
      if (tableCols.has(colIdent)) {
        fieldNames.push(`"${colIdent}"`);
        placeholders.push('?');
        values.push(formatFieldValue(field, bodyData[field.name]));
      }
    }
  }

  try {
    const insertSql = `INSERT INTO "${col.name}" (${fieldNames.join(', ')}) VALUES (${placeholders.join(', ')})`;
    db.prepare(insertSql).run(...values);

    // Keep _users sync for users / auth collection
    if (col.name === 'users' || col.type === 'auth') {
      try {
        const username = bodyData.username || bodyData.name || (bodyData.email ? bodyData.email.split('@')[0] : id);
        const email = bodyData.email || '';
        const passwordHash = bodyData.password || hashPassword(crypto.randomUUID());
        db.prepare(`
          INSERT OR REPLACE INTO _users (id, username, email, password_hash, role, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'user', ?, ?)
        `).run(id, username, email, passwordHash, now, now);
      } catch {}
    }

    const inserted = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(id) as any;
    const formatted = formatRecordOutput(col.fields, inserted, auth, isAuth);
    broadcastRecordEvent('create', col.name, formatted);
    res.status(201).json(formatted);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Update record
collectionsRouter.patch('/:collection/records/:id', (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const recordId = getParam(req.params.id);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const auth = (req as any).auth as AuthPayload | undefined;
  const existing = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(recordId);
  if (!existing) return res.status(404).json({ error: 'Record not found' });

  if (!evaluateRule(col.rules?.update, auth, existing)) {
    return res.status(403).json({ error: 'Access denied to update record', code: 403 });
  }

  const isAuth = col.type === 'auth' || col.name === 'users';
  const bodyData = { ...req.body };
  const now = new Date().toISOString();

  // Dedicated handling for _superusers collection update
  if (col.name === '_superusers') {
    const existing = db.prepare("SELECT * FROM _superusers WHERE id = ?").get(recordId) as any;
    if (!existing) return res.status(404).json({ error: 'Superuser not found' });
    let email = existing.email;
    let password_hash = existing.password_hash;
    if (bodyData.email && bodyData.email.trim()) {
      email = bodyData.email.trim().toLowerCase();
      const duplicate = db.prepare("SELECT id FROM _superusers WHERE email = ? AND id != ?").get(email, recordId);
      if (duplicate) return res.status(409).json({ error: 'A superuser with this email already exists.' });
    }
    if (bodyData.password && typeof bodyData.password === 'string' && bodyData.password.trim() !== '') {
      if (bodyData.password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      password_hash = hashPassword(bodyData.password);
    }
    db.prepare("UPDATE _superusers SET email = ?, password_hash = ?, updated_at = ? WHERE id = ?").run(email, password_hash, now, recordId);
    const updatedRec = {
      id: recordId,
      email,
      created: existing.created_at,
      updated: now,
      created_at: existing.created_at,
      updated_at: now,
    };
    broadcastRecordEvent('update', '_superusers', updatedRec);
    return res.json(updatedRec);
  }

  // If password is being updated, hash it; if empty/omitted, don't overwrite
  if (bodyData.password !== undefined) {
    if (bodyData.password && typeof bodyData.password === 'string' && bodyData.password.trim() !== '') {
      bodyData.password = hashPassword(bodyData.password);
    } else {
      delete bodyData.password;
    }
  }

  // Save physical files to data/files/<collection>/<recordId>/<filename>
  try {
    for (const field of col.fields) {
      if (field.type === 'file' || field.name === 'avatar') {
        if (bodyData[field.name] !== undefined) {
          const oldFile = existing[field.name];
          const newFile = saveRecordFile(col.name, recordId, bodyData[field.name], field);
          bodyData[field.name] = newFile;
          // Unlink previous file if replaced
          if (oldFile && typeof oldFile === 'string' && oldFile !== newFile) {
            try {
              const oldPath = path.resolve(FILES_DIR, col.name, recordId, oldFile);
              if (oldPath.startsWith(FILES_DIR) && fs.existsSync(oldPath)) {
                fs.unlinkSync(oldPath);
              }
            } catch {}
          }
        }
      }
    }
  } catch (fileErr: any) {
    return res.status(400).json({ error: fileErr.message });
  }

  const tableCols = getTableColumnNames(col.name);
  const hasUpdatedAt = tableCols.has('updated_at');

  const updates: string[] = [];
  const values: any[] = [];

  if (hasUpdatedAt) {
    updates.push('"updated_at" = ?');
    values.push(now);
  }

  for (const field of col.fields) {
    if (bodyData[field.name] !== undefined) {
      const colIdent = sanitizeIdentifier(field.name.trim().toLowerCase());
      if (tableCols.has(colIdent)) {
        updates.push(`"${colIdent}" = ?`);
        values.push(formatFieldValue(field, bodyData[field.name]));
      }
    }
  }

  if (updates.length === 0) {
    const updated = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(recordId) as any;
    const formatted = formatRecordOutput(col.fields, updated, auth, isAuth);
    return res.json(formatted);
  }

  values.push(recordId);

  try {
    db.prepare(`UPDATE "${col.name}" SET ${updates.join(', ')} WHERE id = ?`).run(...values);

    // Keep _users sync for users / auth collection
    if (isAuth) {
      try {
        const username = bodyData.username || bodyData.name;
        const email = bodyData.email;
        if (email || username || bodyData.password) {
          const userUpdates: string[] = ['updated_at = ?'];
          const userVals: any[] = [now];
          if (email) {
            userUpdates.push('email = ?');
            userVals.push(email);
          }
          if (username) {
            userUpdates.push('username = ?');
            userVals.push(username);
          }
          if (bodyData.password) {
            userUpdates.push('password_hash = ?');
            userVals.push(bodyData.password);
          }
          userVals.push(recordId);
          db.prepare(`UPDATE _users SET ${userUpdates.join(', ')} WHERE id = ?`).run(...userVals);
        }
      } catch {}
    }

    const updated = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(recordId) as any;
    const formatted = formatRecordOutput(col.fields, updated, auth, isAuth);
    broadcastRecordEvent('update', col.name, formatted);
    res.json(formatted);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Delete record
collectionsRouter.delete('/:collection/records/:id', (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const recordId = getParam(req.params.id);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const auth = (req as any).auth as AuthPayload | undefined;
  const existing = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(recordId);
  if (!existing) return res.status(404).json({ error: 'Record not found' });

  if (!evaluateRule(col.rules?.delete, auth, existing)) {
    return res.status(403).json({ error: 'Access denied to delete record', code: 403 });
  }

  // Dedicated handling for _superusers deletion
  if (col.name === '_superusers') {
    const countRow = db.prepare("SELECT COUNT(*) as count FROM _superusers").get() as { count: number };
    if (countRow.count <= 1) {
      return res.status(400).json({ error: 'Cannot delete the only remaining superuser account.' });
    }
    db.prepare("DELETE FROM _superusers WHERE id = ?").run(recordId);
    broadcastRecordEvent('delete', '_superusers', { id: recordId });
    return res.json({ success: true, id: recordId });
  }

  const isAuth = col.type === 'auth' || col.name === 'users' || col.name === '_superusers';
  const formattedExisting = formatRecordOutput(col.fields, existing, auth, isAuth);

  // Cascade delete dependent records if any collection has a relation field with cascadeDelete: true
  try {
    const allCols = listCollections();
    for (const otherCol of allCols) {
      for (const field of otherCol.fields || []) {
        if (
          (field.type === 'relation' || Boolean(field.relationCollection)) &&
          field.relationCollection === col.name &&
          field.cascadeDelete
        ) {
          const targetColName = field.relationField ? sanitizeIdentifier(field.relationField) : 'id';
          const refVal = (existing as any)[targetColName];
          if (refVal !== undefined && refVal !== null) {
            db.prepare(`DELETE FROM "${otherCol.name}" WHERE "${sanitizeIdentifier(field.name)}" = ?`).run(String(refVal));
          }
        }
      }
    }
  } catch (cascadeErr) {
    console.warn('[Cascade Delete Warning]', cascadeErr);
  }

  db.prepare(`DELETE FROM "${col.name}" WHERE id = ?`).run(recordId);
  deleteRecordFiles(col.name, recordId);
  broadcastRecordEvent('delete', col.name, formattedExisting || { id: recordId });
  res.json({ success: true, id: recordId });
});

// --- AUTH COLLECTION METHODS ---

// 1. List available auth methods for the collection (OAuth2 providers, Password, MFA, OTP)
collectionsRouter.get('/:collection/auth-methods', (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  if (col.type !== 'auth' && col.name !== 'users') {
    return res.status(400).json({ error: `Collection '${collectionName}' is not an auth collection` });
  }

  const options = col.options || {};
  const allowPassword = options.allowEmailAuth !== false;
  const allowUsername = options.allowUsernameAuth !== false;
  const allowOAuth2 = Boolean(options.allowOAuth2Auth);
  const allowMfa = Boolean(options.allowMfa);
  const allowOtp = Boolean(options.allowOtpAuth);

  const configuredProviders = options.oauth2?.providers || [
    { name: 'google', displayName: 'Google', enabled: true },
    { name: 'github', displayName: 'GitHub', enabled: true },
    { name: 'discord', displayName: 'Discord', enabled: false },
    { name: 'microsoft', displayName: 'Microsoft', enabled: false }
  ];

  const origin = req.get('origin') || req.get('host') || 'http://localhost:8090';
  const baseUrl = origin.startsWith('http') ? origin : `http://${origin}`;

  const authProviders = allowOAuth2
    ? configuredProviders
        .filter((p: any) => p.enabled !== false)
        .map((p: any) => ({
          name: p.name,
          displayName: p.displayName || p.name,
          state: crypto.randomBytes(16).toString('hex'),
          codeVerifier: crypto.randomBytes(32).toString('hex'),
          codeChallenge: crypto.randomBytes(32).toString('hex'),
          codeChallengeMethod: 'S256',
          authUrl: p.authUrl || `${baseUrl}/api/collections/${col.name}/auth-with-oauth2?provider=${p.name}`,
          clientId: p.clientId || ''
        }))
    : [];

  res.json({
    mfa: {
      enabled: allowMfa,
      duration: options.mfa?.duration || 600
    },
    otp: {
      enabled: allowOtp,
      duration: 600
    },
    password: {
      enabled: allowPassword,
      identityFields: [
        'email',
        ...(allowUsername ? ['username', 'name'] : [])
      ]
    },
    oauth2: {
      enabled: allowOAuth2,
      providers: authProviders
    },
    authProviders
  });
});

// 2. Authenticate with OAuth2 provider
collectionsRouter.post('/:collection/auth-with-oauth2', async (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  if (col.type !== 'auth' && col.name !== 'users') {
    return res.status(400).json({ error: `Collection '${collectionName}' is not an auth collection` });
  }
  if (!col.options?.allowOAuth2Auth) {
    return res.status(403).json({ error: 'OAuth2 authentication is not enabled for this collection' });
  }

  const { provider, token: clientToken, createData } = req.body;
  if (!provider) {
    return res.status(400).json({ error: 'OAuth2 provider name is required' });
  }
  if (!clientToken || typeof clientToken !== 'string') {
    return res.status(400).json({ error: 'Valid OAuth2 provider access token is required' });
  }

  // Resolve user info from verified provider token
  let oauthUser: { id?: string; email: string; name?: string; avatarUrl?: string; raw?: any } | null = null;

  try {
    // Exchange token with provider APIs
    if (provider === 'google') {
      const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${clientToken}` }
      });
      if (resp.ok) {
        const info: any = await resp.json();
        oauthUser = { id: info.sub, email: info.email, name: info.name, avatarUrl: info.picture, raw: info };
      }
    } else if (provider === 'github') {
      const resp = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${clientToken}`, 'User-Agent': 'AlsaBase' }
      });
      if (resp.ok) {
        const info: any = await resp.json();
        let email = info.email;
        if (!email) {
          const emailResp = await fetch('https://api.github.com/user/emails', {
            headers: { Authorization: `Bearer ${clientToken}`, 'User-Agent': 'AlsaBase' }
          });
          if (emailResp.ok) {
            const emails: any = await emailResp.json();
            const primary = emails.find((e: any) => e.primary && e.verified) || emails[0];
            if (primary) email = primary.email;
          }
        }
        oauthUser = { id: String(info.id), email: email || `${info.login}@github.oauth`, name: info.name || info.login, avatarUrl: info.avatar_url, raw: info };
      }
    } else if (provider === 'discord') {
      const resp = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${clientToken}` }
      });
      if (resp.ok) {
        const info: any = await resp.json();
        oauthUser = { id: info.id, email: info.email || `${info.username}@discord.oauth`, name: info.global_name || info.username, avatarUrl: info.avatar ? `https://cdn.discordapp.com/avatars/${info.id}/${info.avatar}.png` : undefined, raw: info };
      }
    } else {
      return res.status(400).json({ error: `Unsupported OAuth2 provider '${provider}'` });
    }
  } catch (err: any) {
    return res.status(400).json({ error: `Failed to exchange OAuth2 token: ${err.message}` });
  }

  if (!oauthUser || !oauthUser.email) {
    return res.status(400).json({ error: 'Failed to retrieve email address from OAuth2 provider' });
  }

  const cleanEmail = oauthUser.email.trim().toLowerCase();
  const now = new Date().toISOString();

  // Find existing record by email
  let existing = db.prepare(`SELECT * FROM "${col.name}" WHERE email = ?`).get(cleanEmail) as any;
  let isNew = false;

  if (!existing) {
    isNew = true;
    const newId = crypto.randomUUID();
    const defaultPassword = hashPassword(crypto.randomBytes(24).toString('hex'));
    const userName = oauthUser.name || cleanEmail.split('@')[0];

    const fieldsToInsert = ['id', 'email', 'name', 'password', 'verified', 'emailVisibility', 'created_at', 'updated_at'];
    const placeholders = ['?', '?', '?', '?', 1, 0, '?', '?'];
    const values: any[] = [newId, cleanEmail, userName, defaultPassword, now, now];

    // Merge any optional custom createData fields
    if (createData && typeof createData === 'object') {
      for (const field of col.fields) {
        if (!['id', 'email', 'name', 'password', 'verified', 'emailVisibility', 'created_at', 'updated_at'].includes(field.name) && createData[field.name] !== undefined) {
          fieldsToInsert.push(`"${field.name}"`);
          placeholders.push('?');
          values.push(formatFieldValue(field, createData[field.name]));
        }
      }
    }

    try {
      db.prepare(`INSERT INTO "${col.name}" (${fieldsToInsert.join(', ')}) VALUES (${placeholders.join(', ')})`).run(...values);
      existing = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(newId) as any;

      // Keep _users in sync
      try {
        db.prepare(`
          INSERT OR REPLACE INTO _users (id, username, email, password_hash, role, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'user', ?, ?)
        `).run(newId, userName, cleanEmail, defaultPassword, now, now);
      } catch {}
    } catch (insertErr: any) {
      return res.status(400).json({ error: `Failed to create auth record: ${insertErr.message}` });
    }
  }

  // Check MFA
  if (col.options?.allowMfa) {
    const mfaId = crypto.randomUUID();
    const mfaOtp = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
      VALUES (?, ?, ?, 'mfa', ?, ?, ?)
    `).run(mfaId, existing.id, cleanEmail, mfaOtp, expiresAt, now);

    // Send email if configured
    try {
      const settings = getAllSettings();
      if (settings.email.enabled) {
        const { subject, body } = renderEmailTemplate(settings.email.templates.otp || { subject: 'Verification Code', body: 'Your code is {OTP}' }, {
          OTP: mfaOtp,
          OTP_CODE: mfaOtp,
          USER_EMAIL: cleanEmail
        });
        sendEmail({ to: cleanEmail, subject, html: body }).catch(() => {});
      }
    } catch {}

    return res.json({
      mfaId,
      mfaRequired: true,
      duration: 600,
      message: 'Multi-factor authentication code required'
    });
  }

  const authPayload: AuthPayload = {
    id: existing.id,
    email: existing.email || cleanEmail,
    username: existing.username || existing.name || cleanEmail.split('@')[0],
    isSuperuser: false,
    role: existing.role || 'user'
  };

  const token = generateToken(authPayload);
  const formatted = formatRecordOutput(col.fields, existing, authPayload, true);

  return res.json({
    token,
    record: formatted,
    meta: {
      isNew,
      provider,
      rawUser: oauthUser.raw || oauthUser
    }
  });
});

// 3. Authenticate record with password
collectionsRouter.post('/:collection/auth-with-password', async (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  if (collectionName === '_superusers') {
    return res.status(403).json({ error: 'Superuser authentication must use /api/auth/superusers/login' });
  }
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  if (col.type !== 'auth' && col.name !== 'users') {
    return res.status(400).json({ error: `Collection '${collectionName}' is not an auth collection` });
  }

  const { identity, password, isSuperuser, role } = req.body;
  if (
    isSuperuser === true ||
    (typeof role === 'string' && ['admin', 'superuser'].includes(role.trim().toLowerCase()))
  ) {
    return res.status(403).json({ error: 'Superusers cannot log in via collection auth endpoints. Use /api/auth/superusers/login instead.' });
  }
  if (!identity || !password) {
    return res.status(400).json({ error: 'Identity (email, username, or name) and password are required' });
  }

  const cleanIdentity = identity.trim();
  const hasUsernameCol = col.fields.some((f) => f.name === 'username');
  const hasNameCol = col.fields.some((f) => f.name === 'name');

  let query = `SELECT * FROM "${col.name}" WHERE email = ?`;
  const params: any[] = [cleanIdentity.toLowerCase()];

  if (hasUsernameCol) {
    query += ` OR username = ?`;
    params.push(cleanIdentity);
  }
  if (hasNameCol) {
    query += ` OR name = ?`;
    params.push(cleanIdentity);
  }

  // Query internal user as fallback
  const userInInternal = db.prepare('SELECT * FROM _users WHERE email = ? OR username = ?').get(cleanIdentity.toLowerCase(), cleanIdentity) as any;

  let record = db.prepare(query).get(...params) as any;
  if (!record && userInInternal && (col.name === 'users' || col.type === 'auth')) {
    record = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(userInInternal.id) as any;
  }

  const passwordHash = record?.password || userInInternal?.password_hash;

  if (!record || !passwordHash || !verifyPassword(password, passwordHash)) {
    return res.status(400).json({ error: 'Failed to authenticate: Invalid identity or password' });
  }

  const cleanEmail = record.email || userInInternal?.email || '';

  // Check MFA requirement
  if (col.options?.allowMfa) {
    const mfaId = crypto.randomUUID();
    const mfaOtp = String(crypto.randomInt(100000, 999999));
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    db.prepare(`
      INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
      VALUES (?, ?, ?, 'mfa', ?, ?, ?)
    `).run(mfaId, record.id, cleanEmail, mfaOtp, expiresAt, now);

    try {
      const settings = getAllSettings();
      if (settings.email.enabled && cleanEmail) {
        const { subject, body } = renderEmailTemplate(settings.email.templates.otp || { subject: 'Verification Code', body: 'Your code is {OTP}' }, {
          OTP: mfaOtp,
          OTP_CODE: mfaOtp,
          USER_EMAIL: cleanEmail
        });
        sendEmail({ to: cleanEmail, subject, html: body }).catch(() => {});
      }
    } catch {}

    return res.json({
      mfaId,
      mfaRequired: true,
      duration: 600,
      message: 'A multi-factor authentication verification code has been sent to your email.'
    });
  }

  const authPayload: AuthPayload = {
    id: record.id,
    email: cleanEmail,
    username: record.username || record.name || userInInternal?.username || cleanEmail.split('@')[0] || record.id,
    isSuperuser: false,
    role: record.role || userInInternal?.role || 'user'
  };

  const token = generateToken(authPayload);
  const formatted = formatRecordOutput(col.fields, record, authPayload, true);

  return res.json({
    token,
    record: formatted
  });
});

// 4. Verify MFA / OTP code to complete login
collectionsRouter.post(['/:collection/auth-with-mfa', '/:collection/auth-with-otp'], (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  if (collectionName === '_superusers') {
    return res.status(403).json({ error: 'Superuser authentication must use /api/auth/superusers/login' });
  }
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const { mfaId, otpId, otp, password, email } = req.body;
  const resolvedId = mfaId || otpId;
  const resolvedOtp = otp || password;
  if (!resolvedOtp) {
    return res.status(400).json({ error: 'Verification code (otp) is required' });
  }

  const cleanOtp = String(resolvedOtp).trim();
  const now = new Date().toISOString();
  const attemptKey = resolvedId ? `mfa:${resolvedId}` : `otp:${String(email || '').trim().toLowerCase()}`;

  let authRow: any = null;
  if (resolvedId) {
    authRow = db.prepare("SELECT * FROM _auth_tokens WHERE id = ? AND token = ? AND expires_at > ?").get(resolvedId, cleanOtp, now) as any;
  }
  if (!authRow && email) {
    authRow = db.prepare("SELECT * FROM _auth_tokens WHERE email = ? AND token = ? AND expires_at > ?").get(email.trim().toLowerCase(), cleanOtp, now) as any;
  }

  if (!authRow) {
    if (recordFailedOtpAttempt(attemptKey)) {
      if (resolvedId) {
        db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(resolvedId);
      } else if (email) {
        db.prepare("DELETE FROM _auth_tokens WHERE email = ? AND type IN ('mfa', 'otp')").run(email.trim().toLowerCase());
      }
      return res.status(429).json({ error: 'Too many failed verification attempts. Please request a new code.' });
    }
    return res.status(400).json({ error: 'Invalid or expired verification code' });
  }

  clearFailedOtpAttempts(attemptKey);

  const record = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(authRow.user_id) as any;
  if (!record) {
    return res.status(404).json({ error: 'User record not found' });
  }

  db.prepare("DELETE FROM _auth_tokens WHERE id = ?").run(authRow.id);

  const authPayload: AuthPayload = {
    id: record.id,
    email: record.email || authRow.email || '',
    username: record.username || record.name || record.email?.split('@')[0] || record.id,
    isSuperuser: false,
    role: record.role || 'user'
  };

  const token = generateToken(authPayload);
  const formatted = formatRecordOutput(col.fields, record, authPayload, true);

  return res.json({
    token,
    record: formatted
  });
});

// 5. Request / Resend MFA or OTP Code
collectionsRouter.post(['/:collection/request-mfa-otp', '/:collection/request-otp'], async (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  if (collectionName === '_superusers') {
    return res.status(403).json({ error: 'Superuser authentication must use /api/auth/superusers/login' });
  }
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const { email, mfaId } = req.body;
  if (!email && !mfaId) {
    return res.status(400).json({ error: 'Email or mfaId is required' });
  }

  let userRecord: any = null;
  if (email) {
    userRecord = db.prepare(`SELECT * FROM "${col.name}" WHERE email = ?`).get(email.trim().toLowerCase()) as any;
  } else if (mfaId) {
    const existingToken = db.prepare("SELECT * FROM _auth_tokens WHERE id = ?").get(mfaId) as any;
    if (existingToken) {
      userRecord = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(existingToken.user_id) as any;
    }
  }

  if (!userRecord) {
    return res.status(404).json({ error: 'User not found' });
  }

  const cleanEmail = userRecord.email;
  const newMfaId = crypto.randomUUID();
  const otpCode = String(crypto.randomInt(100000, 999999));
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO _auth_tokens (id, user_id, email, type, token, expires_at, created_at)
    VALUES (?, ?, ?, 'mfa', ?, ?, ?)
  `).run(newMfaId, userRecord.id, cleanEmail, otpCode, expiresAt, now);

  try {
    const settings = getAllSettings();
    if (settings.email.enabled) {
      const { subject, body } = renderEmailTemplate(settings.email.templates.otp || { subject: 'Verification Code', body: 'Your code is {OTP}' }, {
        OTP: otpCode,
        OTP_CODE: otpCode,
        USER_EMAIL: cleanEmail
      });
      await sendEmail({ to: cleanEmail, subject, html: body });
    }
  } catch {}

  return res.json({
    otpId: newMfaId,
    mfaId: newMfaId,
    message: 'Verification code sent to your email.'
  });
});

// Forward collection-scoped password reset, verification, and email change routes to authRouter
collectionsRouter.post(
  [
    '/:collection/request-password-reset',
    '/:collection/confirm-password-reset',
    '/:collection/request-verification',
    '/:collection/confirm-verification',
    '/:collection/request-email-change',
    '/:collection/confirm-email-change',
  ],
  (req: Request, res: Response, next) => {
    const action = req.path.split('/').pop();
    req.url = `/${action}`;
    return authRouter(req, res, next);
  }
);

// 6. Refresh auth token
collectionsRouter.post('/:collection/auth-refresh', requireAuth, (req: Request, res: Response) => {
  const collectionName = getParam(req.params.collection);
  const col = getCollection(collectionName);
  if (!col) return res.status(404).json({ error: 'Collection not found' });

  const auth = (req as any).auth as AuthPayload;
  const record = db.prepare(`SELECT * FROM "${col.name}" WHERE id = ?`).get(auth.id) as any;
  if (!record) return res.status(404).json({ error: 'Record not found' });

  const token = generateToken(auth);
  const formatted = formatRecordOutput(col.fields, record, auth, true);

  return res.json({
    token,
    record: formatted
  });
});
