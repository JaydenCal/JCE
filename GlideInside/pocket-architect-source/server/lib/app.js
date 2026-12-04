// Glide Inside API (docs/SCOPE.md 11.2) as Web-standard handlers: Request in, Response out.
//   const app = createApp({ store, env, fetchImpl, now });
//   const response = await app.fetch(request);
// Tests inject an in-memory store, a fake fetch and a clock. No vendor SDKs.

import { CONFIG as SITE_CONFIG } from '../../src/config.js';
import { migrate, validate } from '../../src/model/schema.js';
import { systemPromptFor } from '../../src/premium/ai/prompt.js';
import { estimateTokens } from '../../src/premium/ai/context.js';
import { buildTools, isCommercialContext } from '../../src/premium/ai/tools.js';
import { readConfig } from './config.js';
import { createLidarSource } from './elevation-lidar.js';
import { applyExportLevels, terrainBox, LIDAR_EXPORT_MS } from './export-levels.js';
import { createCache } from './site.js';
import { HttpError, json, errorResponse, corsHeaders, readJson, readText, clientIp, bearerToken, withSecurityHeaders, setTrustForwardedHeaders } from './http.js';
import { authenticate, issueToken, coversProject, readOrgToken as readOrgTokenRaw, verifyToken } from './entitlement.js';
import * as stripe from './stripe.js';
import * as credits from './credits.js';
import * as anthropic from './anthropic.js';
import { createSite } from './site.js';
import { handleEnquiry } from './enquiry.js';
import { createPortal } from './portal.js';
import { createProjects } from './projects.js';
import { createProfiles } from './profiles.js';
import { createMemoryProfileStore } from './profile-store.js';
import { createMemoryPortalStore } from './portal-store.js';
import { createMemoryLeadsStore } from './leads-store.js';
import { createLeads } from './leads.js';
import { createOrders } from './orders.js';
import { createCommercial, COMMERCIAL_EXPORT_TYPES } from './commercial.js';
import { createTerms } from './terms.js';
import { cleanAerials } from './aerial-body.js';
import { cleanViews3d } from '../../src/premium/exporters/planset/views3d-clean.js';
import { secretEqual } from './password.js';
import { createConcierge } from './concierge.js'; // CONCIERGE: AI booking concierge (off unless CONCIERGE_ENABLED=1)

