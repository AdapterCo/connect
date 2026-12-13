const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_TEXT, parseArgs, firstSendTime, schedule, candidateWhere } = require('../scripts/followup-after-outage');

test('follow-up lists by default, needs a valid date and reads --start as Brasilia time', () => {
  const args = parseArgs(['--since', '2026-11-21']);
  assert.equal(args.apply, false);
  assert.equal(args.company, null);
  assert.equal(args.since.toISOString(), '2026-11-21T03:00:00.000Z');
  assert.equal(parseArgs(['--since', '2026-11-21', '--start', '2026-12-14T09:00']).start.toISOString(), '2026-12-14T12:00:00.000Z');
  assert.equal(parseArgs(['--since', '2026-11-21', '--company', 'c1', '--apply']).company, 'c1');
  assert.throws(() => parseArgs([]), /--since/);
  assert.throws(() => parseArgs(['--since', '2026-11-21', '--start', '14/12 9h']), /--start/);
  assert.match(DEFAULT_TEXT, /^Bom dia/);
});

test('the "Bom dia" goes out on a store morning, never on Sunday or in the afternoon', () => {
  const brt = (iso) => new Date(new Date(iso + 'Z').getTime() + 3 * 3600000);
  // Domingo 13/12/2026 15h -> segunda 14/12 9h.
  assert.equal(firstSendTime(brt('2026-12-13T15:00:00')).toISOString(), '2026-12-14T12:00:00.000Z');
  // Segunda 7h -> mesma segunda 9h; segunda 9h30 -> agora; segunda 14h -> terca 9h.
  assert.equal(firstSendTime(brt('2026-12-14T07:00:00')).toISOString(), '2026-12-14T12:00:00.000Z');
  assert.equal(firstSendTime(brt('2026-12-14T09:30:00')).toISOString(), '2026-12-14T12:30:00.000Z');
  assert.equal(firstSendTime(brt('2026-12-14T14:00:00')).toISOString(), '2026-12-15T12:00:00.000Z');
  // Sabado a tarde -> pula o domingo.
  assert.equal(firstSendTime(brt('2026-12-19T14:00:00')).toISOString(), '2026-12-21T12:00:00.000Z');
});

test('messages are spaced 30-60s apart so the number is not flagged', () => {
  const start = new Date('2026-12-14T12:00:00.000Z');
  const times = schedule(130, start);
  assert.equal(times.length, 130);
  assert.equal(times[0].getTime(), start.getTime());
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= 30000 && gap <= 60000, `gap ${gap}`);
  }
  assert.ok(times[129] - start <= 129 * 60000);
});

test('targets only store chats with the AI on that got the AI error notice, per company', () => {
  const since = new Date('2026-11-21T03:00:00.000Z');
  const where = candidateWhere(since, 'c1');
  assert.equal(where.company_id, 'c1');
  assert.equal(where.ai_active, true);
  assert.deepEqual(where.instance, { user_id: null });
  assert.deepEqual(where.status, { not: 'finalizada' });
  assert.match(where.messages.some.text.startsWith, /erro no nosso sistema/);
  assert.equal(candidateWhere(since, null).company_id, undefined);
  assert.ok(require('../src/services/whatsappService').AI_FAILURE_MESSAGE.startsWith(where.messages.some.text.startsWith));
});
