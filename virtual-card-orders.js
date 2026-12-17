'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { usdToCents, providerFeeCents } = require('./virtual-card-setup');
const { validId } = require('./ziiropay-cards');
const { sameName } = require('./name-match');
const uuid = (s) => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(s);
const norm = (s) => String(s || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const error = (code, status = 409) => Object.assign(new Error(code), { code, status });
const digest = (u, b) => crypto.createHash('sha256').update(JSON.stringify([
  u.id, norm(u.email), norm(u.profile?.firstName), norm(u.profile?.lastName), b.customerId
])).digest('hex');
const messages = {
  CARD_DISABLED: 'Kreasyon kat la poko aktive pou kliyan yo.',
  CARD_SETTINGS_UNAVAILABLE: 'Admin dwe fikse pri kreasyon kat la anvan.',
  CARD_NOT_ELIGIBLE: 'Cardholder ou dwe apwouve epi asosye ak kont ou anvan.',
  CARD_INSUFFICIENT: 'Balans USD disponib ou pa ase pou pri total la.',
  CARD_STALE_QUOTE: 'Pri oswa dosye a chanje, oswa estimasyon an ekspire. Rekalkile pri a.',
  CARD_INVALID_REQUEST: 'Demann kat la pa valid.',
  CARD_WALLET_UNCERTAIN: 'Verifikasyon balans lan poko fini. Pa fè yon lòt demann; kontakte admin.',
  CARD_PROVIDER_REJECTED: 'Founisè kat la rejte demann lan. Rezèv la anile; pa gen debi final.',
  CARD_REVIEW_REQUIRED: 'Rezilta demann lan mande verifikasyon admin. Rezèv oswa peman an poko finalize; pa repete acha a.',
  CARD_AWAITING_PROVIDER: 'Peman ou an sekirize. Kat la ap kreye otomatikman le sèvis la pare; pa gen okenn lòt acha pou fè.',
  CARD_BUSY: 'Gen yon operasyon sou demann sa a deja an kou.',
  CARD_NOT_FOUND: 'Demann kat sa a pa disponib.',
  CARD_REVEAL_UNAVAILABLE: 'Detay sekirize kat la pa disponib kounye a.',
  TOPUP_INVALID_AMOUNT: 'Montan an dwe ant $5.00 ak $500.00.',
  TOPUP_NO_CARD: 'Ou pa gen yon kat aktif pou rechaje.',
  TOPUP_CARD_NOT_ACTIVE: 'Kat la pa aktif. Rechaj la pa posib kounye a.',
  TOPUP_PENDING: 'Gen yon rechaj ki deja an kou. Tann li fini.',
  TOPUP_PROVIDER_REFUSED: 'Founisè a pa t aksepte rechaj la. Lajan an tounen nan balans USD ou.',
  CARD_INTERNAL_ERROR: 'Nou pa ka fini verifikasyon an kounye a. Rechaje estati a anvan nenpòt lòt aksyon.'
};

// Same billing address for every cardholder.
const BILLING_ADDRESS = { address: '3401 N. Miami, Ave. Ste 230', city: 'Miami', state: 'Florida', country: 'United States', postalCode: '33127' };
const MIN_TOPUP_CENTS = 500;
const fundingUSD = (settings) => (settings.read().initialFundingCents / 100).toFixed(2);

function createCardOrders(options) {
  const { dataDir, wallet, provider, kycProvider, settings, getUser, getBinding } = options;
  const now = options.now || Date.now;
  const enabled = options.enabled ?? (process.env.ZIIROPAY_CARD_ISSUING_ENABLED === 'true' && provider.mode === 'live');
  const activeJobs = new Map();
  let db, recovering = false;
  function storage() {
    if (db) return db;
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'virtual-card-orders.sqlite');
    db = new DatabaseSync(file); fs.chmodSync(file, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS card_quotes(
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL,customer_id TEXT NOT NULL,binding_revision TEXT NOT NULL,
        identity_hash TEXT NOT NULL,price_revision TEXT NOT NULL,fee_cents INTEGER NOT NULL,
        funding_cents INTEGER NOT NULL,total_cents INTEGER NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS card_orders(
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL,request_key TEXT NOT NULL,quote_id TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL,binding_revision TEXT NOT NULL,identity_hash TEXT NOT NULL,
        fee_cents INTEGER NOT NULL,funding_cents INTEGER NOT NULL,total_cents INTEGER NOT NULL,
        state TEXT NOT NULL,created_at INTEGER NOT NULL,attempt_started_at INTEGER,
        candidate_id TEXT,card_id TEXT UNIQUE,provider_reference TEXT UNIQUE,public_card TEXT,code TEXT,notice_done INTEGER NOT NULL DEFAULT 0,
        UNIQUE(user_id,request_key));
      DROP INDEX IF EXISTS one_open_card_per_user; DROP INDEX IF EXISTS one_open_card_per_cardholder;
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_card_per_user_v2 ON card_orders(user_id) WHERE state NOT IN ('FAILED','CLOSED');
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_card_per_cardholder_v2 ON card_orders(customer_id) WHERE state NOT IN ('FAILED','CLOSED');
      CREATE TABLE IF NOT EXISTS card_topups(
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL,request_key TEXT NOT NULL,card_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,balance_before_cents INTEGER NOT NULL,state TEXT NOT NULL,
        created_at INTEGER NOT NULL,code TEXT,UNIQUE(user_id,request_key));
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_topup_per_user ON card_topups(user_id) WHERE state IN ('HELD','REVIEW');
      CREATE TABLE IF NOT EXISTS card_order_audit(
        id INTEGER PRIMARY KEY,order_id TEXT NOT NULL,actor_id TEXT NOT NULL,action TEXT NOT NULL,at INTEGER NOT NULL);`);
    // Cards already hidden as terminated no longer count as the customer's open card, so a new one can be ordered.
    db.exec(`UPDATE card_orders SET state='CLOSED' WHERE state='READY' AND public_card LIKE '%"status":"terminated"%'`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('card_topups') WHERE name='fee_cents'").get()) {
      db.exec('ALTER TABLE card_topups ADD COLUMN fee_cents INTEGER NOT NULL DEFAULT 0');
    }
    return db;
  }
  const row = (id) => storage().prepare('SELECT * FROM card_orders WHERE id=?').get(id);
  // Tell the admin (email) when a customer's card order did not complete. Never affects the order itself.
  function adminAlert(id, state, code) {
    try {
      const o = row(id), u = o && getUser(o.user_id);
      if (!o || !options.notifyAdminIssue) return;
      options.notifyAdminIssue({ id: o.id, state, code: code || null, reason: messages[code] || code || '', totalUSD: (o.total_cents / 100).toFixed(2),
        attempted: o.attempt_started_at !== null, customerName: u ? [u.profile?.firstName, u.profile?.lastName].filter(Boolean).join(' ') || u.name || '' : '',
        customerEmail: u?.email || '', occurredAt: new Date(now()).toISOString() });
    } catch { /* alert is best effort */ }
  }
  const update = (id, state, code = null) => {
    const before = state === 'REVIEW' ? row(id)?.state : null;
    const result = storage().prepare('UPDATE card_orders SET state=?,code=? WHERE id=?').run(state, code, id);
    if (state === 'REVIEW' && before !== 'REVIEW') adminAlert(id, 'REVIEW', code);
    return result;
  };
  const audit = (op, actor, action) => storage().prepare(
    'INSERT INTO card_order_audit(order_id,actor_id,action,at) VALUES(?,?,?,?)').run(op.id, actor, action, now());
  function eligible(user) {
    const b = user && getBinding(user);
    if (!user || user.banned || (user.role && user.role !== 'user') ||
        user.kyc?.status !== 'approved' || !b?.cardholderApproved || !validId(b.customerId)) {
      throw error('CARD_NOT_ELIGIBLE', 403);
    }
    return b;
  }
  function sameAccount(op, user, allowFreshRebinding = false) {
    const b = eligible(user);
    if (b.customerId !== op.customer_id || (!allowFreshRebinding && b.revision !== op.binding_revision) ||
        digest(user, b) !== op.identity_hash) {
      throw error('CARD_STALE_QUOTE');
    }
    return b;
  }
  function on() {
    if (!enabled || !provider.configured || !kycProvider.configured) throw error('CARD_DISABLED', 503);
  }
  function view(op) {
    if (!op) return null;
    const awaiting = op.state === 'AWAITING_FUNDS';
    const state = op.state === 'READY' || op.state === 'FAILED' || op.state === 'REVIEW' ? op.state : 'PENDING';
    return { id: op.id, state, code: awaiting ? 'PROVIDER_FUNDS' : op.code || null, createdAt: new Date(op.created_at).toISOString(),
      creationFeeUSD: (op.fee_cents / 100).toFixed(2), initialFundingUSD: (op.funding_cents / 100).toFixed(2),
      totalUSD: (op.total_cents / 100).toFixed(2), reservationStatus: state === 'READY' ? 'SETTLED' :
        state === 'FAILED' ? 'RELEASED' : 'VERIFYING',
      card: op.state === 'READY' && op.public_card ? JSON.parse(op.public_card) : null,
      message: state === 'READY' ? 'Kat ou kreye epi verifye. Rezèv la tounen yon sèl peman final.' :
        state === 'FAILED' ? 'Demann lan echwe; pa gen debi final, epi nenpòt rezèv ki te fèt anile.' :
          state === 'REVIEW' ? messages.CARD_REVIEW_REQUIRED : awaiting ? messages.CARD_AWAITING_PROVIDER : 'Demann ou an kou. Pa fè yon lòt acha.' };
  }
  function owned(userId, id) {
    if (!uuid(id)) throw error('CARD_NOT_FOUND', 404);
    const op = row(id);
    if (!op || op.user_id !== userId) throw error('CARD_NOT_FOUND', 404);
    return op;
  }
  function admin(actor) {
    const fresh = actor && getUser(actor.id);
    if (actor?.role !== 'admin' || fresh?.role !== 'admin' || fresh.banned) throw error('CARD_NOT_ELIGIBLE', 403);
  }
  // Cards the provider has terminated are hidden from customers and admins. The status is remembered in the
  // saved snapshot the first time the live provider answer shows it, so list views can filter without a provider call.
  function isTerminated(op) {
    try { return String(JSON.parse(op.public_card || 'null')?.status || '').toLowerCase() === 'terminated'; } catch { return false; }
  }
  // Leftover card balance goes back to the customer's USD balance exactly once (ledger key 'term:<order id>').
  // The card is hidden only after the credit is saved; if it fails, nothing is hidden and the next load retries.
  async function settleTerminated(op, live) {
    try {
      const cents = Number(live?.balanceCents);
      if (Number.isSafeInteger(cents) && cents > 0)
        await wallet.credit({ id: 'term:' + op.id, user_id: op.user_id, total_cents: cents });
      const snap = op.public_card ? JSON.parse(op.public_card) : {};
      storage().prepare("UPDATE card_orders SET state='CLOSED',public_card=? WHERE id=?").run(JSON.stringify({ ...snap, status: 'terminated',
        balanceUSD: '0.00', returnedUSD: Number.isSafeInteger(cents) && cents > 0 ? (cents / 100).toFixed(2) : '0.00' }), op.id);
      return true;
    } catch { return false; }
  }
  // Ask the provider about READY cards not yet known to be terminated and hide any that are. Batches of 8.
  async function sweepTerminated(userId) {
    if (!provider.configured) return;
    const ops = (userId
      ? storage().prepare("SELECT * FROM card_orders WHERE user_id=? AND state='READY' AND card_id IS NOT NULL").all(userId)
      : storage().prepare("SELECT * FROM card_orders WHERE state='READY' AND card_id IS NOT NULL").all()).filter((o) => !isTerminated(o));
    for (let i = 0; i < ops.length; i += 8) {
      await Promise.all(ops.slice(i, i + 8).map(async (op) => {
        try {
          const d = await provider.details(op.card_id);
          if (d?.ok && String(d.card.status || '').toLowerCase() === 'terminated') await settleTerminated(op, d.card);
        } catch { /* unreachable provider: keep snapshot */ }
      }));
    }
  }
  function current(userId) {
    const user = getUser(userId);
    let approved = false, priceConfigured = false, feeUSD = null;
    try { eligible(user); approved = true; } catch {}
    try {
      const c = settings.read().creationPriceCents;
      priceConfigured = Number.isSafeInteger(c); if (priceConfigured) feeUSD = (c / 100).toFixed(2);
    } catch {}
    const ops = storage().prepare('SELECT * FROM card_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 10').all(userId)
      .filter((o) => o.state !== 'CLOSED' && !isTerminated(o));
    return { enabled: Boolean(enabled && provider.configured && kycProvider.configured),
      creationPriceConfigured: priceConfigured, creationFeeUSD: feeUSD, initialFundingUSD: priceConfigured ? fundingUSD(settings) : '0.00', cardholderApproved: approved,
      availableUSD: (Number(user?.usd || 0)).toFixed(2), orders: ops.map(view) };
  }
  function quote(userId, fundingUSD) {
    on();
    const user = getUser(userId), b = eligible(user), funding = usdToCents(fundingUSD);
    if (funding === null) throw error('CARD_INVALID_REQUEST', 400);
    const price = settings.read();
    if (!Number.isSafeInteger(price.creationPriceCents) || !price.revision) throw error('CARD_SETTINGS_UNAVAILABLE', 503);
    const fee = price.creationPriceCents, total = fee + funding;
    // Never sell a card below what the provider charges for it.
    if (fee < providerFeeCents(funding)) throw error('CARD_SETTINGS_UNAVAILABLE', 503);
    if (Math.round(Number(user.usd || 0) * 100) < total) throw error('CARD_INSUFFICIENT');
    const id = crypto.randomUUID(), expires = now() + 3 * 60 * 1000;
    storage().prepare('DELETE FROM card_quotes WHERE expires_at<? AND id NOT IN (SELECT quote_id FROM card_orders)').run(now());
    storage().prepare('INSERT INTO card_quotes VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, userId, b.customerId, b.revision, digest(user, b), price.revision, fee, funding, total, expires);
    return { id, creationFeeUSD: (fee / 100).toFixed(2), initialFundingUSD: (funding / 100).toFixed(2),
      totalUSD: (total / 100).toFixed(2), expiresAt: new Date(expires).toISOString() };
  }
  async function notice(op) {
    if (op.notice_done || !['READY', 'FAILED'].includes(op.state)) return;
    try {
      if (await options.notifyOutcome?.(getUser(op.user_id), {
        id: op.id, state: op.state, totalUSD: (op.total_cents / 100).toFixed(2),
        occurredAt: new Date(now()).toISOString(), providerAttempted: op.attempt_started_at !== null
      })) storage().prepare('UPDATE card_orders SET notice_done=1 WHERE id=?').run(op.id);
    } catch { /* durable pending notice; never affects financial result */ }
  }
  async function refund(op, code, actorId, guard) {
    await wallet.refund(op, guard);
    update(op.id, 'FAILED', code);
    if (actorId === op.user_id || actorId === 'system') adminAlert(op.id, 'FAILED', code);   // not for admin-initiated refunds
    audit(op, actorId, 'RESERVATION_RELEASED');
    await notice(row(op.id));
    return view(row(op.id));
  }
  function verifyCard(op, result, user, allowFreshRebinding = false) {
    sameAccount(op, user, allowFreshRebinding);
    const c = result?.card;
    const expiry = typeof c?.expiry === 'string' && /^(0[1-9]|1[0-2])\/(20\d{2})$/.exec(c.expiry);
    const checks = {
      provider_details: Boolean(result?.ok && c), customer_id: c?.customerId === op.customer_id, status_active: c?.status === 'active',
      balance_number: Number.isSafeInteger(c?.balanceCents), expiry: Boolean(expiry) && Date.UTC(Number(expiry[2]), Number(expiry[1]), 1) > now(),
      email: norm(c?.email) === norm(user.email), holder: sameName(c?.holder, '', user.profile.firstName, user.profile.lastName),
      balance_enough: c?.balanceCents >= op.funding_cents, created_after_order: Date.parse(c?.createdAt) >= op.created_at - 300000,
      created_not_future: Date.parse(c?.createdAt) <= now() + 300000 };
    const bad = Object.keys(checks).filter((k) => !checks[k]);
    if (bad.length) throw Object.assign(error('CARD_REVIEW_REQUIRED'), { detail: 'verify_failed:' + bad.join(',') });
    return c;
  }
  async function finish(op, cardId, actorId, actor) {
    if (op.card_id && op.card_id !== cardId) throw error('CARD_REVIEW_REQUIRED');
    const result = await provider.details(cardId);
    if (actor) admin(actor);
    const c = verifyCard(op, result, getUser(op.user_id), Boolean(actor));
    if (c.cardId !== cardId) throw error('CARD_REVIEW_REQUIRED');
    const existing = storage().prepare('SELECT id FROM card_orders WHERE card_id=? AND id!=?').get(cardId, op.id);
    if (existing) throw error('CARD_REVIEW_REQUIRED');
    // Save independently verified identity before settlement; no PAN/CVV/URLs.
    const publicCard = { last4: c.last4, expiry: c.expiry, brand: c.brand, status: c.status,
      balanceUSD: (c.balanceCents / 100).toFixed(2), checkedAt: new Date(now()).toISOString() };
    storage().prepare('UPDATE card_orders SET card_id=?,provider_reference=?,public_card=? WHERE id=?')
      .run(cardId, c.reference, JSON.stringify(publicCard), op.id);
    await wallet.settle(op, (u) => { if (actor) admin(actor); sameAccount(op, u, Boolean(actor)); });
    update(op.id, 'READY');
    audit(op, actorId, 'VERIFIED_CARD_SETTLED');
    await notice(row(op.id));
    return view(row(op.id));
  }
  // Sole provider POST for an order whose reservation is held. Uncertain outcomes stay REVIEW.
  async function submit(op, userId, actorId, allowFreshRebinding = false) {
    const fresh = getUser(userId);
    sameAccount(op, fresh, allowFreshRebinding);
    // A FULL synchronous commit records intent BEFORE the provider POST.
    storage().prepare("UPDATE card_orders SET state='SUBMITTING',attempt_started_at=? WHERE id=?").run(now(), op.id);
    const result = await provider.create({ customerId: op.customer_id,
      name: fresh.profile.firstName + ' ' + fresh.profile.lastName, fundingCents: op.funding_cents });
    if (result.awaitingFunds) { update(op.id, 'AWAITING_FUNDS', 'PROVIDER_FUNDS'); audit(op, actorId, 'PROVIDER_AWAITING_FUNDS'); return view(row(op.id)); }
    if (result.rejected) return await refund(op, 'CARD_PROVIDER_REJECTED', actorId);
    if (!result.ok || !validId(result.candidateId)) throw Object.assign(error('CARD_REVIEW_REQUIRED'), { detail: 'provider_create:' + (result.code || 'no_card_id') });
    storage().prepare('UPDATE card_orders SET candidate_id=? WHERE id=?').run(result.candidateId, op.id);
    return await finish(op, result.candidateId, actorId);
  }
  async function create(userId, input) {
    on();
    if (!uuid(input?.quoteId) || !uuid(input?.requestKey) || input.consent !== true ||
        usdToCents(input.acceptedTotalUSD) === null) throw error('CARD_INVALID_REQUEST', 400);
    const prior = storage().prepare('SELECT * FROM card_orders WHERE user_id=? AND request_key=?').get(userId, input.requestKey);
    if (prior) return view(prior);
    const active = storage().prepare("SELECT * FROM card_orders WHERE user_id=? AND state NOT IN ('FAILED','CLOSED')").get(userId);
    if (active) return view(active);
    const q = storage().prepare('SELECT * FROM card_quotes WHERE id=? AND user_id=?').get(input.quoteId, userId);
    const price = settings.read();
    if (!q || q.expires_at <= now() || q.price_revision !== price.revision ||
        usdToCents(input.acceptedTotalUSD) !== q.total_cents) throw error('CARD_STALE_QUOTE');
    const op = { ...q, id: crypto.randomUUID(), quote_id: q.id, user_id: userId,
      request_key: input.requestKey, state: 'PREPARING', created_at: now() };
    sameAccount(op, getUser(userId));
    storage().prepare(`INSERT INTO card_orders(
      id,user_id,request_key,quote_id,customer_id,binding_revision,identity_hash,fee_cents,funding_cents,total_cents,state,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(op.id, userId, input.requestKey, q.id, q.customer_id,
      q.binding_revision, q.identity_hash, q.fee_cents, q.funding_cents, q.total_cents, 'PREPARING', op.created_at);
    audit(op, userId, 'CUSTOMER_ACCEPTED_QUOTE');
    activeJobs.set(op.id, true);
    try {
      const user = getUser(userId), kyc = await kycProvider.lookup(user.email);
      const identity = kyc.identity;
      if (!kyc.ok || !kyc.approved || identity?.customer_id !== op.customer_id ||
          norm(identity.email) !== norm(user.email) ||
          !sameName(identity.first_name, identity.last_name, user.profile.firstName, user.profile.lastName)) {
        console.error('[card-create] identity mismatch user=' + userId + ' fields=' + [norm(identity?.email) !== norm(user.email) && 'email',
          !sameName(identity?.first_name, identity?.last_name, user.profile.firstName, user.profile.lastName) && 'name'].filter(Boolean).join(','));
        throw error('CARD_NOT_ELIGIBLE', 403);
      }
      sameAccount(op, getUser(userId));
      if (settings.read().revision !== q.price_revision || q.expires_at <= now()) throw error('CARD_STALE_QUOTE');
      update(op.id, 'RESERVING');
      await wallet.reserve(op, (u) => sameAccount(op, u));
      return await submit(op, userId, userId);
    } catch (e) {
      const saved = row(op.id);
      if (saved.attempt_started_at === null && e.code !== 'CARD_WALLET_UNCERTAIN') {
        try { return await refund(op, Object.hasOwn(messages, e.code) ? e.code : 'CARD_INTERNAL_ERROR', userId); }
        catch { /* leave durable unresolved reservation for recovery */ }
      }
      update(op.id, 'REVIEW', e.code === 'CARD_WALLET_UNCERTAIN' ? e.code : 'CARD_REVIEW_REQUIRED');
      return view(row(op.id));
    } finally { activeJobs.delete(op.id); }
  }
  async function reconcile(actor, id, cardId) {
    admin(actor);
    if (!uuid(id) || !validId(cardId)) throw error('CARD_INVALID_REQUEST', 400);
    const op = row(id);
    if (!op || op.state === 'FAILED') throw error('CARD_NOT_FOUND', 404);
    if (activeJobs.has(id)) throw error('CARD_BUSY');
    if (op.state === 'READY') return view(op);
    if (op.attempt_started_at === null) throw error('CARD_REVIEW_REQUIRED');
    activeJobs.set(id, true);
    try {
      audit(op, actor.id, 'ADMIN_READ_ONLY_RECONCILIATION');
      return await finish(op, cardId, actor.id, actor);
    } finally { activeJobs.delete(id); }
  }
  // Admin re-sends the provider POST for a REVIEW order (e.g. provider account had no funds).
  // The existing reservation is reused, so the customer is never charged twice.
  async function retry(actor, id) {
    admin(actor);
    if (!uuid(id)) throw error('CARD_INVALID_REQUEST', 400);
    on();
    const op = row(id);
    if (!op || op.state === 'READY' || op.state === 'FAILED') throw error('CARD_NOT_FOUND', 404);
    if (!['REVIEW', 'AWAITING_FUNDS'].includes(op.state) || op.card_id || op.candidate_id || op.attempt_started_at === null) throw error('CARD_REVIEW_REQUIRED');
    if (activeJobs.has(id)) throw error('CARD_BUSY');
    activeJobs.set(id, true);
    try {
      audit(op, actor.id, 'ADMIN_RETRY_PROVIDER_CREATE');
      try { return await submit(op, op.user_id, actor.id, true); }
      catch (e) {
        console.error('[card-retry] order=' + op.id + ' code=' + e.code + ' detail=' + (e.detail || e.message));
        update(op.id, 'REVIEW', e.code === 'CARD_WALLET_UNCERTAIN' ? e.code : 'CARD_REVIEW_REQUIRED'); return view(row(op.id));
      }
    } finally { activeJobs.delete(id); }
  }
  async function release(actor, id) {
    admin(actor);
    if (!uuid(id)) throw error('CARD_INVALID_REQUEST', 400);
    const op = row(id);
    if (!op || op.state === 'READY') throw error('CARD_NOT_FOUND', 404);
    if (op.card_id) throw error('CARD_REVIEW_REQUIRED');
    if (op.state === 'FAILED') return view(op);
    if (activeJobs.has(id)) throw error('CARD_BUSY');
    activeJobs.set(id, true);
    try {
      audit(op, actor.id, 'ADMIN_ATTESTED_NO_PROVIDER_CARD');
      return await refund(op, 'ADMIN_CONFIRMED_NO_CARD', actor.id, () => admin(actor));
    } finally { activeJobs.delete(id); }
  }
  // Bulk cancel + refund of every order the provider left in AWAITING_FUNDS.
  // Every unfinished order (AWAITING_FUNDS, REVIEW, SUBMITTING...) with no provider card/candidate id is cancelled and
  // refunded by an admin; orders with a verified provider card id are skipped (same rule as release()).
  async function releaseAwaiting(actor) {
    admin(actor);
    const ops = storage().prepare("SELECT * FROM card_orders WHERE state NOT IN ('READY','FAILED','CLOSED')").all();
    const out = { refunded: 0, skipped: 0, failed: 0 };
    for (const op of ops) {
      // Same rule as the single refund: an order with a verified provider card id is never refunded.
      if (op.card_id || activeJobs.has(op.id)) { out.skipped++; continue; }
      activeJobs.set(op.id, true);
      try {
        audit(op, actor.id, 'ADMIN_BULK_CANCEL_AWAITING_FUNDS');
        await refund(op, 'ADMIN_CANCELLED_AWAITING_FUNDS', actor.id, () => admin(actor));
        out.refunded++;
      } catch (e) { out.failed++; console.error('[card-bulk-refund] order=' + op.id + ' code=' + e.code); }
      finally { activeJobs.delete(op.id); }
    }
    return out;
  }
  // Automatic completion, no admin step. Waiting is only for provider funds:
  //  - AWAITING_FUNDS orders re-send the (never-created) provider POST at most once a minute; the existing
  //    reservation is reused, so the customer is never charged twice.
  //  - REVIEW orders that already have a provider candidate id re-check the card read-only and settle once it verifies.
  let completing = false;
  async function autoComplete() {
    if (completing || (!db && !fs.existsSync(path.join(dataDir, 'virtual-card-orders.sqlite')))) return;
    if (!enabled || !provider.configured) return;
    completing = true;
    try {
      const waiting = storage().prepare(`SELECT * FROM card_orders WHERE state='AWAITING_FUNDS' AND card_id IS NULL AND candidate_id IS NULL
        AND attempt_started_at IS NOT NULL AND attempt_started_at<? LIMIT 10`).all(now() - 60000);
      for (const op of waiting) {
        if (activeJobs.has(op.id)) continue;
        activeJobs.set(op.id, true);
        try { await submit(op, op.user_id, 'system', true); }
        catch (e) {
          console.error('[card-auto] order=' + op.id + ' code=' + e.code + ' detail=' + (e.detail || e.message));
          update(op.id, 'REVIEW', e.code === 'CARD_WALLET_UNCERTAIN' ? e.code : 'CARD_REVIEW_REQUIRED');
        } finally { activeJobs.delete(op.id); }
      }
      const review = storage().prepare("SELECT * FROM card_orders WHERE state='REVIEW' AND card_id IS NULL AND candidate_id IS NOT NULL LIMIT 10").all();
      for (const op of review) {
        if (activeJobs.has(op.id)) continue;
        activeJobs.set(op.id, true);
        try { await finish(op, op.candidate_id, 'system'); }
        catch (e) { console.error('[card-auto] order=' + op.id + ' still REVIEW code=' + e.code + ' detail=' + (e.detail || e.message)); }
        finally { activeJobs.delete(op.id); }
      }
      await autoCompleteTopups();
    } finally { completing = false; }
  }
  // ZiiroPay may finish a card after the create call (event virtualcard.created.complete). The webhook payload is
  // never trusted: only its cardId is used, and the card is read back from ZiiroPay. It is attached only to the single
  // unfinished order of the same ZiiroPay customer, then goes through the normal verifyCard checks.
  async function adoptCard(cardId) {
    if (!enabled || !provider.configured || !validId(cardId)) return { adopted: false };
    const result = await provider.details(cardId);
    const customerId = result?.ok ? result.card?.customerId : null;
    if (!validId(customerId)) { console.error('[card-webhook] details unavailable code=' + (result?.code || 'unknown')); return { adopted: false }; }
    const ops = storage().prepare(`SELECT * FROM card_orders WHERE customer_id=? AND card_id IS NULL
      AND state NOT IN ('READY','FAILED','CLOSED') AND attempt_started_at IS NOT NULL`).all(customerId);
    if (ops.length !== 1) { console.error('[card-webhook] orders_matching=' + ops.length); return { adopted: false }; }
    const op = ops[0];
    if (activeJobs.has(op.id) || (op.candidate_id && op.candidate_id !== cardId)) return { adopted: false };
    activeJobs.set(op.id, true);
    try {
      storage().prepare('UPDATE card_orders SET candidate_id=? WHERE id=?').run(cardId, op.id);
      await finish({ ...op, candidate_id: cardId }, cardId, 'system');
      return { adopted: true };
    } catch (e) {
      console.error('[card-webhook] order=' + op.id + ' still REVIEW code=' + e.code + ' detail=' + (e.detail || e.message));
      if (row(op.id)?.state !== 'READY') update(op.id, 'REVIEW', 'CARD_REVIEW_REQUIRED');
      return { adopted: false };
    } finally { activeJobs.delete(op.id); }
  }
  async function prepare(userId) { await options.autoLink?.(userId); }
  async function recover() {
    if (recovering || (!db && !fs.existsSync(path.join(dataDir, 'virtual-card-orders.sqlite')))) return;
    recovering = true;
    try {
      for (const op of storage().prepare("SELECT * FROM card_orders WHERE state NOT IN ('READY','FAILED','CLOSED','AWAITING_FUNDS') LIMIT 25").all()) {
        if (activeJobs.has(op.id)) continue;
        activeJobs.set(op.id, true);
        try {
          if (op.attempt_started_at === null) await refund(op, 'INTERRUPTED_BEFORE_SEND', 'system');
          else if (op.state !== 'AWAITING_FUNDS') update(op.id, 'REVIEW', 'CARD_REVIEW_REQUIRED');
        } catch { update(op.id, 'REVIEW', 'CARD_WALLET_UNCERTAIN'); }
        finally { activeJobs.delete(op.id); }
      }
      for (const op of storage().prepare("SELECT * FROM card_orders WHERE state IN ('READY','FAILED') AND notice_done=0 LIMIT 10").all()) {
        if (!activeJobs.has(op.id)) await notice(op);
      }
    } finally { recovering = false; }
  }
  async function reveal(userId, id) {
    const op = owned(userId, id);
    if (op.state !== 'READY') throw error('CARD_REVEAL_UNAVAILABLE', 409);
    const result = await provider.details(op.card_id, true);
    const card = verifyCard({ ...op, funding_cents: 0 }, result, getUser(userId), true);
    if (!card.number || !card.cvv) throw error('CARD_REVEAL_UNAVAILABLE', 503);
    return { number: card.number, cvv: card.cvv, expiry: card.expiry, expiresInSeconds: 30 };
  }
  // Customer card page: live status/balance from ZiiroPay (snapshot fallback) and ZiiroPay card history.
  // Never returns the card number, CVV or provider URLs (reveal stays PIN-protected).
  async function myCard(userId) {
    const op = storage().prepare("SELECT * FROM card_orders WHERE user_id=? AND state='READY' AND card_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(userId);
    if (!op || isTerminated(op)) return { hasCard: false };
    const snap = op.public_card ? JSON.parse(op.public_card) : null;
    const [d, h] = provider.configured ? await Promise.all([
      provider.details(op.card_id).catch(() => null), provider.history(op.card_id).catch(() => null)]) : [null, null];
    const live = d?.ok ? d.card : null;
    if (String(live?.status || '').toLowerCase() === 'terminated' && await settleTerminated(op, live)) return { hasCard: false };
    const topups = storage().prepare('SELECT * FROM card_topups WHERE user_id=? ORDER BY created_at DESC LIMIT 10').all(userId).map(topupView);
    return { hasCard: true, orderId: op.id, provider: 'ZiiroPay', live: Boolean(live), billingAddress: BILLING_ADDRESS,
      availableUSD: Number(getUser(userId)?.usd || 0).toFixed(2), topups,
      topUpFeeUSD: (settings.read().topUpFeeCents / 100).toFixed(2), minTopUpUSD: (MIN_TOPUP_CENTS / 100).toFixed(2),
      card: { last4: live?.last4 || snap?.last4 || null, expiry: live?.expiry || snap?.expiry || null,
        brand: live?.brand || snap?.brand || null, status: live?.status || snap?.status || null,
        balanceUSD: live ? (live.balanceCents / 100).toFixed(2) : snap?.balanceUSD ?? null,
        reference: live?.reference || op.provider_reference || null, createdAt: new Date(op.created_at).toISOString() },
      historyAvailable: Boolean(h?.ok), history: h?.ok ? h.items : [] };
  }
  // Add funds from the customer's system USD balance to their ZiiroPay card.
  // Money moves exactly once: the USD is held first (same ledger as card creation), ZiiroPay is called once, and the
  // hold becomes final only when the card balance independently shows the increase. A definite refusal gives the USD
  // back; an uncertain answer keeps the hold and is re-checked read-only (never re-sent) until the balance proves it.
  const topupView = (t) => t && ({ id: t.id, amountUSD: (t.amount_cents / 100).toFixed(2), feeUSD: ((t.fee_cents || 0) / 100).toFixed(2),
    totalUSD: ((t.amount_cents + (t.fee_cents || 0)) / 100).toFixed(2), state: t.state === 'SETTLED' ? 'DONE' :
    t.state === 'FAILED' ? 'FAILED' : 'PENDING', createdAt: new Date(t.created_at).toISOString() });
  const topupOp = (t) => ({ id: t.id, user_id: t.user_id, total_cents: t.amount_cents + (t.fee_cents || 0) });
  async function settleTopup(t) {
    const d = await provider.details(t.card_id);
    if (!d?.ok || d.card.status !== 'active' || d.card.balanceCents < t.balance_before_cents + t.amount_cents) return false;
    await wallet.settle(topupOp(t), () => {});
    storage().prepare("UPDATE card_topups SET state='SETTLED',code=NULL WHERE id=?").run(t.id);
    return true;
  }
  async function topUp(userId, input) {
    on();
    const cents = usdToCents(input?.amountUSD);
    if (!uuid(input?.requestKey) || cents === null || cents < MIN_TOPUP_CENTS || cents > 50000) throw error('TOPUP_INVALID_AMOUNT', 400);
    const prior = storage().prepare('SELECT * FROM card_topups WHERE user_id=? AND request_key=?').get(userId, input.requestKey);
    if (prior) return topupView(prior);
    const order = storage().prepare("SELECT card_id FROM card_orders WHERE user_id=? AND state='READY' AND card_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(userId);
    if (!order) throw error('TOPUP_NO_CARD', 409);
    if (storage().prepare("SELECT id FROM card_topups WHERE user_id=? AND state IN ('HELD','REVIEW')").get(userId)) throw error('TOPUP_PENDING', 409);
    const before = await provider.details(order.card_id);
    if (!before?.ok || before.card.status !== 'active') throw error('TOPUP_CARD_NOT_ACTIVE', 409);
    const t = { id: crypto.randomUUID(), user_id: userId, request_key: input.requestKey, card_id: order.card_id,
      amount_cents: cents, fee_cents: settings.read().topUpFeeCents, balance_before_cents: before.card.balanceCents, state: 'HELD', created_at: now(), code: null };
    await wallet.reserve(topupOp(t), () => {});            // CARD_INSUFFICIENT when the USD balance is too low
    try {
      storage().prepare('INSERT INTO card_topups(id,user_id,request_key,card_id,amount_cents,balance_before_cents,state,created_at,code,fee_cents) VALUES(?,?,?,?,?,?,?,?,?,?)').run(t.id, userId, t.request_key, t.card_id,
        t.amount_cents, t.balance_before_cents, 'HELD', t.created_at, null, t.fee_cents);
    } catch (e) { await wallet.refund(topupOp(t), () => {}).catch(() => {}); throw error('TOPUP_PENDING', 409); }
    activeJobs.set(t.id, true);
    try {
      const r = await provider.fund(t.card_id, cents);
      if (!r.ok && r.definitive) {
        await wallet.refund(topupOp(t), () => {});
        storage().prepare("UPDATE card_topups SET state='FAILED',code=? WHERE id=?").run(r.awaitingFunds ? 'PROVIDER_FUNDS' : 'REFUSED', t.id);
        throw error('TOPUP_PROVIDER_REFUSED', 409);
      }
      if (!r.ok) console.error('[card-topup] uncertain id=' + t.id + ' code=' + r.code);
      if (!(await settleTopup(t))) storage().prepare("UPDATE card_topups SET state='REVIEW' WHERE id=?").run(t.id);
    } catch (e) {
      if (e.code === 'TOPUP_PROVIDER_REFUSED') throw e;
      console.error('[card-topup] id=' + t.id + ' ' + (e.code || e.message));
      storage().prepare("UPDATE card_topups SET state='REVIEW' WHERE id=? AND state='HELD'").run(t.id);
    } finally { activeJobs.delete(t.id); }
    return topupView(storage().prepare('SELECT * FROM card_topups WHERE id=?').get(t.id));
  }
  async function autoCompleteTopups() {
    if (!db && !fs.existsSync(path.join(dataDir, 'virtual-card-orders.sqlite'))) return;
    for (const t of storage().prepare("SELECT * FROM card_topups WHERE state IN ('HELD','REVIEW') LIMIT 10").all()) {
      if (activeJobs.has(t.id)) continue;
      activeJobs.set(t.id, true);
      try { await settleTopup(t); } catch (e) { console.error('[card-topup] recheck id=' + t.id + ' ' + (e.code || e.message)); }
      finally { activeJobs.delete(t.id); }
    }
  }
  // One-click creation: fixed $5.00 initial card balance + creation fee, no PIN/consent step.
  // Needs an approved ZiiroPay customer ID and enough available USD for fee + $5.00.
  async function createNow(userId) {
    const q = quote(userId, fundingUSD(settings));
    return create(userId, { quoteId: q.id, requestKey: crypto.randomUUID(), consent: true, acceptedTotalUSD: q.totalUSD });
  }
  return { sweepTerminated, quote, create, createNow, current, myCard, topUp, reconcile, retry, release, releaseAwaiting, prepare, adoptCard, autoComplete, recover, reveal,
    adminList(actor, userId) {
      admin(actor);
      if (typeof userId !== 'string' || userId.length > 128) throw error('CARD_INVALID_REQUEST', 400);
      return { orders: storage().prepare('SELECT * FROM card_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 10').all(userId).filter((o) => o.state !== 'CLOSED').map(view) };
    },
    // Admin 360: each order plus, when a provider card exists, its live status/balance/last four read from ZiiroPay
    // (falls back to the snapshot saved at creation). Never returns the card number, CVV or provider URLs.
    async adminCards(actor, userId) {
      admin(actor); await sweepTerminated(userId);
      const orders = this.adminList(actor, userId).orders.filter((o) => String(o.card?.status || '').toLowerCase() !== 'terminated');
      const rows = storage().prepare('SELECT id,card_id,candidate_id,provider_reference,customer_id FROM card_orders WHERE user_id=?').all(userId);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const out = await Promise.all(orders.map(async (o) => {
        const r = byId.get(o.id), id = r?.card_id || r?.candidate_id;
        if (!id) return { ...o, provider: 'ZiiroPay', providerCard: null };
        let live = null;
        try { const d = provider.configured ? await provider.details(id) : null; if (d?.ok) live = d.card; } catch { /* snapshot below */ }
        if (String(live?.status || '').toLowerCase() === 'terminated') {
          const full = storage().prepare('SELECT * FROM card_orders WHERE id=?').get(o.id);
          if (full && await settleTerminated(full, live)) return null;
        }
        const snap = o.card;
        return { ...o, provider: 'ZiiroPay', providerCard: {
          cardId: id, reference: live?.reference || r.provider_reference || null,
          last4: live?.last4 || snap?.last4 || null, expiry: live?.expiry || snap?.expiry || null, brand: live?.brand || snap?.brand || null,
          status: live?.status || snap?.status || null,
          balanceUSD: live ? (live.balanceCents / 100).toFixed(2) : snap?.balanceUSD ?? null,
          live: Boolean(live), checkedAt: live ? new Date(now()).toISOString() : snap?.checkedAt || null } };
      }));
      return { orders: out.filter(Boolean) };
    },
    async adminHolders(actor) {
      admin(actor);
      await sweepTerminated();
      return { holders: storage().prepare("SELECT * FROM card_orders WHERE state NOT IN ('FAILED','CLOSED') ORDER BY created_at DESC LIMIT 1000").all().filter((op) => !isTerminated(op)).map((op) => {
        const u = getUser(op.user_id), v = view(op);
        return { userId: op.user_id, uid: u?.uid ?? null, name: u?.name ?? null, email: u?.email ?? null,
          state: v.state, createdAt: v.createdAt, last4: v.card?.last4 ?? null, brand: v.card?.brand ?? null };
      }) };
    },
    close() { if (db) { db.close(); db = undefined; } }
  };
}

function mountCardOrders(app, { service, auth, adminOnly, pinGuard, rateLimit, pageFile, scriptFile }) {
  const privateHeaders = (req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' }); next();
  };
  const handler = (fn) => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      const code = Object.hasOwn(messages, e.code) ? e.code : 'CARD_INTERNAL_ERROR';
      res.status(Object.hasOwn(messages, e.code) ? e.status || 503 : 503).json({ code, error: messages[code] });
    }
  };
  const ajax = (req, res, next) => req.get('X-Requested-With') === 'XMLHttpRequest'
    ? next() : res.status(403).json({ error: 'Demann lan pa otorize.' });
  const strict = (fields) => (req, res, next) => {
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).some((k) => !fields.includes(k)) ||
        fields.some((k) => !Object.hasOwn(req.body, k))) return res.status(400).json({ error: messages.CARD_INVALID_REQUEST });
    next();
  };
  app.get('/virtual-card.html', privateHeaders, auth, (req, res) => {
    res.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.sendFile(pageFile);
  });
  app.get('/virtual-card.js', (req, res) => res.sendFile(scriptFile));
  app.get('/api/virtual-cards/orders', privateHeaders, auth, handler(async (req) => { await service.prepare(req.user.id); await service.sweepTerminated(req.user.id); return service.current(req.user.id); }));
  app.get('/api/virtual-cards/orders/card', privateHeaders, auth, handler((req) => service.myCard(req.user.id)));
  app.post('/api/virtual-cards/topup', privateHeaders, auth, ajax, rateLimit(10, 15 * 60 * 1000),
    strict(['amountUSD', 'requestKey']), handler((req) => service.topUp(req.user.id, req.body)));
  app.post('/api/virtual-cards/quote', privateHeaders, auth, ajax, rateLimit(20, 15 * 60 * 1000),
    strict(['initialFundingUSD']), handler((req) => service.quote(req.user.id, req.body.initialFundingUSD)));
  app.post('/api/virtual-cards/create', privateHeaders, auth, ajax, rateLimit(10, 15 * 60 * 1000),
    strict([]), handler(async (req) => { await service.prepare(req.user.id); return service.createNow(req.user.id); }));
  app.post('/api/virtual-cards/orders', privateHeaders, auth, ajax, rateLimit(10, 15 * 60 * 1000),
    strict(['quoteId', 'requestKey', 'acceptedTotalUSD', 'consent', 'pin']), pinGuard,
    handler((req) => service.create(req.user.id, { quoteId: req.body.quoteId, requestKey: req.body.requestKey,
      acceptedTotalUSD: req.body.acceptedTotalUSD, consent: req.body.consent })));
  app.post('/api/virtual-cards/orders/:id/reveal', privateHeaders, auth, ajax, rateLimit(10, 15 * 60 * 1000),
    strict([]), handler((req) => service.reveal(req.user.id, req.params.id)));
  app.get('/api/admin/virtual-cards/orders', privateHeaders, adminOnly, handler((req) => service.adminList(req.user, req.query.userId)));
  app.get('/api/admin/virtual-cards/cards', privateHeaders, adminOnly, handler((req) => service.adminCards(req.user, req.query.userId)));
  app.get('/api/admin/virtual-cards/holders', privateHeaders, adminOnly, handler((req) => service.adminHolders(req.user)));
  app.post('/api/admin/virtual-cards/orders/:id/reconcile', privateHeaders, adminOnly, ajax, rateLimit(10, 15 * 60 * 1000),
    strict(['cardId', 'pin']), pinGuard, handler((req) => service.reconcile(req.user, req.params.id, req.body.cardId)));
  app.post('/api/admin/virtual-cards/orders/:id/retry', privateHeaders, adminOnly, ajax, rateLimit(10, 15 * 60 * 1000),
    handler((req) => service.retry(req.user, req.params.id)));
  app.post('/api/admin/virtual-cards/orders/:id/refund', privateHeaders, adminOnly, ajax, rateLimit(10, 15 * 60 * 1000),
    handler((req) => service.release(req.user, req.params.id)));
  app.post('/api/admin/virtual-cards/orders/refund-awaiting', privateHeaders, adminOnly, ajax, rateLimit(5, 15 * 60 * 1000),
    handler((req) => service.releaseAwaiting(req.user)));
}

module.exports = { createCardOrders, mountCardOrders, messages };
