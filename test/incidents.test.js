import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { digestWindow } from '../server/lib/digest.js';
import { migrate } from '../server/db.js';

function insertLead(db, { name = 'Lead', team = 'sales', ownerId = null, createdAt, submissionId = null } = {}) {
  const result = db
    .prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(name, `${name.toLowerCase().replaceAll(' ', '.')}@mail.example`, 'Hello', team, ownerId, submissionId, createdAt);
  return Number(result.lastInsertRowid);
}

test('1 digest window starts at IST midnight and includes late night leads', async (ctx) => {
  const now = new Date('2026-12-25T09:00:00+05:30');
  assert.equal(digestWindow(now).start.toISOString(), '2026-12-23T18:30:00.000Z');

  const t = await startTestServer({ clock: () => now });
  ctx.after(() => t.close());
  insertLead(t.db, { name: 'Night Lead', createdAt: '2026-12-23T19:30:00.000Z' }); // 1:00 am IST, 24 Dec
  const res = await t.request('/api/internal/digest', { method: 'POST', body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 1);
});

test('2 leads today counter comes from the database, not server memory', async (ctx) => {
  const now = new Date('2026-12-25T12:00:00+05:30');
  const t = await startTestServer({ clock: () => now });
  ctx.after(() => t.close());
  // Inserted directly, as another Lambda copy would have done.
  insertLead(t.db, { name: 'Today One', createdAt: '2026-12-25T04:30:00.000Z' }); // 10:00 am IST
  insertLead(t.db, { name: 'Today Two', createdAt: '2026-12-24T19:00:00.000Z' }); // 12:30 am IST, 25 Dec
  insertLead(t.db, { name: 'Yesterday', createdAt: '2026-12-24T10:00:00.000Z' }); // 3:30 pm IST, 24 Dec
  const res = await t.request('/api/stats');
  assert.equal(res.status, 200);
  assert.equal(res.body.leadsToday, 2);
});

test('3 leads list uses a constant number of queries', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  for (let i = 0; i < 20; i++) {
    const leadId = insertLead(t.db, {
      name: `Lead ${i}`,
      ownerId: 2,
      createdAt: `2026-12-25T0${i % 10}:00:00.000Z`,
    });
    t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(leadId, 2, 'Note', 'Note');
  }

  let queries = 0;
  const originalPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (...args) => {
    queries += 1;
    return originalPrepare(...args);
  };
  const res = await t.request('/api/leads', { userId: 1 });
  t.db.prepare = originalPrepare;

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 20);
  assert.equal(res.body[0].owner_name, 'User 2');
  assert.equal(res.body[0].notes_count, 1);
  // One query for the user, one for the list. Not 1 + 2 per lead.
  assert.ok(queries <= 3, `expected at most 3 queries, got ${queries}`);
});

test('4 manager sees only their team, including detail and notes', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  const salesLead = insertLead(t.db, { name: 'Sales Lead', team: 'sales', createdAt: '2026-12-25T04:00:00.000Z' });
  const accountsLead = insertLead(t.db, { name: 'Accounts Lead', team: 'accounts', createdAt: '2026-12-25T05:00:00.000Z' });

  const list = await t.request('/api/leads', { userId: 2 });
  assert.deepEqual(list.body.map((lead) => lead.id), [salesLead]);

  const detail = await t.request(`/api/leads/${accountsLead}`, { userId: 2 });
  assert.equal(detail.status, 404);

  const note = await t.request(`/api/leads/${accountsLead}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Should not be allowed' },
  });
  assert.equal(note.status, 404);

  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.body.length, 2);
});

test('5 new migration backfills note content from body', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = insertLead(t.db, { name: 'Noted Lead', createdAt: '2026-12-25T04:00:00.000Z' });
  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, NULL)')
    .run(leadId, 1, 'Legacy note text');

  // Simulate production: 001 to 003 ran, the repair migration has not.
  t.db.prepare("DELETE FROM schema_migrations WHERE name LIKE '004%'").run();
  migrate(t.db);

  const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.notes[0].text, 'Legacy note text');
});

test('6 double submit with same submission_id creates one lead and one email', async (ctx) => {
  const t = await startTestServer();
  ctx.after(() => t.close());
  const body = { name: 'Double Tap', email: 'double@mail.example', message: 'Hi', submission_id: 'same-submission' };
  const [first, second] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body }),
    t.request('/api/leads', { method: 'POST', body }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(first.body.id, second.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});
