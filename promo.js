const { db } = require('./db');

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase();
}

function formatPromo(row) {
  if (!row) return null;
  const remainingUses =
    row.max_uses == null ? null : Math.max(0, row.max_uses - row.uses_count);
  return {
    id: row.id,
    code: row.code,
    creditAmount: row.credit_amount,
    maxUses: row.max_uses,
    usesCount: row.uses_count,
    status: row.status,
    createdAt: row.created_at,
    expiredAt: row.expired_at,
    remainingUses,
    isRedeemable:
      row.status === 'active' && (row.max_uses == null || row.uses_count < row.max_uses),
  };
}

function getPromoById(id) {
  return db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(id);
}

function createPromo({ code, creditAmount, maxUses, createdBy }) {
  const normalized = normalizeCode(code);
  if (!/^[A-Z0-9_-]{3,32}$/.test(normalized)) {
    const err = new Error('Code must be 3–32 characters: letters, numbers, underscores, hyphens.');
    err.status = 400;
    throw err;
  }
  if (typeof creditAmount !== 'number' || !Number.isFinite(creditAmount) || creditAmount <= 0) {
    const err = new Error('Credit amount must be a positive number.');
    err.status = 400;
    throw err;
  }
  if (creditAmount > 10000) {
    const err = new Error('Credit amount is too large.');
    err.status = 400;
    throw err;
  }

  let max = null;
  if (maxUses != null && maxUses !== '') {
    const parsed = Number(maxUses);
    if (!Number.isInteger(parsed) || parsed < 1) {
      const err = new Error('Max uses must be a positive whole number.');
      err.status = 400;
      throw err;
    }
    max = parsed;
  }

  try {
    const info = db
      .prepare(
        `INSERT INTO promo_codes (code, credit_amount, max_uses, created_by) VALUES (?, ?, ?, ?)`
      )
      .run(normalized, creditAmount, max, createdBy);
    return formatPromo(getPromoById(info.lastInsertRowid));
  } catch (e) {
    if (e && /UNIQUE/i.test(e.message)) {
      const err = new Error('That promo code already exists.');
      err.status = 409;
      throw err;
    }
    throw e;
  }
}

function listPromos() {
  return db
    .prepare('SELECT * FROM promo_codes ORDER BY id DESC')
    .all()
    .map(formatPromo);
}

function expirePromo(id) {
  const row = getPromoById(id);
  if (!row) {
    const err = new Error('Promo code not found.');
    err.status = 404;
    throw err;
  }
  db.prepare(`UPDATE promo_codes SET status = 'expired', expired_at = datetime('now') WHERE id = ?`).run(
    id
  );
  return formatPromo(getPromoById(id));
}

const redeemPromo = db.transaction((userId, codeInput) => {
  const code = normalizeCode(codeInput);
  if (!code) {
    const err = new Error('Enter a promo code.');
    err.status = 400;
    throw err;
  }

  const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
  if (!promo) {
    const err = new Error('Invalid promo code.');
    err.status = 400;
    throw err;
  }
  if (promo.status !== 'active') {
    const err = new Error('This promo code has expired.');
    err.status = 400;
    throw err;
  }
  if (promo.max_uses != null && promo.uses_count >= promo.max_uses) {
    const err = new Error('This promo code has reached its redemption limit.');
    err.status = 400;
    throw err;
  }

  const existing = db
    .prepare('SELECT id FROM promo_redemptions WHERE promo_id = ? AND user_id = ?')
    .get(promo.id, userId);
  if (existing) {
    const err = new Error('You have already redeemed this code.');
    err.status = 400;
    throw err;
  }

  db.prepare('INSERT INTO promo_redemptions (promo_id, user_id) VALUES (?, ?)').run(promo.id, userId);
  db.prepare('UPDATE promo_codes SET uses_count = uses_count + 1 WHERE id = ?').run(promo.id);
  db.prepare('UPDATE users SET demo_balance = demo_balance + ? WHERE id = ?').run(
    promo.credit_amount,
    userId
  );

  const updated = getPromoById(promo.id);
  if (updated.max_uses != null && updated.uses_count >= updated.max_uses) {
    db.prepare(`UPDATE promo_codes SET status = 'expired', expired_at = datetime('now') WHERE id = ?`).run(
      promo.id
    );
  }

  const balance = db.prepare('SELECT demo_balance FROM users WHERE id = ?').get(userId).demo_balance;
  return {
    credit: promo.credit_amount,
    balance,
    promo: formatPromo(getPromoById(promo.id)),
  };
});

module.exports = { createPromo, listPromos, expirePromo, redeemPromo, formatPromo };
