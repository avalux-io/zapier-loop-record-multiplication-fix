# Zapier Loop Record Multiplication Fix

> Built by [Avalux](https://avalux.io), a full-stack AI automation agency that builds and hardens the integration layer between the tools small and mid-size businesses already run on. This repo is part of [Avalux's open source catalog](https://github.com/elikem2021/avalux-open-source). It is scaffolding you can read, fork, and adapt. It is not a finished product, and it is not a SaaS you install and forget.

## Why this exists

If you run an ops team at a service business, you have probably built a Zap that looks something like this: a new WhatsApp message, a new row in a project management board, or a status change in a job tracker triggers a Zapier action that writes a note or creates a record in your CRM. It works great in testing. You send one test message, one note shows up in HubSpot or Pipedrive, everyone is happy.

Then real volume hits. A customer sends three messages in two minutes. A project management tool batches ten status updates during a busy afternoon. Zapier reconnects after a brief API hiccup and has to catch up on everything that happened while it was down. And suddenly your CRM has twenty-five duplicate notes for a single customer thread, or worse, several real updates never show up at all.

This is not a one-off bug you hit and fix once. It is a structural mismatch between how most Zaps are designed and how trigger sources actually behave at scale. Almost every "new record" or "new message" Zap is built and tested against a single event firing at a time. The underlying trigger, whether it is a polling-based PM tool integration or a WhatsApp Business API webhook relay, does not actually guarantee one event per poll. It guarantees a batch of everything that changed since the last successful poll, and Zapier replays your Zap once per item in that batch. When the same source record shows up more than once in a batch, because it was updated twice, because of how the upstream API paginates, or because Zapier's own catch-up logic re-fetches a wider window than it needed to, you get multiplication. When Zapier's built-in dedupe store collapses records it should not have, you get silent skips instead.

Both failure modes cost real money. Someone on the ops team has to go into the CRM, find the duplicate notes, delete them, and cross-check the thread against the original WhatsApp or PM tool conversation to make sure nothing was actually missed in the process. That cleanup time compounds every week the Zap keeps running uncorrected.

## Who this is for

This is written for ops teams at service businesses, cleaning companies, agencies, and project-based shops, that are syncing a messaging channel (commonly WhatsApp Business API) or a project management tool (Trello, Asana, monday.com, ClickUp) into a CRM (HubSpot, Pipedrive, or similar) through Zapier, and who have started to notice one of two symptoms:

- The same customer message or task update is creating multiple CRM notes, sometimes five, sometimes dozens, depending on how long a sync gap was.
- Updates are quietly going missing. Someone asks "didn't the client say X yesterday?" and there is no record of it in the CRM at all.

If you have not hit real volume yet, keep this repo bookmarked. If you are already deleting duplicate notes by hand every week, the fix below is the actual root cause, not a workaround.

## What's in the box

This is not a finished integration for your specific CRM and messaging stack. It is a small, readable dedupe gateway you put in front of your CRM write step, plus the reasoning behind why it is structured the way it is. You are expected to adapt the record identifier logic, the CRM client, and the storage backend to your actual tools.

```
zapier-loop-record-multiplication-fix/
├── README.md
├── LICENSE
├── .gitignore
├── .env.example
├── package.json
└── src/
    └── server.js
```

`src/server.js` is a small Express service that sits between Zapier's "Webhooks by Zapier" action and your CRM's real API. Instead of pointing your Zap directly at HubSpot's or Pipedrive's native Zapier app (which has no idea whether it already processed a given record), you point it at this gateway. The gateway computes a stable idempotency key for every incoming payload, checks it against a local store, and only calls the CRM's real API if that exact record state has not already been written.

## Quick start

```bash
git clone https://github.com/elikem2021/zapier-loop-record-multiplication-fix.git
cd zapier-loop-record-multiplication-fix
npm install
cp .env.example .env
# fill in HUBSPOT_API_KEY and ZAPIER_WEBHOOK_SECRET in .env
npm start
```

In your Zap, replace the native CRM action step with a "Webhooks by Zapier" POST action pointed at `https://your-host/zapier/crm-sync`, with the `X-Zapier-Secret` header set to the value you put in `ZAPIER_WEBHOOK_SECRET`. Map whatever fields identify the source record (`record_id`, the raw payload body, a timestamp) into the JSON body Zapier sends.

For a real deployment you need a public HTTPS endpoint (a small VM, a container on Fly.io or Render, or an internal server reachable from Zapier) and, for anything beyond light volume, a real key-value store with TTL support like Redis instead of the bundled SQLite file. The SQLite version here is intentionally simple so you can read every line of what it does before trusting it with production traffic.

## How the duplication actually happens

Most "new record" Zapier triggers are polling triggers under the hood, even the ones that look like webhooks from the Zap editor. Zapier calls the source API on an interval (anywhere from one to fifteen minutes depending on plan tier) asking for anything new or changed since the last successful poll. Under normal, low-volume conditions, that returns zero or one items and everything behaves exactly like the single-event model you tested with.

The moment Zapier has to catch up, after a brief outage on either side, after hitting a rate limit, or after a backlog builds up during a busy hour, that same polling call returns a batch: every record that changed during the gap. Zapier then runs your entire Zap once per item in that batch. If your source system returns the same logical record more than once in that window, because it had its status changed and then its assignee changed, because the API paginates by update timestamp rather than by unique record, or because Zapier's own catch-up window overlaps with the previous poll, your Zap fires once per occurrence. Each firing creates a new note, a new timeline entry, a new CRM activity. One customer message becomes a stack of identical notes with slightly different timestamps.

Zapier does have a built-in dedupe mechanism, but it only works off whatever field the trigger step tells it is the unique identifier for "new," and it only prevents the trigger from firing again for an ID it has already seen. It was never designed to dedupe based on content, and it cannot tell the difference between "this is the same update replayed" and "this is a genuine second update to the same record that happened thirty seconds later." That ambiguity is exactly why some teams see duplication and others see silent skips from the same root cause, depending on which side of that dedupe boundary their specific trigger field falls on.

## The fix: idempotency at the write boundary, not the trigger

The fix is not a cleverer Zap. It is moving the responsibility for "have I already processed this" out of Zapier's trigger logic entirely and into the write step, where you control the definition of a duplicate.

Every incoming payload gets a deterministic idempotency key built from two things: a stable source identifier (the WhatsApp message ID, the PM tool's task ID, whatever your source system guarantees is unique per event) and a content fingerprint (a SHA-256 hash of the normalized payload, or of the record's `updated_at` field if the source provides one). Concatenated together, that key means a replayed copy of the exact same event collapses to the same key every time, while a genuine second update to the same source record, which will have a different body or a different `updated_at`, gets its own key and is treated as new.

Before writing anything to the CRM, the gateway checks whether that key already exists in its store. If it does, the request is acknowledged with a 200 and nothing is written: a duplicate, caught and discarded. If it does not, the gateway calls the CRM's real API (HubSpot's `/crm/v3/objects/notes` endpoint in the included example, with the real `Authorization: Bearer` flow, not a scraped session) and only then records the key, so a crash between the CRM write and the key insert fails safe toward "might duplicate once more" rather than silently losing the key and never retrying.

