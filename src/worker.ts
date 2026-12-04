interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: Record<string, unknown> }>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

interface Fetcher {
  fetch(request: Request | string): Promise<Response>;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  QR_ADMIN_PASSWORD?: string;
  EMAIL?: {
    send(message: {
      from: string | { email: string; name?: string };
      to: string | string[];
      subject: string;
      html?: string;
      text?: string;
    }): Promise<unknown>;
  };
}

interface QrCodeRow {
  id: string;
  slug: string;
  label: string;
  project: string;
  promotion: string;
  target_url: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  fg_color: string;
  bg_color: string;
  is_active: number;
  scan_count: number;
  last_scanned_at: string | null;
  created_at: string;
  updated_at: string;
}

let schemaInitialized = false;

async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaInitialized) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS qr_codes (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        label TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT 'General',
        promotion TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL,
        utm_source TEXT NOT NULL DEFAULT 'qr',
        utm_medium TEXT NOT NULL DEFAULT 'print',
        utm_campaign TEXT NOT NULL DEFAULT '',
        fg_color TEXT NOT NULL DEFAULT '#040914',
        bg_color TEXT NOT NULL DEFAULT '#ffffff',
        is_active INTEGER NOT NULL DEFAULT 1,
        scan_count INTEGER NOT NULL DEFAULT 0,
        last_scanned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS qr_scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        qr_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        scanned_at TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'Unknown',
        region TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT 'unknown',
        os TEXT NOT NULL DEFAULT 'Unknown',
        browser TEXT NOT NULL DEFAULT 'Unknown',
        referer TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (qr_id) REFERENCES qr_codes(id) ON DELETE CASCADE
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS newsletter_subscribers (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        source_page TEXT NOT NULL DEFAULT '/',
        status TEXT NOT NULL DEFAULT 'active',
        subscribed_at TEXT NOT NULL,
        unsubscribed_at TEXT
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS newsletter_campaigns (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        preheader TEXT NOT NULL DEFAULT '',
        heading TEXT NOT NULL DEFAULT '',
        body_html TEXT NOT NULL,
        cta_text TEXT NOT NULL DEFAULT '',
        cta_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        sent_count INTEGER NOT NULL DEFAULT 0,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_qr_codes_slug ON qr_codes(slug)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_qr_codes_project ON qr_codes(project)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_qr_scans_qr_id ON qr_scans(qr_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_qr_scans_scanned_at ON qr_scans(scanned_at)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_newsletter_email ON newsletter_subscribers(email)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_newsletter_status ON newsletter_subscribers(status)`),
  ]);
  schemaInitialized = true;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.QR_ADMIN_PASSWORD || 'Urbnized2014!';
  const headerPass = request.headers.get('X-Admin-Passcode') || '';
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const provided = headerPass || bearer;
  if (!provided || provided.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return mismatch === 0;
}

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function buildDestinationUrl(row: QrCodeRow, origin: string): string {
  const rawTarget = row.target_url.trim() || '/';
  const dest = rawTarget.startsWith('http://') || rawTarget.startsWith('https://')
    ? new URL(rawTarget)
    : new URL(rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`, origin);

  if (row.utm_source && !dest.searchParams.has('utm_source')) {
    dest.searchParams.set('utm_source', row.utm_source);
  }
  if (row.utm_medium && !dest.searchParams.has('utm_medium')) {
    dest.searchParams.set('utm_medium', row.utm_medium);
  }
  if (row.utm_campaign && !dest.searchParams.has('utm_campaign')) {
    dest.searchParams.set('utm_campaign', row.utm_campaign);
  }
  return dest.toString();
}

function parseUserAgent(ua: string): { device_type: string; os: string; browser: string } {
  const lower = ua.toLowerCase();
  let device_type = 'desktop';
  if (/bot|crawl|spider|slurp|preview|headless/i.test(lower)) {
    device_type = 'bot';
  } else if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(lower)) {
    device_type = 'tablet';
  } else if (/mobile|iphone|ipod|android.*mobile|windows phone|blackberry/i.test(lower)) {
    device_type = 'mobile';
  }

  let os = 'Other';
  if (/iphone|ipad|ipod/i.test(lower)) os = 'iOS';
  else if (/android/i.test(lower)) os = 'Android';
  else if (/windows/i.test(lower)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(lower)) os = 'macOS';
  else if (/linux/i.test(lower)) os = 'Linux';

  let browser = 'Other';
  if (/edg\//i.test(lower)) browser = 'Edge';
  else if (/crios|chrome/i.test(lower) && !/edg/i.test(lower)) browser = 'Chrome';
  else if (/fxios|firefox/i.test(lower)) browser = 'Firefox';
  else if (/safari/i.test(lower) && !/chrome|crios|android/i.test(lower)) browser = 'Safari';

  return { device_type, os, browser };
}

async function handleQrRedirect(request: Request, env: Env, ctx: ExecutionContext, slug: string): Promise<Response> {
  const url = new URL(request.url);
  await ensureSchema(env.DB);

  const row = await env.DB.prepare('SELECT * FROM qr_codes WHERE slug = ? LIMIT 1')
    .bind(slug)
    .first<QrCodeRow>();

  if (!row || row.is_active !== 1) {
    return Response.redirect(new URL('/', url.origin).toString(), 302);
  }

  const destination = buildDestinationUrl(row, url.origin);
  const now = new Date().toISOString();
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf || {};
  const country = typeof cf.country === 'string' ? cf.country : 'Unknown';
  const region = typeof cf.region === 'string' ? cf.region : '';
  const city = typeof cf.city === 'string' ? cf.city : '';
  const ua = request.headers.get('User-Agent') || '';
  const { device_type, os, browser } = parseUserAgent(ua);
  const referer = request.headers.get('Referer') || '';

  ctx.waitUntil(
    env.DB.batch([
      env.DB.prepare(
        'UPDATE qr_codes SET scan_count = scan_count + 1, last_scanned_at = ?, updated_at = ? WHERE id = ?'
      ).bind(now, now, row.id),
      env.DB.prepare(
        `INSERT INTO qr_scans (qr_id, slug, scanned_at, country, region, city, device_type, os, browser, referer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(row.id, row.slug, now, country, region, city, device_type, os, browser, referer),
    ])
  );

  return new Response(null, {
    status: 302,
    headers: {
      Location: destination,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 500);
  }

  await ensureSchema(env.DB);

  if (path === '/api/qr/auth' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { passcode?: string };
    const expected = env.QR_ADMIN_PASSWORD || 'Urbnized2014!';
    if (body.passcode && body.passcode === expected) {
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ ok: false, error: 'Invalid passcode' }, 401);
  }

  if (!isAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  if (path === '/api/qr/list' && request.method === 'GET') {
    const { results: codes } = await env.DB.prepare(
      'SELECT * FROM qr_codes ORDER BY created_at DESC'
    ).all<QrCodeRow>();

    const since14Days = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();

    const { results: dailyScans } = await env.DB.prepare(
      `SELECT substr(scanned_at, 1, 10) AS day, COUNT(*) AS count
       FROM qr_scans
       WHERE scanned_at >= ?
       GROUP BY day
       ORDER BY day ASC`
    ).bind(since14Days).all<{ day: string; count: number }>();

    const { results: deviceBreakdown } = await env.DB.prepare(
      `SELECT device_type, COUNT(*) AS count
       FROM qr_scans
       GROUP BY device_type
       ORDER BY count DESC`
    ).all<{ device_type: string; count: number }>();

    const { results: topLocations } = await env.DB.prepare(
      `SELECT CASE WHEN city != '' THEN city || ', ' || COALESCE(NULLIF(region, ''), country) ELSE country END AS location,
              COUNT(*) AS count
       FROM qr_scans
       GROUP BY location
       ORDER BY count DESC
       LIMIT 8`
    ).all<{ location: string; count: number }>();

    const { results: recentScans } = await env.DB.prepare(
      `SELECT s.slug, s.scanned_at, s.country, s.region, s.city, s.device_type, s.os, s.browser, c.label, c.project
       FROM qr_scans s
       LEFT JOIN qr_codes c ON c.id = s.qr_id
       ORDER BY s.scanned_at DESC
       LIMIT 20`
    ).all();

    return jsonResponse({
      codes,
      analytics: {
        dailyScans,
        deviceBreakdown,
        topLocations,
        recentScans,
      },
    });
  }

  if (path === '/api/qr/analytics' && request.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!id) return jsonResponse({ error: 'Missing id' }, 400);

    const since14Days = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();

    const { results: dailyScans } = await env.DB.prepare(
      `SELECT substr(scanned_at, 1, 10) AS day, COUNT(*) AS count
       FROM qr_scans
       WHERE qr_id = ? AND scanned_at >= ?
       GROUP BY day
       ORDER BY day ASC`
    ).bind(id, since14Days).all<{ day: string; count: number }>();

    const { results: deviceBreakdown } = await env.DB.prepare(
      `SELECT device_type, COUNT(*) AS count
       FROM qr_scans
       WHERE qr_id = ?
       GROUP BY device_type
       ORDER BY count DESC`
    ).bind(id).all();

    const { results: topLocations } = await env.DB.prepare(
      `SELECT CASE WHEN city != '' THEN city || ', ' || COALESCE(NULLIF(region, ''), country) ELSE country END AS location,
              COUNT(*) AS count
       FROM qr_scans
       WHERE qr_id = ?
       GROUP BY location
       ORDER BY count DESC
       LIMIT 6`
    ).bind(id).all();

    const { results: recentScans } = await env.DB.prepare(
      `SELECT scanned_at, country, region, city, device_type, os, browser
       FROM qr_scans
       WHERE qr_id = ?
       ORDER BY scanned_at DESC
       LIMIT 15`
    ).bind(id).all();

    return jsonResponse({ dailyScans, deviceBreakdown, topLocations, recentScans });
  }

  if (path === '/api/qr/create' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Partial<QrCodeRow>;
    const label = (body.label || '').trim();
    const target_url = (body.target_url || '/').trim();
    if (!label) return jsonResponse({ error: 'Label is required' }, 400);

    let slug = sanitizeSlug(body.slug || label);
    if (!slug) slug = `qr-${Math.random().toString(36).slice(2, 8)}`;

    const existing = await env.DB.prepare('SELECT id FROM qr_codes WHERE slug = ? LIMIT 1')
      .bind(slug)
      .first();
    if (existing) {
      slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO qr_codes (
        id, slug, label, project, promotion, target_url,
        utm_source, utm_medium, utm_campaign, fg_color, bg_color,
        is_active, scan_count, last_scanned_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?, ?)`
    )
      .bind(
        id,
        slug,
        label,
        (body.project || 'General').trim() || 'General',
        (body.promotion || '').trim(),
        target_url,
        (body.utm_source ?? 'qr').trim(),
        (body.utm_medium ?? 'print').trim(),
        (body.utm_campaign || '').trim(),
        body.fg_color || '#040914',
        body.bg_color || '#ffffff',
        now,
        now
      )
      .run();

    const created = await env.DB.prepare('SELECT * FROM qr_codes WHERE id = ?').bind(id).first<QrCodeRow>();
    return jsonResponse({ code: created }, 201);
  }

  if (path === '/api/qr/update' && request.method === 'PATCH') {
    const body = (await request.json().catch(() => ({}))) as Partial<QrCodeRow>;
    if (!body.id) return jsonResponse({ error: 'Missing id' }, 400);

    const existing = await env.DB.prepare('SELECT * FROM qr_codes WHERE id = ? LIMIT 1')
      .bind(body.id)
      .first<QrCodeRow>();
    if (!existing) return jsonResponse({ error: 'QR code not found' }, 404);

    const now = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE qr_codes
       SET label = ?, project = ?, promotion = ?, target_url = ?,
           utm_source = ?, utm_medium = ?, utm_campaign = ?,
           fg_color = ?, bg_color = ?, is_active = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        (body.label ?? existing.label).trim(),
        (body.project ?? existing.project).trim() || 'General',
        (body.promotion ?? existing.promotion).trim(),
        (body.target_url ?? existing.target_url).trim(),
        (body.utm_source ?? existing.utm_source).trim(),
        (body.utm_medium ?? existing.utm_medium).trim(),
        (body.utm_campaign ?? existing.utm_campaign).trim(),
        body.fg_color ?? existing.fg_color,
        body.bg_color ?? existing.bg_color,
        typeof body.is_active === 'number' ? body.is_active : existing.is_active,
        now,
        body.id
      )
      .run();

    const updated = await env.DB.prepare('SELECT * FROM qr_codes WHERE id = ?').bind(body.id).first<QrCodeRow>();
    return jsonResponse({ code: updated });
  }

  if (path === '/api/qr/delete' && request.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    if (!id) return jsonResponse({ error: 'Missing id' }, 400);

    await env.DB.prepare('DELETE FROM qr_scans WHERE qr_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM qr_codes WHERE id = ?').bind(id).run();
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

function buildNewsletterEmailHtml(
  campaign: {
    subject: string;
    preheader: string;
    heading: string;
    body_html: string;
    cta_text: string;
    cta_url: string;
  },
  origin: string,
  recipientEmail: string
): string {
  const unsubUrl = `${origin}/api/newsletter/unsubscribe?email=${encodeURIComponent(recipientEmail)}`;
  const safeBody = campaign.body_html
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;color:#cbd5e1;font-size:16px;line-height:1.6;">${p.replace(/\n/g, '<br/>')}</p>`)
    .join('');

  const ctaBlock =
    campaign.cta_text && campaign.cta_url
      ? `<div style="margin:24px 0 8px;">
          <a href="${campaign.cta_url}" style="display:inline-block;background:#0BB55C;color:#040914;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:15px;">${campaign.cta_text}</a>
        </div>`
      : '';

  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#040914;font-family:Inter,Arial,sans-serif;color:#f8fafc;">
  <div style="max-width:600px;margin:0 auto;background:#0d1527;border:1px solid rgba(255,255,255,0.08);border-radius:16px;overflow:hidden;">
    <div style="padding:24px 28px;border-bottom:1px solid rgba(255,255,255,0.08);">
      <span style="font-size:22px;font-weight:800;color:#0BB55C;">928<span style="color:#f8fafc;">TECH</span></span>
      <span style="float:right;font-size:12px;color:#94a3b8;padding-top:6px;">Arizona Web &amp; Tech Insights</span>
    </div>
    <div style="padding:28px;">
      ${campaign.heading ? `<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;color:#ffffff;">${campaign.heading}</h1>` : ''}
      ${safeBody}
      ${ctaBlock}
    </div>
    <div style="padding:18px 28px;background:#060b17;border-top:1px solid rgba(255,255,255,0.06);font-size:12px;color:#64748b;text-align:center;">
      <p style="margin:0 0 6px;">928Tech LLC • Fort Mohave, Arizona • (928) 458-8121</p>
      <a href="${unsubUrl}" style="color:#94a3b8;text-decoration:underline;">Unsubscribe from future emails</a>
    </div>
  </div>
</body>
</html>`;
}

async function handleNewsletterApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 500);
  }

  await ensureSchema(env.DB);

  // Public subscribe endpoint
  if (path === '/api/newsletter/subscribe' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { email?: string; source_page?: string };
    const email = (body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
    }

    const now = new Date().toISOString();
    const existing = await env.DB.prepare(
      'SELECT id, status FROM newsletter_subscribers WHERE email = ? LIMIT 1'
    ).bind(email).first<{ id: string; status: string }>();

    if (existing) {
      if (existing.status === 'active') {
        return jsonResponse({ ok: true, alreadySubscribed: true });
      }
      await env.DB.prepare(
        "UPDATE newsletter_subscribers SET status = 'active', subscribed_at = ?, unsubscribed_at = NULL WHERE id = ?"
      ).bind(now, existing.id).run();
      return jsonResponse({ ok: true, resubscribed: true });
    }

    await env.DB.prepare(
      `INSERT INTO newsletter_subscribers (id, email, source_page, status, subscribed_at)
       VALUES (?, ?, ?, 'active', ?)`
    ).bind(crypto.randomUUID(), email, (body.source_page || '/').slice(0, 120), now).run();

    return jsonResponse({ ok: true }, 201);
  }

  // Public one-click unsubscribe endpoint
  if (path === '/api/newsletter/unsubscribe' && request.method === 'GET') {
    const email = (url.searchParams.get('email') || '').trim().toLowerCase();
    if (email) {
      await env.DB.prepare(
        "UPDATE newsletter_subscribers SET status = 'unsubscribed', unsubscribed_at = ? WHERE email = ?"
      ).bind(new Date().toISOString(), email).run();
    }
    return new Response(
      '<html><body style="font-family:sans-serif;background:#040914;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;max-width:420px;padding:24px;"><h2>You have been unsubscribed</h2><p style="color:#94a3b8;">You will no longer receive newsletter emails from 928Tech.</p><a href="/" style="color:#0BB55C;">Return to 928Tech</a></div></body></html>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }

  // All other routes require admin auth
  if (!isAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  if (path === '/api/newsletter/list' && request.method === 'GET') {
    const { results: subscribers } = await env.DB.prepare(
      'SELECT * FROM newsletter_subscribers ORDER BY subscribed_at DESC'
    ).all();
    const { results: campaigns } = await env.DB.prepare(
      'SELECT * FROM newsletter_campaigns ORDER BY updated_at DESC'
    ).all();
    return jsonResponse({ subscribers, campaigns });
  }

  if (path === '/api/newsletter/add' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { email?: string };
    const email = (body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: 'Valid email is required.' }, 400);
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO newsletter_subscribers (id, email, source_page, status, subscribed_at)
       VALUES (?, ?, 'admin-manual', 'active', ?)
       ON CONFLICT(email) DO UPDATE SET status = 'active', unsubscribed_at = NULL`
    ).bind(crypto.randomUUID(), email, now).run();
    return jsonResponse({ ok: true }, 201);
  }

  if (path === '/api/newsletter/toggle' && request.method === 'PATCH') {
    const body = (await request.json().catch(() => ({}))) as { id?: string; status?: string };
    if (!body.id) return jsonResponse({ error: 'Missing id' }, 400);
    const nextStatus = body.status === 'unsubscribed' ? 'unsubscribed' : 'active';
    const unsubAt = nextStatus === 'unsubscribed' ? new Date().toISOString() : null;
    await env.DB.prepare(
      'UPDATE newsletter_subscribers SET status = ?, unsubscribed_at = ? WHERE id = ?'
    ).bind(nextStatus, unsubAt, body.id).run();
    return jsonResponse({ ok: true });
  }

  if (path === '/api/newsletter/delete' && request.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    if (!id) return jsonResponse({ error: 'Missing id' }, 400);
    await env.DB.prepare('DELETE FROM newsletter_subscribers WHERE id = ?').bind(id).run();
    return jsonResponse({ ok: true });
  }

  if (path === '/api/newsletter/export' && request.method === 'GET') {
    const { results } = await env.DB.prepare(
      'SELECT email, status, source_page, subscribed_at FROM newsletter_subscribers ORDER BY subscribed_at DESC'
    ).all<{ email: string; status: string; source_page: string; subscribed_at: string }>();
    const csv = ['email,status,source_page,subscribed_at']
      .concat(results.map((r) => `"${r.email}","${r.status}","${r.source_page}","${r.subscribed_at}"`))
      .join('\n');
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="928tech-subscribers.csv"',
      },
    });
  }

  if (path === '/api/newsletter/campaigns/save' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      id?: string;
      subject?: string;
      preheader?: string;
      heading?: string;
      body_html?: string;
      cta_text?: string;
      cta_url?: string;
    };
    const subject = (body.subject || '').trim();
    const bodyHtml = (body.body_html || '').trim();
    if (!subject || !bodyHtml) {
      return jsonResponse({ error: 'Subject and message body are required.' }, 400);
    }

    const now = new Date().toISOString();
    if (body.id) {
      await env.DB.prepare(
        `UPDATE newsletter_campaigns
         SET subject = ?, preheader = ?, heading = ?, body_html = ?, cta_text = ?, cta_url = ?, updated_at = ?
         WHERE id = ?`
      ).bind(
        subject,
        (body.preheader || '').trim(),
        (body.heading || '').trim(),
        bodyHtml,
        (body.cta_text || '').trim(),
        (body.cta_url || '').trim(),
        now,
        body.id
      ).run();
      return jsonResponse({ ok: true, id: body.id });
    }

    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO newsletter_campaigns (id, subject, preheader, heading, body_html, cta_text, cta_url, status, sent_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?)`
    ).bind(
      id,
      subject,
      (body.preheader || '').trim(),
      (body.heading || '').trim(),
      bodyHtml,
      (body.cta_text || '').trim(),
      (body.cta_url || '').trim(),
      now,
      now
    ).run();
    return jsonResponse({ ok: true, id }, 201);
  }

  if (path === '/api/newsletter/campaigns/delete' && request.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    if (!id) return jsonResponse({ error: 'Missing id' }, 400);
    await env.DB.prepare('DELETE FROM newsletter_campaigns WHERE id = ?').bind(id).run();
    return jsonResponse({ ok: true });
  }

  if (path === '/api/newsletter/campaigns/send' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      id?: string;
      testEmail?: string;
    };
    if (!body.id) return jsonResponse({ error: 'Save the campaign draft first.' }, 400);

    const campaign = await env.DB.prepare(
      'SELECT * FROM newsletter_campaigns WHERE id = ? LIMIT 1'
    ).bind(body.id).first<{
      id: string;
      subject: string;
      preheader: string;
      heading: string;
      body_html: string;
      cta_text: string;
      cta_url: string;
    }>();
    if (!campaign) return jsonResponse({ error: 'Campaign not found.' }, 404);

    if (!env.EMAIL) {
      return jsonResponse({
        error: 'Cloudflare Email Sending binding (EMAIL) is not configured in wrangler.jsonc yet. You can still copy or download the HTML newsletter below!',
        needsEmailBinding: true,
      }, 400);
    }

    const recipients: string[] = [];
    if (body.testEmail) {
      recipients.push(body.testEmail.trim().toLowerCase());
    } else {
      const { results } = await env.DB.prepare(
        "SELECT email FROM newsletter_subscribers WHERE status = 'active'"
      ).all<{ email: string }>();
      for (const r of results) recipients.push(r.email);
    }

    if (!recipients.length) {
      return jsonResponse({ error: 'No active subscribers to send to.' }, 400);
    }

    let sent = 0;
    for (const email of recipients) {
      const html = buildNewsletterEmailHtml(campaign, url.origin, email);
      await env.EMAIL.send({
        from: { email: 'newsletter@928tech.com', name: '928Tech' },
        to: email,
        subject: campaign.subject,
        html,
        text: `${campaign.heading ? campaign.heading + '\n\n' : ''}${campaign.body_html}${campaign.cta_url ? '\n\n' + campaign.cta_text + ': ' + campaign.cta_url : ''}`,
      });
      sent++;
    }

    if (!body.testEmail) {
      const now = new Date().toISOString();
      await env.DB.prepare(
        "UPDATE newsletter_campaigns SET status = 'sent', sent_count = ?, sent_at = ?, updated_at = ? WHERE id = ?"
      ).bind(sent, now, now, campaign.id).run();
    }

    return jsonResponse({ ok: true, sent });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/q/')) {
      const slug = decodeURIComponent(url.pathname.slice(3)).replace(/\/+$/, '');
      if (slug) {
        return handleQrRedirect(request, env, ctx, slug);
      }
    }

    if (url.pathname.startsWith('/api/qr/')) {
      return handleApi(request, env);
    }

    if (url.pathname.startsWith('/api/newsletter/')) {
      return handleNewsletterApi(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
