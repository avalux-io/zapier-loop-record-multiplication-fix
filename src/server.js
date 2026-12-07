const express = require('express');
const crypto = require('crypto');
const Database = require('better-sqlite3');
require('dotenv').config();

const app = express();
app.use(express.json({ limit: '1mb' }));

const db = new Database(process.env.DEDUPE_DB_PATH || './dedupe.sqlite');
db.exec(`
  CREATE TABLE IF NOT EXISTS seen_keys (
    idempotency_key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )
`);

const TTL_SECONDS = Number(process.env.IDEMPOTENCY_TTL_SECONDS || 259200);

function pruneExpired() {
  const cutoff = Math.floor(Date.now() / 1000) - TTL_SECONDS;
  db.prepare('DELETE FROM seen_keys WHERE created_at < ?').run(cutoff);
}

// A stable source id alone is not enough: Zapier can replay the same id
// more than once inside one catch-up batch. A content fingerprint alone is
// not enough either: it can't tell a replay apart from a genuine second
// update that happens to share most fields. Combining both means a replay
// of the same event collapses to one key, while a real update to the same
// record (different body, different updated_at) gets a new one.
function buildIdempotencyKey(payload) {
  const sourceId = payload.record_id || payload.id || payload.message_id;
  if (!sourceId) {
    throw new Error('payload missing a stable record identifier');
  }
  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(payload.normalized || payload))
    .digest('hex');
  return `${payload.source_system || 'unknown'}:${sourceId}:${fingerprint}`;
}

function verifyZapierSecret(req) {
  const provided = req.headers['x-zapier-secret'];
  return Boolean(provided) && provided === process.env.ZAPIER_WEBHOOK_SECRET;
}

async function createHubspotNote(payload) {
  const res = await fetch('https://api.hubapi.com/crm/v3/objects/notes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.HUBSPOT_API_KEY}`,
    },
    body: JSON.stringify({
      properties: {
        hs_note_body: payload.body || payload.text || '',
        hs_timestamp: payload.timestamp || Date.now(),
      },
      associations: payload.contact_id
        ? [
            {
              to: { id: payload.contact_id },
              types: [
                {
                  associationCategory: 'HUBSPOT_DEFINED',
                  associationTypeId: 202,
                },
              ],
            },
          ]
        : [],
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`HubSpot note create failed (${res.status}): ${detail}`);
  }
  return res.json();
}

app.post('/zapier/crm-sync', async (req, res) => {
  if (!verifyZapierSecret(req)) {
    return res.status(401).json({ error: 'invalid or missing webhook secret' });
  }

  let key;
  try {
    key = buildIdempotencyKey(req.body);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  pruneExpired();

  const existing = db
    .prepare('SELECT idempotency_key FROM seen_keys WHERE idempotency_key = ?')
    .get(key);

  if (existing) {
    return res.status(200).json({ status: 'duplicate_skipped', key });
  }

  try {
    const note = await createHubspotNote(req.body);
    db.prepare(
      'INSERT INTO seen_keys (idempotency_key, created_at) VALUES (?, ?)'
    ).run(key, Math.floor(Date.now() / 1000));
    return res.status(201).json({ status: 'created', hubspot_id: note.id });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`dedupe gateway listening on :${port}`);
});
