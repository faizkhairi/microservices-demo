import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// The runtime image ships dist/ and production dependencies only: no src, no
// ts-node. The replay command has to run from the compiled output, which is
// where the dead-lettered rows live.
describe('outbox:replay npm script', () => {
  const root = join(__dirname, '..', '..');
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<
    string,
    string
  >;

  it('runs the compiled script from dist, without ts-node', () => {
    expect(scripts['outbox:replay']).toBe('node dist/outbox/outbox-replay.js');
  });

  it('points at a file the build produces from an existing source file', () => {
    const target = scripts['outbox:replay'].split(' ')[1];
    // nest build compiles src/ into dist/ keeping the layout.
    const source = target.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts');
    expect(existsSync(join(root, source))).toBe(true);
  });

  it('keeps a ts-node variant for a source checkout', () => {
    expect(scripts['outbox:replay:dev']).toBe('ts-node src/outbox/outbox-replay.ts');
  });
});
