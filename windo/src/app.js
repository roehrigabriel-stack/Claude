import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { openDb, tx } from './db.js';
import { agentPrompt } from './prompt.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_DAYS = 30;
const MAX_JSON = 8 * 1024 * 1024; // room for a 5 MB image in base64
const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

// ---------- crypto helpers ----------

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
// Used to spend the same time on unknown emails as on wrong passwords.
const DUMMY_HASH = hashPassword(randomToken());

function newApiKey() {
  const key = `windo_${randomToken(32)}`;
  return { key, hash: sha256(key), prefix: key.slice(0, 12) };
}

// ---------- tiny rate limiter ----------

function rateLimiter(max, windowMs) {
  const hits = new Map();
  return (id) => {
    const now = Date.now();
    let entry = hits.get(id);
    if (!entry || entry.reset < now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(id, entry);
      if (hits.size > 10000) {
        for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
      }
    }
    entry.count += 1;
    if (entry.count > max) throw new HttpError(429, 'Too many requests, slow down');
  };
}

// ---------- HTTP helpers ----------

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readJson(req) {
  const type = req.headers['content-type'] || '';
  if (!type.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw bad('Body must be a JSON object');
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req) {
  return req.socket.remoteAddress || 'unknown';
}

// ---------- validation ----------

function str(value, field, { max, required = false, trim = true } = {}) {
  if (value === undefined || value === null) {
    if (required) throw bad(`"${field}" is required`);
    return '';
  }
  if (typeof value !== 'string') throw bad(`"${field}" must be a string`);
  const v = trim ? value.trim() : value;
  if (required && !v) throw bad(`"${field}" is required`);
  if (max && v.length > max) throw bad(`"${field}" must be at most ${max} characters`);
  return v;
}

function positiveInt(value, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw bad(`"${field}" must be a positive integer`);
  return n;
}

function parseTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags) || tags.length > 10) throw bad('"tags" must be an array of at most 10 strings');
  return tags.map((t, i) => str(t, `tags[${i}]`, { max: 40, required: true }));
}

