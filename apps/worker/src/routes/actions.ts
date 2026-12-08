import type { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { draftSummary } from '../lib/ai';
import { apiError } from '../lib/errors';
import { serviceAccountToken } from '../lib/google';
import { requireRole } from '../lib/rbac';
import { audit, ensureWorkspace } from './auth';

// Action engine, compact version (docs/10 §2): the browser runs an action's steps; every change is saved here, shared
// with the team, mirrored to the Actions tab of the Workspace Sheet, and each generated file is saved to the Drive
// Outbox folder with a link back on the action. Optional Slack post when a webhook is set (docs/10 §6).

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true';
const ACTIONS_TAB = 'Actions';
const OUTBOX_TAB = 'Outbox';
const HEADER = [
  'action_id',
  'created_at',
  'screen',
  'type',
  'title',
  'owner',
  'status',
  'expected_inr',
  'expected_per',
  'measured_inr',
  'readout_date',
  'output_file',
  'notes',
];

interface Output {
  kind: 'download' | 'link';
  label: string;
  filename?: string;
  mime?: string;
  content?: string;
  url?: string;
  /** Set on a download once it is saved to the Outbox. */
  saved?: boolean;
}
interface ActionBody {
  id: string;
  suggestion_id?: string;
  type: string;
  title: string;
  screen: string;
  owner: string;
  status: string;
  executor: string;
  expected_label?: string;
  readout_date?: string;
  outputs?: Output[];
  created_at: string;
  [k: string]: unknown;
}

const DONE = new Set(['waiting_on_user', 'done', 'measuring', 'result']);
/** Draft actions get a summary written by Workers AI from the document's facts (docs/08 §11.3). */
const DRAFTS = new Set(['brief', 'qa_hold', 'listing_update', 'reply_drafts', 'packaging_request', 'nykaa_request']);

async function google(env: Env, fetcher: typeof fetch) {
  if (!env.GOOGLE_SA_JSON) return null;
  const token = await serviceAccountToken(env.GOOGLE_SA_JSON, { kv: env.KV, fetcher }).catch(() => null);
  if (!token) return null;
  const ws = await env.DB.prepare('SELECT sheet_id, outbox_folder_id FROM workspaces WHERE id = ?')
    .bind(env.WORKSPACE_ID)
    .first<{ sheet_id: string | null; outbox_folder_id: string | null }>();
  return { token, sheet: ws?.sheet_id ?? null, outbox: ws?.outbox_folder_id ?? null };
}

/** Writes the action's row on the Actions tab: updates its row if the ID is there, else appends. */
async function mirrorToSheet(g: { token: string; sheet: string }, a: ActionBody, file: string, f: typeof fetch) {
  const auth = { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' };
  const got = await f(`${SHEETS}/${g.sheet}/values/${ACTIONS_TAB}!A:A`, { headers: auth });
  if (!got.ok) return false;
  const ids = ((await got.json()) as { values?: string[][] }).values ?? [];
  const row = [
    a.id,
    a.created_at,
    a.screen,
    a.type,
    a.title,
    a.owner,
    a.status,
    '',
    '',
    '',
    a.readout_date ?? '',
    file,
    a.expected_label ?? '',
  ];
  if (!ids.length) {
    await f(`${SHEETS}/${g.sheet}/values/${ACTIONS_TAB}!A1:append?valueInputOption=RAW`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ values: [HEADER] }),
    });
  }
  const at = ids.findIndex((r) => r[0] === a.id);
  const res =
    at >= 0
      ? await f(`${SHEETS}/${g.sheet}/values/${ACTIONS_TAB}!A${at + 1}:M${at + 1}?valueInputOption=RAW`, {
          method: 'PUT',
          headers: auth,
          body: JSON.stringify({ values: [row] }),
        })
      : await f(`${SHEETS}/${g.sheet}/values/${ACTIONS_TAB}!A1:append?valueInputOption=RAW`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ values: [row] }),
        });
  return res.ok;
}

/** Saves one generated file to the Outbox folder and returns its Drive link. */
async function saveToOutbox(g: { token: string; outbox: string }, o: Output, f: typeof fetch) {
  const boundary = `drishti${crypto.randomUUID()}`;
  const meta = JSON.stringify({ name: o.filename ?? 'drishti.txt', parents: [g.outbox] });
  const body =
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\ncontent-type: ${o.mime ?? 'text/plain'}\r\n\r\n${o.content ?? ''}\r\n--${boundary}--`;
  const res = await f(`${UPLOAD}&fields=id,webViewLink`, {
    method: 'POST',
    headers: { authorization: `Bearer ${g.token}`, 'content-type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) return null;
  return ((await res.json()) as { webViewLink?: string }).webViewLink ?? null;
}

/**
 * Saves a generated file as a row on the Workspace Sheet's Outbox tab and returns a link to that tab. Google gives
 * service accounts no Drive storage, so on a personal (free) Google account they cannot create files in the Outbox
 * folder; the Sheet belongs to the person, so writing to it always works.
 */
async function saveToSheetOutbox(
  g: { token: string; sheet: string },
  a: { id: string; title: string },
  o: Output,
  f: typeof fetch,
) {
  const auth = { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' };
  const meta = await f(`${SHEETS}/${g.sheet}?fields=sheets.properties(sheetId,title)`, { headers: auth });
  if (!meta.ok) return null;
  const tabs = ((await meta.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] }).sheets ?? [];
  let gid = tabs.find((s) => s.properties.title === OUTBOX_TAB)?.properties.sheetId;
  if (gid === undefined) {
    const add = await f(`${SHEETS}/${g.sheet}:batchUpdate`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: OUTBOX_TAB } } }] }),
    });
    if (!add.ok) return null;
    gid = ((await add.json()) as { replies?: { addSheet?: { properties?: { sheetId?: number } } }[] }).replies?.[0]
      ?.addSheet?.properties?.sheetId;
    await f(`${SHEETS}/${g.sheet}/values/${OUTBOX_TAB}!A1:append?valueInputOption=RAW`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ values: [['saved_at', 'action_id', 'action', 'file', 'content']] }),
    });
  }
  // A cell holds at most 50,000 characters.
  const row = [new Date().toISOString(), a.id, a.title, o.filename ?? o.label, (o.content ?? '').slice(0, 45_000)];
  const res = await f(`${SHEETS}/${g.sheet}/values/${OUTBOX_TAB}!A1:append?valueInputOption=RAW`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ values: [row] }),
  });
  return res.ok ? `https://docs.google.com/spreadsheets/d/${g.sheet}/edit#gid=${gid ?? 0}` : null;
}

