const { db } = require('./db');
const roblox = require('./roblox');
const { sanitizeText } = require('./security');

function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch (_) {
    return row.value;
  }
}

function setSetting(key, value) {
  db.prepare(
    `INSERT INTO site_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, JSON.stringify(value));
}

function getMaintenance() {
  const enabled = !!getSetting('maintenance_enabled', false);
  const endsAt = getSetting('maintenance_ends_at', null);
  const message = getSetting('maintenance_message', '') || '';
  return {
    enabled,
    endsAt: endsAt || null,
    message: message || 'Flashino is under maintenance. Please check back soon.',
  };
}

function setMaintenance({ enabled, endsAt, message }) {
  setSetting('maintenance_enabled', !!enabled);
  if (endsAt === null || endsAt === undefined || endsAt === '') {
    setSetting('maintenance_ends_at', null);
  } else {
    const ts = new Date(endsAt).getTime();
    if (!Number.isFinite(ts)) {
      const err = new Error('Invalid countdown time.');
      err.status = 400;
      throw err;
    }
    setSetting('maintenance_ends_at', new Date(ts).toISOString());
  }
  if (typeof message === 'string') {
    setSetting('maintenance_message', sanitizeText(message, 200) || '');
  }
  return getMaintenance();
}

function formatPlayer(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    robloxUsername: row.roblox_username || null,
    robloxLinked: !!row.roblox_user_id,
    balance: row.demo_balance,
    level: row.level,
    banned: !!row.banned,
    banReason: row.ban_reason || null,
    createdAt: row.created_at,
  };
}

function searchPlayers(query) {
  const q = String(query || '').trim();
  if (!q) {
    return db
      .prepare(
        `SELECT id, username, roblox_username, roblox_user_id, demo_balance, level, banned, ban_reason, created_at
         FROM users ORDER BY id DESC LIMIT 50`
      )
      .all()
      .map(formatPlayer);
  }

  const asId = Number(q);
  if (Number.isInteger(asId) && asId > 0 && String(asId) === q) {
    const byId = db
      .prepare(
        `SELECT id, username, roblox_username, roblox_user_id, demo_balance, level, banned, ban_reason, created_at
         FROM users WHERE id = ?`
      )
      .get(asId);
    return byId ? [formatPlayer(byId)] : [];
  }

  const like = '%' + q.replace(/[%_]/g, '') + '%';
  return db
    .prepare(
      `SELECT id, username, roblox_username, roblox_user_id, demo_balance, level, banned, ban_reason, created_at
       FROM users
       WHERE username LIKE ? COLLATE NOCASE
          OR roblox_username LIKE ? COLLATE NOCASE
       ORDER BY id DESC
       LIMIT 50`
    )
    .all(like, like)
    .map(formatPlayer);
}

function banPlayer(userId, reason, adminUsername) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) {
    const err = new Error('Player not found.');
    err.status = 404;
    throw err;
  }
  if (String(user.username).toLowerCase() === 'zephyr') {
    const err = new Error('Cannot ban the admin account.');
    err.status = 400;
    throw err;
  }
  const cleaned = sanitizeText(reason || '', 200) || 'Banned by admin';
  db.prepare('UPDATE users SET banned = 1, ban_reason = ? WHERE id = ?').run(cleaned, userId);
  return formatPlayer(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
}

function unbanPlayer(userId) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) {
    const err = new Error('Player not found.');
    err.status = 404;
    throw err;
  }
  db.prepare('UPDATE users SET banned = 0, ban_reason = NULL WHERE id = ?').run(userId);
  return formatPlayer(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
}

async function adminLinkRoblox({ userId, username, robloxUsername }) {
  let user = null;
  if (userId != null && userId !== '') {
    const id = Number(userId);
    if (!Number.isInteger(id) || id < 1) {
      const err = new Error('Invalid user id.');
      err.status = 400;
      throw err;
    }
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  } else if (username) {
    user = db
      .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
      .get(String(username).trim());
  }
  if (!user) {
    const err = new Error('Account not found.');
    err.status = 404;
    throw err;
  }

  const cleaned = sanitizeText(robloxUsername, 20);
  if (!cleaned || !/^[A-Za-z0-9_]{3,20}$/.test(cleaned)) {
    const err = new Error('Invalid Roblox username.');
    err.status = 400;
    throw err;
  }

  const resolved = await roblox.lookupRobloxUserId(cleaned);
  const taken = db
    .prepare('SELECT id, username FROM users WHERE roblox_user_id = ? AND id != ?')
    .get(resolved.userId, user.id);
  if (taken) {
    const err = new Error('That Roblox account is already linked to @' + taken.username + '.');
    err.status = 409;
    throw err;
  }

  db.prepare(`DELETE FROM roblox_links WHERE user_id = ? AND status = 'pending'`).run(user.id);
  db.prepare(
    `INSERT INTO roblox_links (user_id, code, roblox_username, roblox_user_id, status, expires_at, verified_at)
     VALUES (?, ?, ?, ?, 'verified', ?, datetime('now'))`
  ).run(user.id, 'ADMIN-LINK-' + user.id + '-' + Date.now(), resolved.username, resolved.userId, Date.now());

  db.prepare('UPDATE users SET roblox_user_id = ?, roblox_username = ? WHERE id = ?').run(
    resolved.userId,
    resolved.username,
    user.id
  );

  return formatPlayer(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id));
}

module.exports = {
  getMaintenance,
  setMaintenance,
  searchPlayers,
  banPlayer,
  unbanPlayer,
  adminLinkRoblox,
  formatPlayer,
};
