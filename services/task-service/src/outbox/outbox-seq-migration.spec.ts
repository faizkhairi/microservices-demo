import { readFileSync } from 'fs';
import { join } from 'path';

// search-service writes with Elasticsearch external versioning, version = seq.
// A document indexed before the outbox existed carries an internal version equal
// to its write count, so seq must start well above any such count, or the first
// event of an existing task is rejected with a 409 and dropped as stale. This
// pins the floor in the migration; it does not run the SQL (no database here).
describe('add_outbox_seq migration', () => {
  const sql = readFileSync(
    join(__dirname, '..', '..', 'prisma', 'migrations', '20261209120600_add_outbox_seq', 'migration.sql'),
    'utf8',
  )
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  const FLOOR = '1000000000';

  it('renumbers existing rows above the floor, in relay order', () => {
    expect(sql).toMatch(
      new RegExp(String.raw`SET "seq" = ${FLOOR} \+ r\."rn"[\s\S]*ORDER BY "createdAt", "id"`),
    );
  });

  it('moves the sequence past the floor and the renumbered rows', () => {
    expect(sql).toMatch(
      new RegExp(
        String.raw`setval\(\s*pg_get_serial_sequence\('outbox_events', 'seq'\),\s*${FLOOR} \+ \(SELECT COUNT\(\*\) FROM "outbox_events"\),\s*true\s*\)`,
      ),
    );
  });

  it('renumbers before it moves the sequence and before it builds the indexes', () => {
    const update = sql.indexOf('UPDATE "outbox_events"');
    const setval = sql.indexOf('setval(');
    const index = sql.indexOf('CREATE INDEX');
    expect(update).toBeGreaterThan(-1);
    expect(setval).toBeGreaterThan(update);
    expect(index).toBeGreaterThan(setval);
  });
});