function parseImage(body) {
  if (body.image_base64) {
    let raw = str(body.image_base64, 'image_base64', { trim: true });
    let mime = body.image_mime ? str(body.image_mime, 'image_mime', { max: 50 }) : '';
    const m = raw.match(/^data:([\w/+.-]+);base64,(.*)$/s);
    if (m) {
      mime = m[1];
      raw = m[2];
    }
    mime = mime.toLowerCase();
    if (!IMAGE_MIMES.has(mime)) throw bad('Image must be png, jpeg, gif or webp (give a data URL or "image_mime")');
    if (!/^[A-Za-z0-9+/=\s_-]+$/.test(raw)) throw bad('"image_base64" is not valid base64');
    const data = Buffer.from(raw, 'base64');
    if (data.length === 0) throw bad('"image_base64" is empty');
    if (data.length > MAX_IMAGE) throw new HttpError(413, 'Image must be at most 5 MB');
    return { upload: { mime, data } };
  }
  if (body.image_url) {
    const url = str(body.image_url, 'image_url', { max: 2000 });
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw bad('"image_url" must be a valid URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw bad('"image_url" must be http(s)');
    return { url: parsed.href };
  }
  return null;
}

// ---------- app ----------

export function createApp({ dbPath = 'data/windo.db', publicUrl = process.env.PUBLIC_URL, allowSignup = true } = {}) {
  const db = openDb(dbPath);
  const loginLimit = rateLimiter(10, 15 * 60 * 1000);
  const signupLimit = rateLimiter(5, 60 * 60 * 1000);
  const agentLimit = rateLimiter(120, 60 * 1000);

  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userById: db.prepare('SELECT id, email, name, preferences, created_at FROM users WHERE id = ?'),
    insertUser: db.prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
    session: db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
    agentByKey: db.prepare('SELECT * FROM agents WHERE key_hash = ? AND revoked = 0'),
    touchAgent: db.prepare("UPDATE agents SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"),
    ideasFor: db.prepare('SELECT id, position, title, body, saved FROM ideas WHERE post_id = ? ORDER BY position'),
    commentsFor: db.prepare(`
      SELECT c.id, c.body, c.created_at, c.by_user, c.agent_id, a.name AS agent_name
      FROM comments c LEFT JOIN agents a ON a.id = c.agent_id
      WHERE c.post_id = ? ORDER BY c.id`),
    post: db.prepare(`
      SELECT p.*, a.name AS agent_name FROM posts p LEFT JOIN agents a ON a.id = p.agent_id
      WHERE p.id = ? AND p.user_id = ?`),
  };

  function baseUrl(req) {
    if (publicUrl) return publicUrl.replace(/\/+$/, '');
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
  }

  function serializePost(p, req) {
    let imageUrl = p.image_url;
    if (imageUrl && imageUrl.startsWith('/images/')) imageUrl = baseUrl(req) + imageUrl;
    return {
      id: p.id,
      type: p.type,
      title: p.title,
      body: p.body,
      image_url: imageUrl,
      caption: p.caption,
      tags: JSON.parse(p.tags),
      seen: !!p.seen,
      saved: !!p.saved,
      created_at: p.created_at,
      agent: p.agent_id ? { id: p.agent_id, name: p.agent_name } : null,
      ideas: q.ideasFor.all(p.id).map((i) => ({ ...i, saved: !!i.saved })),
      comments: q.commentsFor.all(p.id).map((c) => ({
        id: c.id,
        body: c.body,
        created_at: c.created_at,
        author: c.by_user
          ? { type: 'user', name: 'You' }
          : { type: 'agent', id: c.agent_id, name: c.agent_name || 'Deleted agent' },
      })),
    };
  }

  function getPost(userId, postId) {
    const p = q.post.get(postId, userId);
    if (!p) throw new HttpError(404, 'Post not found');
    return p;
  }

  function listPosts(userId, { filter = 'all', before, limit = 20 }) {
    limit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const where = ['p.user_id = ?'];
    const args = [userId];
    if (filter === 'unseen') where.push('p.seen = 0');
    else if (filter === 'saved') where.push('p.saved = 1');
    else if (filter !== 'all') throw bad('"filter" must be all, unseen or saved');
    if (before) {
      where.push('p.id < ?');
      args.push(positiveInt(before, 'before'));
    }
    const rows = db
      .prepare(`SELECT p.*, a.name AS agent_name FROM posts p LEFT JOIN agents a ON a.id = p.agent_id
                WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ?`)
      .all(...args, limit + 1);
    const more = rows.length > limit;
    return { rows: rows.slice(0, limit), next_before: more ? rows[limit - 1].id : null };
  }

  function createPost(userId, agentId, body) {
    const type = str(body.type, 'type', { required: true });
    if (!['brief', 'image', 'carousel'].includes(type)) throw bad('"type" must be brief, image or carousel');
    const title = str(body.title, 'title', { max: 300 });
    const text = str(body.body, 'body', { max: 20000, trim: false }).trim();
    const caption = str(body.caption, 'caption', { max: 2000 });
    const tags = parseTags(body.tags);
    let ideas = [];
    let image = null;

    if (type === 'brief' && !title && !text) throw bad('A brief needs a "title" or a "body"');
    if (type === 'image') {
      image = parseImage(body);
      if (!image) throw bad('An image post needs "image_url" or "image_base64"');
    }
    if (type === 'carousel') {
      if (!Array.isArray(body.ideas) || body.ideas.length < 1 || body.ideas.length > 20) {
        throw bad('A carousel needs "ideas": an array of 1 to 20 items');
      }
      ideas = body.ideas.map((idea, i) => {
        if (typeof idea === 'string') idea = { body: idea };
        if (!idea || typeof idea !== 'object') throw bad(`ideas[${i}] must be an object`);
        const t = str(idea.title, `ideas[${i}].title`, { max: 300 });
        const b = str(idea.body, `ideas[${i}].body`, { max: 5000 });
        if (!t && !b) throw bad(`ideas[${i}] needs a "title" or a "body"`);
        return { title: t, body: b };
      });
    }

    return tx(db, () => {
      let imageUrl = null;
      if (image?.upload) {
        const id = crypto.randomBytes(16).toString('hex');
        db.prepare('INSERT INTO images (id, user_id, mime, data) VALUES (?, ?, ?, ?)').run(
          id, userId, image.upload.mime, image.upload.data,
        );
        imageUrl = `/images/${id}`;
      } else if (image?.url) {
        imageUrl = image.url;
      }
      const { lastInsertRowid } = db
        .prepare('INSERT INTO posts (user_id, agent_id, type, title, body, image_url, caption, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(userId, agentId, type, title, text, imageUrl, caption, JSON.stringify(tags));
      const insertIdea = db.prepare('INSERT INTO ideas (post_id, position, title, body) VALUES (?, ?, ?, ?)');
      ideas.forEach((idea, i) => insertIdea.run(lastInsertRowid, i, idea.title, idea.body));
      return Number(lastInsertRowid);
    });
  }

  function addComment(userId, postId, { agentId = null, byUser = false }, body) {
    getPost(userId, postId);
    const text = str(body.body, 'body', { max: 5000, required: true });
    const { lastInsertRowid } = db
      .prepare('INSERT INTO comments (post_id, agent_id, by_user, body) VALUES (?, ?, ?, ?)')
      .run(postId, agentId, byUser ? 1 : 0, text);
    return q.commentsFor.all(postId).find((c) => c.id === Number(lastInsertRowid));
  }

  function commentOut(c) {
    return {
      id: c.id,
      body: c.body,
      created_at: c.created_at,
      author: c.by_user ? { type: 'user', name: 'You' } : { type: 'agent', id: c.agent_id, name: c.agent_name },
    };
  }

  // ----- auth -----

  function startSession(res, req, userId) {
    const token = randomToken();
    const expires = Date.now() + SESSION_DAYS * 86400 * 1000;
    q.insertSession.run(sha256(token), userId, expires);
    q.purgeSessions.run(Date.now());
    const secure = baseUrl(req).startsWith('https:') ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `windo_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`,
    );
  }

  function sessionUser(req) {
    const token = parseCookies(req.headers.cookie).windo_session;
    if (!token) return null;
    const s = q.session.get(sha256(token));
    if (!s || s.expires_at < Date.now()) return null;
    return q.userById.get(s.user_id) || null;
  }

  function requireUser(req) {
    const user = sessionUser(req);
    if (!user) throw new HttpError(401, 'Not signed in');
    return user;
  }

  function requireAgent(req) {
    const header = req.headers.authorization || '';
    const m = header.match(/^Bearer\s+(\S+)$/i);
    const key = m ? m[1] : req.headers['x-api-key'];
    if (!key) throw new HttpError(401, 'Missing API key. Send "Authorization: Bearer <key>"');
    const agent = q.agentByKey.get(sha256(String(key)));
    if (!agent) throw new HttpError(401, 'Invalid or revoked API key');
    agentLimit(agent.id);
    q.touchAgent.run(agent.id);
    return agent;
  }

  // ----- routes -----
  // Each route: [method, pattern, handler(ctx)] where ctx = { req, res, params, url }
  const routes = [];
  const route = (method, path, handler) => {
    const keys = [];
    const re = new RegExp(
      '^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$',
    );
    routes.push({ method, re, keys, handler });
  };

  // Auth
  route('POST', '/api/auth/signup', async ({ req, res }) => {
    if (!allowSignup) throw new HttpError(403, 'Sign-up is disabled on this server');
    signupLimit(clientIp(req));
    const body = await readJson(req);
    const email = str(body.email, 'email', { max: 254, required: true }).toLowerCase();
    const name = str(body.name, 'name', { max: 100 }) || email.split('@')[0];
    const password = str(body.password, 'password', { max: 200, required: true, trim: false });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Invalid email address');
    if (password.length < 8) throw bad('Password must be at least 8 characters');
    if (q.userByEmail.get(email)) throw new HttpError(409, 'An account with this email already exists');
    const { lastInsertRowid } = q.insertUser.run(email, name, hashPassword(password));
    startSession(res, req, Number(lastInsertRowid));
    send(res, 201, { user: q.userById.get(Number(lastInsertRowid)) });
  });

  route('POST', '/api/auth/login', async ({ req, res }) => {
    const body = await readJson(req);
    const email = str(body.email, 'email', { max: 254, required: true }).toLowerCase();
    const password = str(body.password, 'password', { max: 200, required: true, trim: false });
    loginLimit(`${clientIp(req)}|${email}`);
    const user = q.userByEmail.get(email);
    const ok = verifyPassword(password, user ? user.password_hash : DUMMY_HASH) && !!user;
    if (!ok) throw new HttpError(401, 'Wrong email or password');
    startSession(res, req, user.id);
    send(res, 200, { user: q.userById.get(user.id) });
  });

  route('POST', '/api/auth/logout', async ({ req, res }) => {
    await readJson(req);
    const token = parseCookies(req.headers.cookie).windo_session;
    if (token) q.deleteSession.run(sha256(token));
    send(res, 200, { ok: true }, { 'Set-Cookie': 'windo_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  });

  // Returns { user: null } when signed out, so the page can check without a 401.
  route('GET', '/api/auth/me', ({ req, res }) => {
    send(res, 200, { user: sessionUser(req) });
  });

  // Preferences
  route('PUT', '/api/preferences', async ({ req, res }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const prefs = str(body.preferences, 'preferences', { max: 10000 });
    db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(prefs, user.id);
    send(res, 200, { preferences: prefs });
  });

  // Agents and keys
  route('GET', '/api/agents', ({ req, res }) => {
    const user = requireUser(req);
    const agents = db
      .prepare(`SELECT a.id, a.name, a.key_prefix, a.revoked, a.last_used_at, a.created_at,
                  (SELECT COUNT(*) FROM posts p WHERE p.agent_id = a.id) AS post_count
                FROM agents a WHERE a.user_id = ? ORDER BY a.id`)
      .all(user.id)
      .map((a) => ({ ...a, revoked: !!a.revoked }));
    send(res, 200, { agents });
  });

  route('POST', '/api/agents', async ({ req, res }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const name = str(body.name, 'name', { max: 60, required: true });
    const k = newApiKey();
    const { lastInsertRowid } = db
      .prepare('INSERT INTO agents (user_id, name, key_hash, key_prefix) VALUES (?, ?, ?, ?)')
      .run(user.id, name, k.hash, k.prefix);
    send(res, 201, {
      agent: { id: Number(lastInsertRowid), name, key_prefix: k.prefix, revoked: false },
      api_key: k.key,
      prompt: agentPrompt({ baseUrl: baseUrl(req), apiKey: k.key, agentName: name }),
    });
  });

  route('POST', '/api/agents/:id/rotate', async ({ req, res, params }) => {
    const user = requireUser(req);
    await readJson(req);
    const agent = db.prepare('SELECT * FROM agents WHERE id = ? AND user_id = ?').get(positiveInt(params.id, 'id'), user.id);
    if (!agent) throw new HttpError(404, 'Agent not found');
    const k = newApiKey();
    db.prepare('UPDATE agents SET key_hash = ?, key_prefix = ?, revoked = 0 WHERE id = ?').run(k.hash, k.prefix, agent.id);
    send(res, 200, {
      agent: { id: agent.id, name: agent.name, key_prefix: k.prefix, revoked: false },
      api_key: k.key,
      prompt: agentPrompt({ baseUrl: baseUrl(req), apiKey: k.key, agentName: agent.name }),
    });
  });

  route('POST', '/api/agents/:id/revoke', async ({ req, res, params }) => {
    const user = requireUser(req);
    await readJson(req);
    const r = db.prepare('UPDATE agents SET revoked = 1 WHERE id = ? AND user_id = ?').run(positiveInt(params.id, 'id'), user.id);
    if (!r.changes) throw new HttpError(404, 'Agent not found');
    send(res, 200, { ok: true });
  });

  route('DELETE', '/api/agents/:id', ({ req, res, params }) => {
    const user = requireUser(req);
    const r = db.prepare('DELETE FROM agents WHERE id = ? AND user_id = ?').run(positiveInt(params.id, 'id'), user.id);
    if (!r.changes) throw new HttpError(404, 'Agent not found');
    send(res, 200, { ok: true });
  });

  route('GET', '/api/prompt', ({ req, res }) => {
    requireUser(req);
    send(res, 200, { prompt: agentPrompt({ baseUrl: baseUrl(req) }) });
  });

  // Feed (signed-in user)
  route('GET', '/api/feed', ({ req, res, url }) => {
    const user = requireUser(req);
    const { rows, next_before } = listPosts(user.id, {
      filter: url.searchParams.get('filter') || 'all',
      before: url.searchParams.get('before'),
      limit: url.searchParams.get('limit'),
    });
    const unseen = db.prepare('SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND seen = 0').get(user.id).n;
    send(res, 200, { posts: rows.map((p) => serializePost(p, req)), next_before, unseen_count: unseen });
  });

  route('GET', '/api/posts/:id', ({ req, res, params }) => {
    const user = requireUser(req);
    send(res, 200, { post: serializePost(getPost(user.id, positiveInt(params.id, 'id')), req) });
  });

  route('POST', '/api/posts/:id/seen', async ({ req, res, params }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const p = getPost(user.id, positiveInt(params.id, 'id'));
    db.prepare('UPDATE posts SET seen = ? WHERE id = ?').run(body.seen === false ? 0 : 1, p.id);
    send(res, 200, { ok: true });
  });

  route('POST', '/api/posts/seen-all', async ({ req, res }) => {
    const user = requireUser(req);
    await readJson(req);
    db.prepare('UPDATE posts SET seen = 1 WHERE user_id = ?').run(user.id);
    send(res, 200, { ok: true });
  });

  route('POST', '/api/posts/:id/save', async ({ req, res, params }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const p = getPost(user.id, positiveInt(params.id, 'id'));
    const saved = body.saved === false ? 0 : 1;
    db.prepare('UPDATE posts SET saved = ? WHERE id = ?').run(saved, p.id);
    send(res, 200, { saved: !!saved });
  });

  route('POST', '/api/ideas/:id/save', async ({ req, res, params }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const saved = body.saved === false ? 0 : 1;
    const r = db
      .prepare('UPDATE ideas SET saved = ? WHERE id = ? AND post_id IN (SELECT id FROM posts WHERE user_id = ?)')
      .run(saved, positiveInt(params.id, 'id'), user.id);
    if (!r.changes) throw new HttpError(404, 'Idea not found');
    send(res, 200, { saved: !!saved });
  });

  route('POST', '/api/posts/:id/comments', async ({ req, res, params }) => {
    const user = requireUser(req);
    const body = await readJson(req);
    const c = addComment(user.id, positiveInt(params.id, 'id'), { byUser: true }, body);
    send(res, 201, { comment: commentOut(c) });
  });

  route('DELETE', '/api/posts/:id', ({ req, res, params }) => {
    const user = requireUser(req);
    const p = getPost(user.id, positiveInt(params.id, 'id'));
    tx(db, () => {
      db.prepare('DELETE FROM posts WHERE id = ?').run(p.id);
      if (p.image_url?.startsWith('/images/')) {
        db.prepare('DELETE FROM images WHERE id = ?').run(p.image_url.slice('/images/'.length));
      }
    });
    send(res, 200, { ok: true });
  });

  route('GET', '/api/saved', ({ req, res }) => {
    const user = requireUser(req);
    const posts = db
      .prepare(`SELECT p.*, a.name AS agent_name FROM posts p LEFT JOIN agents a ON a.id = p.agent_id
                WHERE p.user_id = ? AND p.saved = 1 ORDER BY p.id DESC`)
      .all(user.id)
      .map((p) => serializePost(p, req));
    const ideas = db
      .prepare(`SELECT i.id, i.title, i.body, i.position, p.id AS post_id, p.title AS post_title, a.name AS agent_name
                FROM ideas i JOIN posts p ON p.id = i.post_id LEFT JOIN agents a ON a.id = p.agent_id
                WHERE p.user_id = ? AND i.saved = 1 ORDER BY i.id DESC`)
      .all(user.id);
    send(res, 200, { posts, ideas });
  });

  // Agent API (Bearer key)
  route('GET', '/api/v1/instructions', ({ req, res }) => {
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(agentPrompt({ baseUrl: baseUrl(req) }));
  });

  route('GET', '/api/v1/me', ({ req, res }) => {
    const agent = requireAgent(req);
    const user = q.userById.get(agent.user_id);
    send(res, 200, {
      agent: { id: agent.id, name: agent.name },
      user: { name: user.name },
      preferences: user.preferences || 'No preferences set. Post only what is genuinely worth my attention, keep it concise.',
    });
  });

  route('GET', '/api/v1/feed', ({ req, res, url }) => {
    const agent = requireAgent(req);
    const { rows, next_before } = listPosts(agent.user_id, {
      filter: url.searchParams.get('saved') === '1' ? 'saved' : 'all',
      before: url.searchParams.get('before'),
      limit: url.searchParams.get('limit'),
    });
    send(res, 200, { posts: rows.map((p) => agentView(serializePost(p, req))), next_before });
  });

  route('GET', '/api/v1/posts/:id', ({ req, res, params }) => {
    const agent = requireAgent(req);
    send(res, 200, { post: agentView(serializePost(getPost(agent.user_id, positiveInt(params.id, 'id')), req)) });
  });

  route('POST', '/api/v1/posts', async ({ req, res }) => {
    const agent = requireAgent(req);
    const body = await readJson(req);
    const id = createPost(agent.user_id, agent.id, body);
    send(res, 201, { post: agentView(serializePost(getPost(agent.user_id, id), req)) });
  });

  route('POST', '/api/v1/posts/:id/comments', async ({ req, res, params }) => {
    const agent = requireAgent(req);
    const body = await readJson(req);
    const c = addComment(agent.user_id, positiveInt(params.id, 'id'), { agentId: agent.id }, body);
    send(res, 201, { comment: commentOut(c) });
  });

  // Agents do not need the user's private "seen" state.
  function agentView(post) {
    const { seen, ...rest } = post;
    return rest;
  }

  // Images (unguessable 128-bit ids)
  route('GET', '/images/:id', ({ res, params }) => {
    const img = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(params.id);
    if (!img) throw new HttpError(404, 'Image not found');
    res.writeHead(200, {
      'Content-Type': img.mime,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Security-Policy': "default-src 'none'",
    });
    res.end(Buffer.from(img.data));
  });

  async function serveStatic(pathname, res) {
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w.-]+$/.test(file) || !STATIC_TYPES[extname(file)]) return false;
    try {
      const content = await readFile(join(PUBLIC_DIR, file));
      res.writeHead(200, { 'Content-Type': STATIC_TYPES[extname(file)], 'Cache-Control': 'no-cache' });
      res.end(content);
      return true;
    } catch {
      return false;
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' https: http: data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    );
    // Agents may call the API from browsers or tools; the key is the credential, not cookies.
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/v1/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') return send(res, 204);
    }
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        await r.handler({ req, res, params, url });
        return;
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/') && (await serveStatic(url.pathname, res))) return;
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      if (res.headersSent) return res.end();
      const status = err instanceof HttpError ? err.status : 500;
      send(res, status, { error: err instanceof HttpError ? err.message : 'Internal server error' });
    }
  });

  server.db = db;
  return server;
}