const EXPORT_TYPES = ['pdf', 'dxf', 'glb', 'obj', 'html'];
const WEBHOOK_MAX_BYTES = 1_000_000;
const randomId = (prefix) => `${prefix}_${[...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

// `files` is the R2 bucket binding (env.FILES on the Worker): shared designs under projects/<id>.json and issued PDF sets under pdf/<entitlement>.pdf.
// Without it Save and share answers 503 SHARING_UNAVAILABLE and the one-PDF-set rule is not enforced (hosts without R2).
export function createApp({ store, env = {}, fetchImpl, now = () => Date.now(), catalogue = null, loadExporters = null, loadJsPDF = null, devGrant = false, portalStore = undefined, leadsStore = undefined, profileStore = undefined, loadTemplates = undefined, files = null } = {}) {
  if (!store) throw new Error('createApp needs a store');
  const config = readConfig(env);
  setTrustForwardedHeaders(config.trustForwardedHeaders);
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const iso = (ms = now()) => new Date(ms).toISOString();

  const site = createSite({ store, fetchImpl, now });
  // PDF export only (never the lot load path): 1 m LiDAR levels when the ELVIS secrets are set, about 10 s, cached per lot.
  const exportLidar = createLidarSource({ fetchImpl: doFetch, env, now, cache: createCache({ now }), budgetMs: LIDAR_EXPORT_MS });
  const exportLevelsCache = createCache({ now, max: 50 });
  const projects = createProjects({ store, files, config, now });
  // Builder and client portal (lib/portal.js). It needs a portal store: D1 in production (the Worker passes one), memory in tests
  // and local development. Other stores (Upstash) cannot hold it, so those hosts answer 503 PORTAL_NOT_CONFIGURED.
  const pstore = portalStore !== undefined ? portalStore : ['memory', 'file'].includes(store.kind) ? createMemoryPortalStore() : null;
  const portal = pstore ? createPortal({ store, pstore, config, fetchImpl: doFetch, env, now, ...(loadTemplates ? { loadTemplates } : {}) }) : null;
  // Widget, lead inbox, webhook, site cost defaults and engineering orders (migration 0025): D1 in production (the Worker passes one), memory in tests.
  const lstore = leadsStore !== undefined ? leadsStore : ['memory', 'file'].includes(store.kind) ? createMemoryLeadsStore() : null;
  const leads = lstore && pstore ? createLeads({ lstore, pstore, portal, store, config, fetchImpl: doFetch, now }) : null;
  const orders = lstore && pstore ? createOrders({ lstore, portal, store, config, now }) : null;

  // Free user profiles (lib/profiles.js): D1 in production (the Worker passes one), memory in tests and local development. Other stores answer 503.
  const profstore = profileStore !== undefined ? profileStore : ['memory', 'file'].includes(store.kind) ? createMemoryProfileStore() : null;
  const profiles = profstore ? createProfiles({ store, pstore: profstore, config, now }) : null;
  profiles?.setPackDeps({
    authenticate: (request) => authenticate(request, { store, config, now }),
    issueToken: (ent) => issueToken(ent, config, now()),
  });

  // Commercial Developer subscription and the shared commercial trial login (lib/commercial.js). The trial login needs the portal store.
  const commercial = createCommercial({ store, pstore, config, fetchImpl: doFetch, now });

  // Plan set terms acceptance (lib/terms.js). The subject is the account or entitlement behind the request: a commercial login, a Plan Pack
  // token or a portal session; null for an anonymous caller (the free preview, which is recorded in the browser only).
  const terms = createTerms({
    store, config, now,
    resolveSubject: async (request, url) => {
      const c = await commercial.account(request);
      if (c) return { id: `commercial:${c.id}`, kind: 'commercial' };
      if (bearerToken(request)) {
        const p = await verifyToken(bearerToken(request), config.entitlementSecret, Math.floor(now() / 1000));
        if (p && !p.oid) {
          const ent = await authenticate(request, { store, config, now, missing: 'NOT_ENTITLED' });
          return { id: `pack:${ent.id}`, kind: 'pack' };
        }
      }
      if (portal && config.portalEnabled) {
        try {
          const { user } = await portal.identity(request, url);
          return { id: `portal:${user.id}`, kind: 'portal' };
        } catch (e) {
          if (!(e instanceof HttpError) || e.code !== 'UNAUTHORISED') throw e;
        }
      }
      return null;
    },
  });

  // CONCIERGE: AI booking and sales concierge (lib/concierge.js). Routes /api/concierge/*. Disabled unless CONCIERGE_ENABLED=1.
  const concierge = createConcierge({ store, env, baseConfig: config, fetchImpl: doFetch, now });

  let toolsCache = null;
  // Memory (EXPORTS.md): a Worker isolate has 128 MB shared by every request it is serving, and a residential plan set peaks at about 60 MB, so exports
  // are built one at a time per isolate (EXPORT_CONCURRENCY, default 1). Waiting costs no CPU time; other requests are not held up by it.
  let exportRunning = 0;
  const exportWaiters = [];
  async function exportSlot(fn) {
    if (exportRunning >= config.exportConcurrency) await new Promise((resolve) => exportWaiters.push(resolve));
    exportRunning += 1;
    try {
      return await fn();
    } finally {
      exportRunning -= 1;
      exportWaiters.shift()?.();
    }
  }
  let catalogueCache = null;
  const getCatalogue = async () => {
    if (catalogueCache === null) {
      try {
        catalogueCache = (typeof catalogue === 'function' ? await catalogue() : await catalogue) || false;
      } catch {
        catalogueCache = false;
      }
    }
    return catalogueCache || null;
  };
  // One tool list and prompt per mode: housing (the default) and commercial, chosen from the plan context.
  const getTools = async (context = '') => {
    const mode = isCommercialContext(context) ? 'commercial' : null;
    const key = mode || 'housing';
    toolsCache ??= {};
    if (!toolsCache[key]) {
      const tools = buildTools(await getCatalogue(), mode);
      toolsCache[key] = { tools, mode, systemTokens: estimateTokens(systemPromptFor(mode) + JSON.stringify(tools)) };
    }
    return toolsCache[key];
  };
  const exporters = loadExporters || (() => import('../../src/premium/exporters/index.js'));

  const balanceOf = (ent) => {
    const b = credits.balance(ent);
    return { total: b.total, used: b.used, remaining: b.remaining, warnLevel: credits.warnLevel(b.used + b.reserved, b.total, config.warnThresholds) };
  };

  const str = (v, name, { min = 1, max = 200 } = {}) => {
    if (typeof v !== 'string' || v.trim().length < min || v.length > max) throw new HttpError('BAD_REQUEST', `${name} is missing or invalid.`);
    return v.trim();
  };

  // Handlers --------------------------------------------------------------------------------------
  // The live Worker's health body is kept: sharing (R2 and the projects table are there), aiPaused, paymentsConfigured.
  async function health() {
    return json({
      ok: true,
      sharing: projects.available(),
      aiPaused: !config.anthropicApiKey || !!(await credits.globalPause(store, config, now())),
      paymentsConfigured: !!(config.stripeSecretKey && config.stripeWebhookSecret && config.entitlementSecret),
      ...(config.mapboxPublicToken ? { mapboxToken: config.mapboxPublicToken } : {}),
      ...(devGrant ? { devGrant: true } : {}),
    });
  }

  async function checkout(request) {
    const body = await readJson(request, 4096);
    const projectId = str(body.projectId, 'projectId', { max: 80 });
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new HttpError('BAD_REQUEST', 'projectId is invalid.');
    const projectName = typeof body.projectName === 'string' ? body.projectName.trim().slice(0, 80) : '';
    const byIp = await store.hitRate(`checkout:ip:${clientIp(request)}`, 3600, now());
    if (byIp > config.checkoutRateMax) throw new HttpError('RATE_LIMITED', 'Too many attempts. Please wait a while and try again.', { retryAfter: 600 });
    const session = await stripe.createCheckoutSession({ config, fetchImpl: doFetch, projectId, projectName, email: body.email });
    return json({ url: session.url });
  }

  async function webhook(request) {
    const rawBody = await readText(request, WEBHOOK_MAX_BYTES);
    const check = await stripe.verifyStripeSignature({
      rawBody,
      header: request.headers.get('stripe-signature'),
      secret: config.stripeWebhookSecret,
      nowSec: Math.floor(now() / 1000),
    });
    if (!check.ok) throw new HttpError('BAD_REQUEST', `Webhook signature check failed: ${check.reason}.`);
    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new HttpError('BAD_REQUEST', 'Webhook body is not valid JSON.');
    }
    if (!event?.id || !event?.type) throw new HttpError('BAD_REQUEST', 'Webhook event is incomplete.');
    if (!(await store.claimWebhookEvent(event.id, event.type, iso()))) return json({ received: true, duplicate: true });
    try {
      // A card saved through Checkout in setup mode belongs to the builder portal, not to a Plan Pack.
      const setup = event.type === 'checkout.session.completed' && event.data?.object?.mode === 'setup';
      // A builder capped job plan (Checkout in subscription mode, metadata purpose gi_job_plan) also belongs to the builder portal, not to commercial.
      const jobPlan = setup || !portal ? null : await portal.handleBillingEvent(event);
      const mine = setup || jobPlan ? null : await commercial.handleEvent(event); // Commercial Developer subscription and AI top-up events
      const outcome = setup ? (portal ? await portal.completeCardSetup(event.data.object) : 'ignored: portal not configured') : jobPlan ?? mine ?? (await stripe.handleStripeEvent({ event, store, config, now }));
      console.log(JSON.stringify({ event: 'stripe_webhook', id: event.id, type: event.type, outcome }));
      return json({ received: true });
    } catch (e) {
      await store.releaseWebhookEvent(event.id); // let Stripe retry
      throw e;
    }
  }

  // Local testing without Stripe. The host turns this on only for a development server (devGrant option), so it
  // does not exist in production: the request then falls through to the normal checks and fails on session_id.
  async function devEntitlement(url) {
    const projectId = str(url.searchParams.get('project') || '', 'project', { max: 80 });
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new HttpError('BAD_REQUEST', 'project is invalid.');
    const sessionId = `cs_dev_${projectId}`;
    let ent = await store.getEntitlementBySession(sessionId);
    if (!ent) {
      const nowMs = now();
      ent = (await store.createEntitlement({
        id: `ent_dev${[...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')}`,
        projectId, email: 'dev@example.com', stripeSessionId: sessionId, amountCents: 0, currency: 'aud',
        creditsTotal: config.planPackCredits, status: 'active', createdAt: iso(nowMs), expiresAt: iso(nowMs + config.entitlementDays * 86400000),
      })).entitlement;
    } else if (ent.status !== 'active') {
      await store.setEntitlementStatus(ent.id, 'active');
      ent = await store.getEntitlement(ent.id);
    }
    return json({ token: await issueToken(ent, config, now()), credits: balanceOf(ent), projectId: ent.projectId, receipt: ent.id, expiresAt: ent.expiresAt, dev: true });
  }

  async function entitlementGet(request, url) {
    if (devGrant && url.searchParams.get('dev') === '1') return devEntitlement(url);
    const sessionId = str(url.searchParams.get('session_id') || '', 'session_id', { max: 200 });
    const projectId = str(url.searchParams.get('project') || '', 'project', { max: 80 });
    let ent = await store.getEntitlementBySession(sessionId);
    if (!ent) {
      // The webhook can be slower than the customer's return. Ask Stripe directly, once, and create the same entitlement.
      const session = await stripe.retrieveCheckoutSession({ config, fetchImpl: doFetch, sessionId });
      if (session?.payment_status === 'paid' && (session.client_reference_id || session.metadata?.projectId) === projectId) {
        ent = (await stripe.entitlementFromSession({ session, store, config, now })).entitlement;
      }
    }
    if (!ent) throw new HttpError('NOT_ENTITLED', 'Your payment has not been confirmed yet.', { pending: true }, 404);
    if (ent.projectId !== projectId) throw new HttpError('NOT_ENTITLED', 'That payment belongs to a different project.');
    if (ent.status !== 'active') throw new HttpError('NOT_ENTITLED', 'This AI design assistant purchase is no longer active.');
    return json({ token: await issueToken(ent, config, now()), credits: balanceOf(ent), projectId: ent.projectId, receipt: ent.id, expiresAt: ent.expiresAt });
  }

  async function restore(request) {
    const body = await readJson(request, 4096);
    const email = str(body.email, 'email', { max: 200 }).toLowerCase();
    const ref = str(body.sessionOrReceipt, 'sessionOrReceipt', { min: 6, max: 200 });
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError('BAD_REQUEST', 'Enter the email address used at checkout.');
    const nowMs = now();
    const byIp = await store.hitRate(`restore:ip:${clientIp(request)}`, 600, nowMs);
    const byEmail = await store.hitRate(`restore:email:${email}`, 3600, nowMs);
    if (byIp > 8 || byEmail > 5) throw new HttpError('RATE_LIMITED', 'Too many attempts. Try again later.', { retryAfter: 600 });
    // Friends and testing code (live Worker behaviour): the same Restore box, any project.
    // L12: every configured code is compared in constant time (no early exit), so the time taken does not reveal how much of a guess matched.
    let codeMatch = false;
    for (const c of config.testCodes) if (await secretEqual(ref, c)) codeMatch = true;
    if (codeMatch && store.grantTestCode) return restoreWithCode(email, ref, body.projectId, nowMs);
    const ent = await store.findForRestore(email, ref);
    if (!ent || ent.status !== 'active' || (ent.expiresAt && Date.parse(ent.expiresAt) <= nowMs)) {
      throw new HttpError('NOT_ENTITLED', 'We could not find an AI design assistant purchase with those details.');
    }
    // `project` is the field name the live Worker used; kept so an older app still reads it.
    return json({ token: await issueToken(ent, config, nowMs), projectId: ent.projectId, project: ent.projectId, credits: balanceOf(ent), receipt: ent.id, expiresAt: ent.expiresAt });
  }

  async function restoreWithCode(email, code, projectId, nowMs) {
    const day30 = 30 * 86400000;
    let ent = await store.grantTestCode({
      id: `ent_${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`,
      email, stripeSessionId: `code:${code}:${email}`, prefix: `code:${code}:`, creditsTotal: config.planPackCredits,
      pdfAllowed: config.testCodePdfSets, maxUses: config.testCodeMaxUses, createdAt: iso(nowMs), expiresAt: iso(nowMs + day30),
    });
    if (!ent) throw new HttpError('NOT_ENTITLED', 'That code has been used too many times.', { code: 'CODE_EXHAUSTED' }, 403);
    if (ent.status !== 'active') throw new HttpError('NOT_ENTITLED', 'This AI design assistant purchase is no longer active.');
    if (ent.expiresAt && Date.parse(ent.expiresAt) <= nowMs) {
      await store.setEntitlementExpiry(ent.id, iso(nowMs + day30));
      ent = await store.getEntitlement(ent.id);
    }
    const pid = typeof projectId === 'string' && /^[\w-]{4,64}$/.test(projectId) ? projectId : '*';
    return json({ token: await issueToken(ent, config, nowMs, pid), projectId: pid, project: pid, credits: balanceOf(ent), receipt: ent.id, expiresAt: ent.expiresAt });
  }

  // Builder and client logins sit behind PORTAL_ENABLED (the public launch comes first).
  const readOrgToken = async (request, deps) => {
    const payload = await readOrgTokenRaw(request, deps);
    if (payload && !config.portalEnabled) throw new HttpError('NOT_ENTITLED', 'Builder and client logins are not switched on yet.');
    if (payload) {
      if (!portal) throw new HttpError('UNAUTHORISED', 'Your sign in has ended. Sign in again to continue.');
      const { org } = await portal.verifyOrgToken(payload); // M2: the login and org are checked on every call, and the token must carry the login's current session epoch
      Object.defineProperty(payload, '_org', { value: org, enumerable: false });
    }
    return payload;
  };

  // Accounts ----------------------------------------------------------------------------------------
  // A request is paid for either by a Plan Pack (one entitlement row for the project) or by a builder or client login
  // (a monthly pool per login per Sydney calendar month, then a carry-over top-up pool). Both expose the same small
  // interface so the AI handlers do not care which one they have.
  const TOPUP_OFFER = () => ({ messages: config.topUpMessages, credits: config.topUpCredits, amountCents: config.topUpCents, gstInclusive: true, currency: 'aud' });

  async function topUpAllowed(payload, internal = false) {
    if (internal) return false; // an internal test account is never charged, so it has no top-ups
    if (payload.role === 'builder') return true;
    // L2: a client may only top up when the builder has switched client top-ups ON for the org (off by default), and the older setting events agree.
    if (payload._org?.allowClientTopUps !== true) return false;
    return credits.clientTopUpsEnabled(await store.listEvents('org_topup_setting'), payload.oid);
  }

  async function orgAccount(payload, internal = false) {
    const nowMs = now();
    const month = credits.sydneyMonth(nowMs);
    const { monthlyId, topUpId } = credits.orgPoolIds(payload.oid, payload.lid, month.key);
    const cap = internal ? config.internalAiMonthly : Number.isFinite(payload.cap) ? payload.cap : config.orgMonthlyCredits;
    const base = { projectId: payload.oid, email: null, amountCents: 0, currency: 'aud', status: 'active', createdAt: iso(nowMs) };
    await store.createEntitlement({ ...base, id: monthlyId, stripeSessionId: `org-m:${monthlyId}`, creditsTotal: cap, expiresAt: iso(month.resetsAtMs) });
    await store.createEntitlement({ ...base, id: topUpId, stripeSessionId: `org-t:${topUpId}`, creditsTotal: 0, expiresAt: null });
    const pools = async () => ({ m: await store.getEntitlement(monthlyId), t: await store.getEntitlement(topUpId) });
    const snapshot = async () => {
      const { m, t } = await pools();
      const b = credits.orgBalance(m, t);
      return {
        kind: 'org', total: b.total, used: b.used, remaining: b.remaining, reserved: b.reserved,
        warnLevel: credits.warnLevel(b.used + b.reserved, b.total, config.warnThresholds),
        topUpRemaining: b.topUpRemaining, available: b.available, monthResetsOn: month.resetsOn,
        topUp: { allowed: await topUpAllowed(payload, internal), ...TOPUP_OFFER() },
      };
    };
    return {
      kind: 'org', internal, payload, id: monthlyId, rateKey: `org:${payload.oid}:${payload.lid}`,
      snapshot,
      async available() {
        const { m, t } = await pools();
        return credits.orgBalance(m, t).available;
      },
      async reserve(n, nowIso) {
        const { m, t } = await pools();
        const b = credits.orgBalance(m, t);
        const plan = credits.planSpend(b.remaining, b.topUpRemaining, n);
        if (!plan) return null;
        if (plan.fromMonthly && !(await store.reserveCredits(monthlyId, plan.fromMonthly, nowIso))) return null;
        if (plan.fromTopUp && !(await store.reserveCredits(topUpId, plan.fromTopUp, nowIso))) {
          if (plan.fromMonthly) await store.releaseCredits(monthlyId, plan.fromMonthly);
          return null;
        }
        return { m: plan.fromMonthly, t: plan.fromTopUp };
      },
      async settle(res, charged) {
        const split = credits.splitCharge(charged, res.m, res.t);
        if (res.m || split.monthly) await store.settleCredits(monthlyId, res.m, split.monthly);
        if (res.t || split.topUp) await store.settleCredits(topUpId, res.t, split.topUp);
        return split;
      },
      async release(res) {
        if (res.m) await store.releaseCredits(monthlyId, res.m);
        if (res.t) await store.releaseCredits(topUpId, res.t);
      },
      // Threshold crossing counts the monthly pool only; top-up credits do not warn.
      async crossed(res, charged) {
        const { m } = await pools();
        const split = credits.splitCharge(charged, res.m, res.t);
        return credits.crossedThreshold(Math.max(0, m.creditsUsed - split.monthly), m.creditsUsed, m.creditsTotal, config.warnThresholds);
      },
      exhaustedDetails: async () => ({ topUp: { allowed: await topUpAllowed(payload, internal), ...TOPUP_OFFER() }, monthResetsOn: month.resetsOn }),
    };
  }

  function packAccount(ent) {
    return {
      kind: 'pack', id: ent.id, rateKey: ent.projectId === '*' ? ent.id : ent.projectId,
      snapshot: async () => balanceOf((await store.getEntitlement(ent.id)) || ent),
      available: async () => credits.balance((await store.getEntitlement(ent.id)) || ent).remaining,
      reserve: async (n, nowIso) => ((await store.reserveCredits(ent.id, n, nowIso)) ? { m: n, t: 0 } : null),
      settle: async (res, charged) => (await store.settleCredits(ent.id, res.m, charged), { monthly: charged, topUp: 0 }),
      release: (res) => store.releaseCredits(ent.id, res.m),
      async crossed(res, charged) {
        const after = await store.getEntitlement(ent.id);
        return credits.crossedThreshold(Math.max(0, after.creditsUsed - charged), after.creditsUsed, after.creditsTotal, config.warnThresholds);
      },
      exhaustedDetails: async () => ({}),
    };
  }

  async function accountFor(request) {
    const commercialAcct = await commercial.account(request); // subscription or trial login token
    if (commercialAcct) return commercialAcct.ai;
    const org = await readOrgToken(request, { config, now });
    if (org) {
      await portal?.gate(org.oid, 'ai'); // a read only account (trial over, no card) cannot use the AI helper
      return orgAccount(org, await portal?.isInternal(org.oid));
    }
    return packAccount(await authenticate(request, { store, config, now }));
  }

  async function creditsGet(request, url) {
    const commercialAcct = await commercial.account(request);
    if (commercialAcct) return json(await commercialAcct.ai.snapshot());
    const org = await readOrgToken(request, { config, now });
    if (org) return json(await (await orgAccount(org, await portal?.isInternal(org.oid))).snapshot());
    const ent = await authenticate(request, { store, config, now });
    const project = url.searchParams.get('project');
    if (project && !coversProject(ent, project)) throw new HttpError('NOT_ENTITLED', 'This AI design assistant purchase is for a different project.');
    return json({ ...balanceOf(ent), reserved: ent.creditsReserved || 0 });
  }

  const aiBody = async (request) => {
    const body = await readJson(request, config.maxContextTokens * 4 + 30000);
    const message = str(body.message, 'message', { max: 2000 });
    const context = typeof body.context === 'string' ? body.context : '';
    if (!context) throw new HttpError('BAD_REQUEST', 'context is missing.');
    if (estimateTokens(context) > config.maxContextTokens) throw new HttpError('PAYLOAD_TOO_LARGE', 'This design is too large for the assistant.', { maxContextTokens: config.maxContextTokens });
    return { body, message, context };
  };

  // The commercial subscription and the trial login cover commercial layouts only; the client says so and the server holds it to that.
  // The client says so with commercial: true (and mode: 'commercial'); the plan context must also be a commercial layout, so the commercial
  // model and message allowance are never spent on a housing design.
  const needCommercialBody = (acct, body, context = '') => {
    if (acct.messageBased && !((body.commercial === true || body.mode === 'commercial') && isCommercialContext(context))) throw new HttpError('NOT_ENTITLED', 'The Commercial Developer subscription covers the assistant in commercial mode only.');
  };

  // An internal test account gets the commercial assistant (the commercial model, one message per request) without any subscription, on
  // its own generous monthly pool. It is still an org account, so nothing is logged against the commercial usage report or billed.
  const internalCommercial = (acct, context, body) => (acct.internal && (body.commercial === true || body.mode === 'commercial') && isCommercialContext(context) ? { ...acct, messageBased: true, accountKind: 'internal' } : acct);

  const needAi = () => {
    if (!config.anthropicApiKey) throw new HttpError('AI_NOT_CONFIGURED', env.STAGING === '1' ? 'The AI assistant is not available on the staging site.' : 'AI not configured');
  };

  async function aiEstimate(request) {
    needAi();
    let acct = await accountFor(request);
    // L11: the estimate costs no model call but does real work (it builds the tool list and counts tokens on a large body), so it is limited per account.
    if ((await store.hitRate(`ai:est:${acct.rateKey || acct.id}`, 60, now())) > config.aiEstimateRatePerMin) throw new HttpError('RATE_LIMITED', 'Too many requests. Please wait a moment.', { retryAfter: 60 - (Math.floor(now() / 1000) % 60) });
    const { message, context, body } = await aiBody(request);
    acct = internalCommercial(acct, context, body);
    needCommercialBody(acct, body, context);
    const { systemTokens } = await getTools(context);
    const est = acct.messageBased ? { credits: 1 } : credits.estimateRequest({ config, context, message, history: anthropic.cleanHistory(body.history), systemTokens });
    // `total` is in the live Worker's estimate body, which an older cached app reads.
    return json({ estimatedCredits: est.credits, remaining: await acct.available(), total: (await acct.snapshot()).total, requiresConfirm: est.credits > config.largeRequestCredits });
  }

  async function aiEdit(request) {
    needAi();
    const started = now();
    let acct = await accountFor(request);
    const { message, context, body } = await aiBody(request);
    acct = internalCommercial(acct, context, body);
    needCommercialBody(acct, body, context);
    const activeLevelId = typeof body.activeLevelId === 'string' ? body.activeLevelId.slice(0, 64) : '';
    const history = anthropic.cleanHistory(body.history);
    // The commercial assistant (subscription or trial login, commercial mode only) runs on COMMERCIAL_AI_MODEL with its own price table for the
    // cost record. Every other account keeps ANTHROPIC_MODEL. acct.messageBased is only true for a commercial account, and needCommercialBody
    // has already refused a commercial account that did not say commercial, so a residential Plan Pack can never select the commercial model.
    const aiConfig = acct.messageBased ? { ...config, anthropicModel: config.commercialAiModel, priceInPerMtok: config.commercialAiPriceInPerMtok, priceOutPerMtok: config.commercialAiPriceOutPerMtok, priceCacheWritePerMtok: config.commercialAiPriceCacheWritePerMtok, priceCacheReadPerMtok: config.commercialAiPriceCacheReadPerMtok } : config;
    const logBase = { id: randomId('req'), entitlementId: acct.logId || acct.id, createdAt: iso(started), model: aiConfig.anthropicModel };

    // Organisation budgets come first so one busy builder cannot use up the AI for public buyers.
    if (acct.kind === 'org') {
      const orgStop = await credits.orgPause(store, config, acct.payload.oid, started);
      if (orgStop) {
        console.warn(JSON.stringify({ event: 'org_budget', org: acct.payload.oid, ...orgStop }));
        await store.logEvent({ id: `org_budget:${acct.payload.oid}:${orgStop.window}:${credits.orgSpendKeys(acct.payload.oid, started).orgDay}`, type: 'org_budget', detail: { orgId: acct.payload.oid, ...orgStop }, createdAt: iso(started) });
        await store.logAiRequest({ ...logBase, status: 'org_budget' });
        throw new HttpError('AI_PAUSED', orgStop.scope === 'org' ? `Your organisation has reached its AI ${orgStop.window === 'day' ? 'daily' : 'monthly'} budget. Your credits are untouched. Try again ${orgStop.window === 'day' ? 'tomorrow' : 'next month'}.` : 'The assistant is paused for now. Your credits are untouched. Try again later.', { scope: orgStop.scope });
      }
    }
    const pause = await credits.globalPause(store, config, started);
    if (pause) {
      console.warn(JSON.stringify({ event: 'ai_paused', ...pause }));
      await store.logEvent({ id: `ai_paused:${pause.period}`, type: 'ai_paused', detail: pause, createdAt: iso(started) });
      await store.logAiRequest({ ...logBase, status: 'ai_paused' });
      throw new HttpError('AI_PAUSED', 'The assistant is paused for now. Your credits are untouched. Try again later.');
    }
    const limited = await credits.rateLimit(store, config, acct.rateKey, started);
    if (limited) {
      throw new HttpError('RATE_LIMITED', limited.window === 'minute' ? 'You are sending requests quickly. Wait a moment and try again.' : 'The daily limit for AI requests on this project has been reached.', { retryAfter: limited.retryAfter });
    }

    const { tools, systemTokens, mode } = await getTools(context);
    const est = acct.messageBased ? { credits: 1 } : credits.estimateRequest({ config, context, message, history, systemTokens });
    const remaining = await acct.available();
    const what = acct.kind === 'org' ? 'AI credits for this month' : acct.messageBased ? 'AI messages' : 'AI credits in this pack';
    if (remaining < est.credits) {
      throw new HttpError('CREDITS_EXHAUSTED', remaining <= 0 ? `All ${what} have been used.` : `Only ${remaining} AI ${remaining === 1 ? 'credit remains' : 'credits remain'}, which is not enough for another request.`, { remaining, estimatedCredits: est.credits, ...(await acct.exhaustedDetails()) });
    }
    if (est.credits > config.largeRequestCredits && body.confirmLarge !== true) {
      throw new HttpError('CONFIRM_REQUIRED', 'This change may use a large number of credits.', { estimatedCredits: est.credits, remaining });
    }
    const reservation = await acct.reserve(est.credits, iso(started));
    if (!reservation) {
      throw new HttpError('INSUFFICIENT_CREDITS', 'Your remaining credits are reserved by another request. Try again in a moment.');
    }

    const reqBody = anthropic.buildRequest({ config: aiConfig, tools, history, context, message, activeLevelId, mode });
    let data;
    try {
      data = await anthropic.callAnthropic({ config: aiConfig, fetchImpl: doFetch, body: reqBody });
    } catch (e) {
      await acct.release(reservation);
      await store.logAiRequest({ ...logBase, latencyMs: now() - started, status: e?.code === 'AI_PAUSED' ? 'ai_paused' : 'error' });
      throw e;
    }

    const parsed = anthropic.parseResponse(data, tools);
    const cost = credits.costMicros(parsed.usage, aiConfig);
    // A reply with no operations (a refusal or an "I can only do..." answer) is free, as in the mock. The real model cost still counts towards the spend caps.
    // Commercial accounts are charged one message per request that reached the model (no free refusals).
    const charged = acct.messageBased ? 1 : parsed.ops.length ? credits.creditsForCost(cost, config) : 0;
    await acct.settle(reservation, charged);
    if (acct.kind === 'org') await credits.addOrgSpend(store, acct.payload.oid, cost, started);
    else {
      const { day, month } = credits.periodKeys(started);
      await store.addSpend(day, cost);
      await store.addSpend(month, cost);
    }
    await store.logAiRequest({
      ...logBase,
      inputTokens: parsed.usage.input_tokens, outputTokens: parsed.usage.output_tokens,
      cacheWriteTokens: parsed.usage.cache_creation_input_tokens, cacheReadTokens: parsed.usage.cache_read_input_tokens,
      costUsdMicros: cost, credits: charged, opsCount: parsed.ops.length, latencyMs: now() - started, status: 'ok',
    });
    if (acct.messageBased && !acct.internal) {
      // Actual token usage per message against the account, for the owner's cost view (GET /api/commercial/admin/usage).
      await store.logEvent({ id: `cai_${logBase.id}`, type: 'commercial_ai_use', createdAt: iso(started), detail: {
        account: acct.logId, kind: acct.accountKind, email: acct.email || null, model: aiConfig.anthropicModel,
        inputTokens: parsed.usage.input_tokens || 0, cacheReadTokens: parsed.usage.cache_read_input_tokens || 0, cacheWriteTokens: parsed.usage.cache_creation_input_tokens || 0,
        outputTokens: parsed.usage.output_tokens || 0, costUsdMicros: cost, messages: charged,
      } });
    }
    const crossed = await acct.crossed(reservation, charged);
    const snap = await acct.snapshot();
    return json({
      reply: parsed.reply,
      ops: parsed.ops,
      rejected: parsed.rejected,
      credits: { charged, ...snap },
      warning: crossed ? { level: crossed, usedPercent: Math.round(((snap.used) / snap.total) * 100), remaining: snap.remaining } : null,
    });
  }

  // Top-ups for builder and client logins. The credits are added at once and the charge is recorded as a billable event for
  // the builder's end-of-month invoice (no card payment). Builders can switch client top-ups off for their organisation.
  async function aiTopUp(request) {
    const org = await readOrgToken(request, { config, now });
    if (!org) throw new HttpError('NOT_ENTITLED', 'Top-ups are for builder and client logins.');
    await portal?.gate(org.oid, 'topup'); // no top-ups during the free trial; none when read only
    if (!(await topUpAllowed(org))) throw new HttpError('TOPUP_DISABLED', 'Top-ups are turned off for your organisation. Ask your builder.');
    const nowMs = now();
    if ((await store.hitRate(`topup:${org.oid}:${org.lid}`, 3600, nowMs)) > 10) throw new HttpError('RATE_LIMITED', 'Too many top-ups in the last hour.', { retryAfter: 600 });
    if (org.role === 'client') await credits.enforceClientTopUpCap({ store, config, orgId: org.oid, loginId: org.lid, nowMs, HttpError });
    const acct = await orgAccount(org, false);
    const month = credits.sydneyMonth(nowMs);
    const { topUpId } = credits.orgPoolIds(org.oid, org.lid, month.key);
    await store.addCredits(topUpId, config.topUpCredits);
    const record = { ...credits.topUpRecord({ orgId: org.oid, loginId: org.lid, config, nowMs }), role: org.role };
    await store.logEvent({ id: randomId('topup'), type: 'ai_topup', detail: record, createdAt: record.createdAt });
    return json({ credits: await acct.snapshot(), topUp: record });
  }

  async function aiTopUpSetting(request) {
    const org = await readOrgToken(request, { config, now });
    if (!org || org.role !== 'builder') throw new HttpError('NOT_ENTITLED', 'Only a builder login can change this.');
    await portal?.gate(org.oid, 'write');
    const body = await readJson(request, 1024);
    if (typeof body.enabled !== 'boolean') throw new HttpError('BAD_REQUEST', 'enabled must be true or false.');
    const createdAt = iso();
    await store.logEvent({ id: randomId('orgset'), type: 'org_topup_setting', detail: { orgId: org.oid, loginId: org.lid, enabled: body.enabled }, createdAt });
    return json({ clientTopUps: body.enabled });
  }

  // The PDF set already issued for this pack, from R2 (key recorded on the entitlement row), or null.
  async function redeliverPdf(entId) {
    const own = await store.getEntitlement(entId);
    if (!own?.pdfFile) return null;
    const f = await files.get(own.pdfFile);
    if (!f) return null;
    const name = f.customMetadata?.filename || 'plans.pdf';
    return new Response(f.body, {
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="${String(name).replace(/[^\w.\- ]+/g, '_').slice(0, 80)}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  async function exportFile(request, type) {
    if (!EXPORT_TYPES.includes(type)) throw new HttpError('BAD_REQUEST', `Unknown export type. Use one of: ${EXPORT_TYPES.join(', ')}.`);
    const commercialAcct = await commercial.account(request);
    if (commercialAcct) {
      if (!COMMERCIAL_EXPORT_TYPES.includes(type)) throw new HttpError('NOT_ENTITLED', 'Commercial layouts export the plan set PDF and the DXF.');
      return exportCore(request, type, { ent: null, watermark: commercialAcct.watermark, commercial: commercialAcct, subject: { id: `commercial:${commercialAcct.id}`, kind: 'commercial' } });
    }
    const ent = await authenticate(request, { store, config, now, missing: 'NOT_ENTITLED' });
    return exportCore(request, type, { ent, watermark: false, subject: { id: `pack:${ent.id}`, kind: 'pack' } }); // a Plan Pack (homeowner) export is never watermarked
  }

  // Builder staff and clients (signed in portal session). The free trial watermark is decided here, from the org account state.
  async function portalExportFile(request, url, type) {
    if (!EXPORT_TYPES.includes(type)) throw new HttpError('BAD_REQUEST', `Unknown export type. Use one of: ${EXPORT_TYPES.join(', ')}.`);
    if (!portal) throw new HttpError('PORTAL_NOT_CONFIGURED', 'The builder portal is not available on this server.');
    if (!config.portalEnabled) throw new HttpError('PORTAL_NOT_CONFIGURED', 'The builder portal is not open yet.');
    const ctx = await portal.exportContext(request, url, type);
    return exportCore(request, type, { ent: null, watermark: ctx.watermark, orgId: ctx.org.id, internalTest: ctx.internalTest === true, builder: ctx.builder || null, subject: { id: `portal:${ctx.user.id}`, kind: 'portal' } });
  }

  async function exportCore(request, type, { ent, watermark = false, orgId = null, internalTest = false, builder = null, commercial: commercialAcct = null, subject = null }) {
    // Plan PDFs and DXF files need the current plan set terms on record for this account (409 TERMS_REQUIRED otherwise).
    const acceptedTerms = await terms.requireAccepted(subject, type);
    const body = await readJson(request, config.exportMaxProjectBytes + (type === 'pdf' ? 16_000_000 : 0)); // the PDF body also carries the cover image, the lot's aerial pictures and the 3D renders
    let project;
    try {
      project = migrate(body.project);
    } catch (e) {
      throw new HttpError('BAD_REQUEST', `The project could not be read: ${e.message}`);
    }
    if (JSON.stringify(body.project).length > config.exportMaxProjectBytes) throw new HttpError('PAYLOAD_TOO_LARGE', 'This project is too large to export.');
    const problems = validate(project);
    if (problems.length) throw new HttpError('BAD_REQUEST', 'The project has problems and cannot be exported.', { details: problems.slice(0, 5) });
    if (internalTest && project.titleBlock && typeof project.titleBlock === 'object') {
      // An internal test plan set never carries a builder's branding or title block details.
      for (const k of Object.keys(project.titleBlock)) project.titleBlock[k] = '';
      project.titleBlock.company = 'INTERNAL TEST';
    }
    if (commercialAcct && project.mode !== 'commercial') throw new HttpError('NOT_ENTITLED', 'The commercial access covers commercial layouts only.');
    if (ent && !coversProject(ent, project.id)) throw new HttpError('NOT_ENTITLED', 'This AI design assistant purchase is for a different project.');
    const image = typeof body.image === 'string' && /^data:image\/png;base64,/.test(body.image) && body.image.length < 1_900_000 ? body.image : null;
    const views3d = type === 'pdf' ? cleanViews3d(body.views3d) : null; // the browser draws the 3D renders (WebGL); the server only checks and prints them
    const aerial = type === 'pdf' ? cleanAerials(body.aerial) : null; // the browser holds the lot's aerial picture, the project JSON only its key

    // A per Plan Pack hourly limit. The live rule of ONE PDF plan set per job (a repeat gets the same file back) is only applied when PDF_SET_LIMIT=1.
    const rateKey = commercialAcct ? commercialAcct.rateKey : ent ? ent.id : `org:${orgId}`;
    const hourlyLimit = commercialAcct ? config.commercialExportRatePerHour : config.exportRatePerHour;
    const exportCount = await store.hitRate(`export:${rateKey}`, 3600, now());
    if (exportCount > hourlyLimit) throw new HttpError('RATE_LIMITED', 'Too many exports in the last hour. Please wait a few minutes and try again.', { limitPerHour: hourlyLimit, retryAfter: 300 });
    await commercialAcct?.beforeExport(type); // the trial's optional daily PDF cap
    const pdfGuard = !!ent && type === 'pdf' && config.pdfSetLimit && !!files && typeof store.claimPdfSet === 'function';
    if (pdfGuard) {
      const again = await redeliverPdf(ent.id);
      if (again) return again;
      if (!(await store.claimPdfSet(ent.id))) {
        // A simultaneous first request may still be building the one set: wait briefly for it and hand that file over.
        for (let waited = 0; waited < config.pdfWaitMs; waited += 500) {
          await new Promise((r) => setTimeout(r, 500));
          const late = await redeliverPdf(ent.id);
          if (late) return late;
        }
        throw new HttpError('PDF_LIMIT_REACHED', 'The PDF plan set for this job has already been issued.');
      }
    }
    const giveBack = async () => {
      if (pdfGuard) await store.releasePdfSet(ent.id).catch(() => null);
    };

    // 1 m LiDAR levels in the PDF, else the 5 m levels with the label. After the rate limit and the one-set check, so a refused or repeated request
    // never pays for tile reads. Never throws, about 10 s at most.
    let levels = null;
    if (type === 'pdf') {
      levels = await applyExportLevels(project, { lidarSource: exportLidar, cache: exportLevelsCache, now });
      // Debug for a live test: why the 1 m levels were or were not used (x-gi-levels header and a Worker log line). Never any key or signature.
      console.log(JSON.stringify({ event: 'export_levels', status: levels.status, reason: levels.reason || null, keys: exportLidar.enabled(), ms: levels.ms ?? null, note: levels.note ? String(levels.note).slice(0, 140) : null }));
    }

    let mod;
    try {
      mod = await exporters();
    } catch (e) {
      console.error('export module failed to load', e?.message);
      await giveBack();
      throw new HttpError('EXPORT_UNAVAILABLE', 'Exports are not available right now. Try again later.');
    }
    const exportConfig = {
      disclaimer: config.disclaimer || SITE_CONFIG.disclaimer,
      seller: SITE_CONFIG.seller,
    };
    let file;
    try {
      file = await exportSlot(async () => mod.buildExport(type, project, {
        image,
        aerial,
        ...(views3d ? { views3d } : {}),
        // A builder login's own name and logo go on every sheet (from the org on the server, never from the request).
        ...(builder ? { builder } : {}),
        terms: acceptedTerms,
        watermark: watermark === true,
        ...(internalTest ? { internalTest: true } : {}),
        ...(commercialAcct?.sub === 'trial' && watermark === true ? { watermarkTitle: 'TRIAL, NOT FOR CONSTRUCTION' } : {}),
        config: exportConfig,
        catalogue: await getCatalogue(),
        // The host supplies jsPDF (a literal import here would force every host bundle to include it).
        loadJsPDF: async () => {
          if (!loadJsPDF) throw new Error('No jsPDF loader was given to createApp');
          return loadJsPDF();
        },
      }));
    } catch (e) {
      console.error(JSON.stringify({ event: 'export_failed', type, message: e?.message }));
      await giveBack();
      throw new HttpError('EXPORT_UNAVAILABLE', 'That export could not be built. Try again, or try a different format.');
    }
    if (pdfGuard) {
      try {
        const key = `pdf/${ent.id}.pdf`;
        await files.put(key, file.bytes, { httpMetadata: { contentType: 'application/pdf' }, customMetadata: { filename: file.filename } });
        await store.setPdfFile(ent.id, key);
      } catch (e) {
        console.error(JSON.stringify({ event: 'pdf_store_failed', message: e?.message }));
        await giveBack();
        throw new HttpError('EXPORT_FAILED', 'Could not store the PDF. You have not been charged a set.');
      }
    }
    await commercialAcct?.afterExport(type);
    await store.logEvent({ id: randomId('export'), type: 'export', detail: { eid: commercialAcct ? commercialAcct.id : ent ? ent.id : `org:${orgId}`, type, watermark: watermark === true }, createdAt: iso() });
    return new Response(file.bytes, {
      status: 200,
      headers: {
        'content-type': file.mime,
        'content-disposition': `attachment; filename="${file.filename}"`,
        'content-length': String(file.bytes.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(levels ? { 'x-gi-levels': `${levels.status};reason=${levels.reason || 'none'};keys=${exportLidar.enabled() ? 'set' : 'missing'}${levels.ms != null ? `;ms=${Math.round(levels.ms)}` : ''}`, 'access-control-expose-headers': 'x-gi-levels' } : {}),
        ...(type === 'html' ? { 'content-security-policy': 'sandbox' } : {}),
      },
    });
  }

  // The 1 m LiDAR ground levels for a lot, for a PDF that is built in the browser (the same applyExportLevels the server PDF uses, so both say the same
  // thing). Body { lot }: the lot's terrain grid and origin. Answers the levels and why they are (or are not) 1 m. Rate limited per address.
  async function exportLevelsRoute(request) {
    if ((await store.hitRate(`levels:ip:${clientIp(request)}`, 3600, now())) > 30) throw new HttpError('RATE_LIMITED', 'Too many level requests. Please wait a few minutes.', { retryAfter: 300 });
    const body = await readJson(request, 3_000_000);
    const lot = body?.lot;
    if (!lot || typeof lot !== 'object' || !lot.terrain || !lot.origin) throw new HttpError('BAD_REQUEST', 'The lot terrain and origin are needed.');
    // The box drives requester-pays S3 reads: only a real NSW lot sized box (MGA zones 54 to 56, at most 3 km a side) is read.
    const t = lot.terrain;
    const fin = (v) => typeof v === 'number' && Number.isFinite(v);
    const zone = Number(lot.zone) || (Number(lot.srid) >= 7854 && Number(lot.srid) <= 7856 ? Number(lot.srid) - 7800 : Number(lot.srid) >= 28354 && Number(lot.srid) <= 28356 ? Number(lot.srid) - 28300 : 0);
    if (lot.state !== 'NSW' || !fin(lot.origin.e) || !fin(lot.origin.n) || !Number.isInteger(zone) || zone < 54 || zone > 56
      || !Number.isInteger(t.cols) || !Number.isInteger(t.rows) || t.cols < 2 || t.rows < 2 || !fin(t.cellMm) || t.cellMm < 100 || !fin(t.x0) || !fin(t.y0)
      || !Array.isArray(t.values) || t.values.length !== t.cols * t.rows) throw new HttpError('BAD_REQUEST', 'The lot terrain is not valid.');
    const box = terrainBox(lot);
    if (!box || box.maxE - box.minE > 3000 || box.maxN - box.minN > 3000 || box.minE < 100000 || box.maxE > 900000 || box.minN < 6000000 || box.maxN > 7000000) throw new HttpError('BAD_REQUEST', 'The lot area is too large or outside NSW.');
    const probe = { site: { lot: structuredClone(lot) } };
    const levels = await applyExportLevels(probe, { lidarSource: exportLidar, cache: exportLevelsCache, now });
    const out = probe.site.lot;
    console.log(JSON.stringify({ event: 'export_levels', via: 'browser', status: levels.status, reason: levels.reason || null, keys: exportLidar.enabled(), ms: levels.ms ?? null }));
    return json({ status: levels.status, reason: levels.reason || null, keys: exportLidar.enabled(), ms: levels.ms ?? null, ...(levels.status === 'lidar-1m' ? { terrain: out.terrain, contours: out.contours, floorRL: out.floorRL ?? null } : {}), provenance: out.provenance?.elevation || null });
  }

  async function enquiryJce(request) {
    let body;
    try { body = await readJson(request, 10_000_000); } catch (e) { console.error(JSON.stringify({ event: 'enquiry_failed', code: e?.code || 'ERROR', status: e?.status || 400, message: e?.message, stage: 'body' })); throw e; }
    const tag = { source: typeof body?.source === 'string' ? body.source.slice(0, 20) : '', need: typeof body?.need === 'string' ? body.need.slice(0, 20) : '', surface: /Surface: phone/.test(String(body?.notes || '')) ? 'phone' : 'desktop' };
    try {
      const out = await handleEnquiry({ body, request, store, config, fetchImpl: doFetch, now, clientIp, routeLead: leads ? (a) => leads.routePlansetLead(a) : null });
      console.log(JSON.stringify({ event: 'enquiry_saved', reference: out.reference, emailed: out.emailed, duplicate: !!out.duplicate, ...tag }));
      return json(out);
    } catch (e) {
      // The reason a lead was not taken (or was saved but not emailed) is always in the Worker log. No name or email is logged.
      console.error(JSON.stringify({ event: 'enquiry_failed', code: e?.code || 'ERROR', status: e?.status || 500, message: e?.message, saved: !!e?.extra?.saved, reference: e?.extra?.reference || null, upstreamStatus: e?.extra?.upstreamStatus || null, ...tag }));
      throw e;
    }
  }

  // Router ----------------------------------------------------------------------------------------
  async function route(request, url, ctx = null) {
    const m = /\/api(\/.*)?$/.exec(url.pathname.replace(/\/+$/, '') || '/');
    const path = m?.[1] || '';
    const method = request.method;
    const allow = (...methods) => {
      if (!methods.includes(method)) throw new HttpError('BAD_REQUEST', `Use ${methods.join(' or ')} for this endpoint.`, {}, 405);
    };
    if (path === '/health') return allow('GET'), health();
    if (path === '/checkout') return allow('POST'), checkout(request);
    if (path === '/stripe/webhook') return allow('POST'), webhook(request);
    if (path === '/entitlement') return allow('GET'), entitlementGet(request, url);
    if (path === '/entitlement/restore') return allow('POST'), restore(request);
    // Save and share (live Worker routes, no entitlement needed). Not under /portal/, so they never touch the portal tables.
    if (path === '/projects' || path.startsWith('/projects/')) return projects.handle(request, path);
    // Free user profiles: sign up, saved designs, owner contacts. Not under /portal/, so they never touch the builder tables.
    if (path === '/profile' || path.startsWith('/profile/')) {
      if (!profiles) throw new HttpError('PROFILES_NOT_CONFIGURED', 'Free profiles are not available on this server.');
      return profiles.route(request, url, path);
    }
    if (path === '/credits') return allow('GET'), creditsGet(request, url);
    if (path === '/ai/estimate') return allow('POST'), aiEstimate(request);
    if (path === '/ai/edit') return allow('POST'), aiEdit(request);
    if (path === '/ai/topup') return allow('POST'), aiTopUp(request);
    if (path === '/ai/topup-setting') return allow('POST'), aiTopUpSetting(request);
    if (path.startsWith('/commercial/')) {
      const res = await commercial.route(request, url, path);
      if (res) return res;
    }
    const sub = /^\/site(\/[a-z]+(?:-[a-z]+)?)$/.exec(path);
    if (sub) return site.handle(sub[1], request, url, ctx);
    if (path.startsWith('/terms/')) {
      const res = await terms.route(request, url, path);
      if (res) return res;
    }
    if (path.startsWith('/concierge/')) { // CONCIERGE
      const res = await concierge.route(request, url, path);
      if (res) return res;
    }
    if (path === '/enquiry/jce') return allow('POST'), enquiryJce(request);
    const pexp = /^\/portal\/export\/([a-z0-9]+)$/.exec(path);
    if (pexp) return allow('POST'), portalExportFile(request, url, pexp[1]);
    if (path.startsWith('/widget/') || path.startsWith('/order/') || /^\/portal\/(widget|leads|webhook|site-costs|admin\/engineering-orders)/.test(path)) {
      let res = null;
      try { res = (leads && (await leads.route(request, url, path, ctx))) || (orders && (await orders.route(request, url, path))); } catch (e) {
        // Migration 0025 not run yet: say so plainly instead of a generic server error.
        if (!(e instanceof HttpError) && /no such table/i.test(String(e?.message))) throw new HttpError('PORTAL_NOT_CONFIGURED', 'This feature needs the 0025 database update.');
        throw e;
      }
      if (res) return res;
      if (!leads) throw new HttpError('PORTAL_NOT_CONFIGURED', 'This feature is not available on this server.');
    }
    if (path.startsWith('/portal/') || path === '/billing/run-month') {
      if (!portal) throw new HttpError('PORTAL_NOT_CONFIGURED', 'The builder portal is not available on this server.');
      return portal.route(request, url, path);
    }
    if (path === '/export-levels') return allow('POST'), exportLevelsRoute(request);
    const exp = /^\/export\/([a-z0-9]+)$/.exec(path);
    if (exp) return allow('POST'), exportFile(request, exp[1]);
    throw new HttpError('NOT_FOUND', 'No such endpoint.');
  }

  async function handle(request, ctx = null) {
    const cors = corsHeaders(request, config);
    try {
      if (request.method === 'OPTIONS') return withSecurityHeaders(new Response(null, { status: 204, headers: cors }));
      const res = await route(request, new URL(request.url), ctx);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return withSecurityHeaders(res);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e, cors);
      console.error(JSON.stringify({ event: 'unhandled_error', path: (() => { try { return new URL(request.url).pathname; } catch { return ''; } })(), message: e?.message, stack: e?.stack?.split('\n').slice(0, 6) }));
      console.error(e?.stack || e);
      return errorResponse(new HttpError('INTERNAL_ERROR', 'Something went wrong on the server. Try again.'), cors);
    }
  }

  // L7: housekeeping. rate_limits and auth_failures only ever grew; the cron (and a 1 in 100 chance on write, store.hitRate) removes expired rows.
  // L6: anonymised consent records are kept CONSENT_ARCHIVE_YEARS after a profile is deleted, then removed.
  async function housekeeping() {
    const nowMs = now();
    for (let i = 0; i < 20; i++) { // each purge is bounded (a batch per call); the cron clears a backlog by repeating
      await store.purgeRateLimits?.(nowMs)?.catch?.(() => null);
      await pstore?.purgeAuthFailures?.(nowMs)?.catch?.(() => null);
    }
    await leads?.retryAllDue?.()?.catch?.(() => null); // webhook deliveries that are due for another try, every builder, capped per run
    await leads?.purgeOld?.()?.catch?.(() => null); // retention: delivery logs 90 days, leads and order requests 24 months (docs/WIDGET_LEADS.md, privacy page)
    await profstore?.purgeConsentArchive?.(iso(nowMs - config.consentArchiveYears * 365.25 * 86400000))?.catch?.(() => null);
  }

  return { fetch: handle, handle, config, portal, profiles, concierge, scheduled: async () => {
      await housekeeping();
      await commercial.sweepProjects()?.catch?.(() => null); // trial saved projects older than the keep period
      return portal ? portal.scheduled() : null;
    },
  };
}

export default createApp;