export function actionRoutes(app: Hono<AppEnv>, fetcher: () => typeof fetch = () => fetch) {
  app.get('/api/actions', requireRole('view'), async (c) => {
    const rows = await c.env.DB.prepare(
      'SELECT params_json FROM actions WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200',
    )
      .bind(c.env.WORKSPACE_ID)
      .all<{ params_json: string }>();
    return c.json({ items: rows.results.map((r) => JSON.parse(r.params_json) as ActionBody) });
  });

  /** Saves the action as the browser has it now; mirrors it to the Sheet and saves new files to the Outbox. */
  app.put('/api/actions/:id', requireRole('run_actions'), async (c) => {
    const a = await c.req.json<ActionBody>().catch(() => null);
    if (!a || a.id !== c.req.param('id') || !a.type || !a.title || !a.status)
      return apiError(c, 400, 'VALIDATION_FAILED', { fields: 'action' });
    await ensureWorkspace(c.env);
    const user = c.get('user');
    const f = fetcher();
    const prev = await c.env.DB.prepare('SELECT status FROM actions WHERE id = ? AND workspace_id = ?')
      .bind(a.id, c.env.WORKSPACE_ID)
      .first<{ status: string }>();

    // Files are saved to the Outbox once, when the action produces them.
    const g = DONE.has(a.status) ? await google(c.env, f) : null;
    const added: Output[] = [];
    let changed = false;
    if (g && (g.outbox || g.sheet))
      for (const o of a.outputs ?? [])
        if (o.kind === 'download' && !o.saved) {
          if (DRAFTS.has(a.type) && o.mime === 'text/markdown' && o.content) {
            const summary = await draftSummary(c.env, o.content);
            // After the title line: the AI summary, labelled as such.
            if (summary)
              o.content = o.content.replace(
                '\n',
                `\n\n## Summary\n\n${summary}\n\n_Drafted by AI from the facts below; every number comes from Drishti's data._\n`,
              );
          }
          // Drive Outbox first (works when the folder is on a shared drive); else the Sheet's Outbox tab.
          const drive = g.outbox ? await saveToOutbox({ token: g.token, outbox: g.outbox }, o, f) : null;
          const sheet = drive || !g.sheet ? null : await saveToSheetOutbox({ token: g.token, sheet: g.sheet }, a, o, f);
          o.saved = true;
          changed = true;
          if (drive)
            added.push({ kind: 'link', label: `Open ${o.filename ?? o.label} in Drive`, url: drive, saved: true });
          else if (sheet)
            added.push({
              kind: 'link',
              label: `Open ${o.filename ?? o.label} in your Sheet (Outbox tab)`,
              url: sheet,
              saved: true,
            });
        }
    if (added.length) a.outputs = [...(a.outputs ?? []), ...added];

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO actions (id, workspace_id, suggestion_id, type, executor, screen, title, params_json, created_by, status, expected_label, readout_date, outputs_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, params_json = excluded.params_json, readout_date = excluded.readout_date, outputs_json = excluded.outputs_json, updated_at = excluded.updated_at`,
    )
      .bind(
        a.id,
        c.env.WORKSPACE_ID,
        a.suggestion_id ?? null,
        a.type,
        ['inline', 'job', 'handoff'].includes(a.executor) ? a.executor : 'inline',
        a.screen,
        a.title,
        JSON.stringify(a),
        user.email,
        a.status,
        a.expected_label ?? null,
        a.readout_date ?? null,
        JSON.stringify(a.outputs ?? []),
        a.created_at,
        now,
      )
      .run();

    // The Sheet row changes only when the status does (a running action ticks steps every second).
    let mirrored = false;
    if (prev?.status !== a.status) {
      const gs = g ?? (await google(c.env, f));
      if (gs?.sheet) {
        const file = added[0]?.url ?? '';
        mirrored = await mirrorToSheet({ token: gs.token, sheet: gs.sheet }, a, file, f).catch(() => false);
      }
      await audit(c.env, user.email, 'action', a.type, { id: a.id, status: a.status });
      if (c.env.SLACK_WEBHOOK_URL && (!prev || DONE.has(a.status)))
        await f(c.env.SLACK_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `Drishti · ${a.title} — ${a.status.replace(/_/g, ' ')} (${user.email})` }),
        }).catch(() => undefined);
    }
    // Send the outputs back when they changed: new links, the AI summary, the saved flags.
    return c.json({ ok: true, outputs: changed ? a.outputs : undefined, mirrored });
  });
}