Keys are stored with a TTL, 72 hours by default in `.env.example`, long enough to cover realistic catch-up windows after an outage without growing the store forever. In production, swap the bundled SQLite table for Redis with `EXPIRE` set to the same window: it is a two-function change (`buildIdempotencyKey` stays untouched, only the lookup and insert calls move).

This pattern generalizes past HubSpot. Pipedrive, Airtable, and most CRM APIs expose the same shape: a real authenticated endpoint for creating the record you care about, and no native understanding of "I already saw this exact event." The fix is always the same gateway sitting in front of that call, never a scraped browser session or a fragile portal automation pretending to be a human clicking buttons.

## Why we built this

We keep getting called in after an ops team has already spent weeks manually cleaning duplicate CRM records, trying to figure out whether a missing note means the customer never said that, or means the sync dropped it. Almost every time, the root cause is the same mismatch described above: a Zap built and verified against single events, running unmodified once real traffic arrives in bursts. The fix is not exotic, but it requires understanding why Zapier's dedupe does not cover this case, and most teams reach for a Zapier "filter" step instead, which does not solve the underlying batch-replay problem at all.

We open-sourced this gateway pattern because it is genuinely useful as scaffolding, and because if you are the kind of team that reads source code before trusting an integration with your CRM data, you are also the kind of team we want to talk to about hardening the rest of your automation stack. If this is a problem you are living with right now, or if you want this wired into your actual CRM, messaging provider, and deployment environment with proper monitoring and alerting on duplicate rates, reach out through [avalux.io](https://avalux.io).

## Avalux's other open source projects

- [avalux-open-source](https://github.com/elikem2021/avalux-open-source), the index of everything Avalux has released publicly.
- [freight-eta-toolkit](https://github.com/elikem2021/freight-eta-toolkit), geofencing and ETA calculation scaffolding for logistics and freight operations.

## License

MIT. See [LICENSE](./LICENSE). Use this in client work, fork it, strip it for parts, no attribution required, though we will not stop you from leaving the comment in.

## Keywords

zapier loop bug, duplicate crm records, zapier batch sync fix, zapier sending duplicate notes to hubspot, zapier whatsapp crm sync duplicates, zapier trigger dedupe not working, zapier skipping rows, idempotent zapier webhook, hubspot duplicate notes from zapier, pipedrive duplicate activities zapier, zapier catch-up batch replay, ops automation dedupe gateway
