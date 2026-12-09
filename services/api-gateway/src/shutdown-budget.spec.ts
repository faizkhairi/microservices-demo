import * as fs from 'fs';
import * as path from 'path';
import { APP_CLOSE_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from './tracing';

// The shutdown handler in tracing.ts may take an app close plus a span flush.
// The orchestrator must wait at least that long before it sends SIGKILL, or the
// flush is cut off. Docker's default stop timeout is 10 s, below the budget.
const BUDGET_SECONDS = (APP_CLOSE_TIMEOUT_MS + SHUTDOWN_TIMEOUT_MS) / 1000;
const GRACE_SECONDS = 20;

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

const APP_SERVICES = [
  'api-gateway',
  'auth-service',
  'user-service',
  'task-service',
  'notification-service',
  'search-service',
  'queue-worker',
];

/** The text of one top-level compose service, from its key to the next one. */
function composeService(compose: string, name: string): string {
  const lines = compose.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) throw new Error(`service ${name} not found in docker-compose.yml`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    // Next service key (two spaces), or a top-level key such as `volumes:`.
    if (/^ {2}\S/.test(lines[i]) || /^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

describe('shutdown budget', () => {
  it('fits inside the grace period the specs below require', () => {
    expect(BUDGET_SECONDS).toBeLessThan(GRACE_SECONDS);
  });

  describe('docker-compose.yml', () => {
    const compose = read('docker-compose.yml');

    it.each(APP_SERVICES)('gives %s a stop_grace_period of at least the grace period', (name) => {
      const match = /^ {4}stop_grace_period: (\d+)s$/m.exec(composeService(compose, name));
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(GRACE_SECONDS);
    });
  });

  describe('helm chart', () => {
    it('sets terminationGracePeriodSeconds on the pod spec', () => {
      const deployment = read('helm', 'microservices-demo', 'templates', 'deployment.yaml');
      const match = /^ {6}terminationGracePeriodSeconds: (\d+)$/m.exec(deployment);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(GRACE_SECONDS);
    });
  });

  describe('k8s manifests', () => {
    const dir = path.join(REPO_ROOT, 'k8s', 'deployments');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.yaml'));

    it('has deployments to check', () => {
      expect(files.length).toBeGreaterThan(0);
    });

    it.each(files)('%s sets terminationGracePeriodSeconds on the pod spec', (file) => {
      const manifest = fs.readFileSync(path.join(dir, file), 'utf8');
      const match = /^ {6}terminationGracePeriodSeconds: (\d+)$/m.exec(manifest);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(GRACE_SECONDS);
    });
  });
});

// SIGTERM goes to PID 1. A `sh -c "migrate && node dist/main"` CMD keeps sh as
// PID 1 and node as its child, so the signal never reaches the shutdown handler
// and the grace period above is spent for nothing. Node must be PID 1: exec
// form, or `exec node` as the last command of a shell command.
describe('container start command', () => {
  it.each(APP_SERVICES)('%s starts node as PID 1', (name) => {
    const dockerfile = read('services', name, 'Dockerfile');
    const cmd = dockerfile.split(/\r?\n/).filter((line) => line.startsWith('CMD '));
    expect(cmd).toHaveLength(1);

    const execForm = /^CMD \["node", /.test(cmd[0]);
    const shellWithExec = /^CMD \["sh", "-c", ".*&& exec node dist\/main"\]$/.test(cmd[0]);
    expect(execForm || shellWithExec).toBe(true);
  });

  it('adds no command or args override to the helm chart or k8s manifests', () => {
    const files = [
      path.join(REPO_ROOT, 'helm', 'microservices-demo', 'templates', 'deployment.yaml'),
      ...fs
        .readdirSync(path.join(REPO_ROOT, 'k8s', 'deployments'))
        .map((file) => path.join(REPO_ROOT, 'k8s', 'deployments', file)),
    ];
    for (const file of files) {
      expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^\s*(command|args):/m);
    }
  });
});
