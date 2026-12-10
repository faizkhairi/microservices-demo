import * as fs from 'fs';
import * as path from 'path';
import { APP_CLOSE_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from './tracing';

// The shutdown handler in tracing.ts may take an app close plus a span flush.
// The orchestrator must wait at least that long before it sends SIGKILL, or the
// flush is cut off. Docker's default stop timeout is 10 s, below the budget.
const BUDGET_SECONDS = (APP_CLOSE_TIMEOUT_MS + SHUTDOWN_TIMEOUT_MS) / 1000;

// Slack on top of the work itself, for the signal delivery and the process exit.
const MARGIN_SECONDS = 5;

// docker-compose.yml has no preStop, so its stop_grace_period is the budget plus
// the margin (20 s). The pod specs add the preStop sleep to that and are checked
// against their own value (25 s today) in the pod describe below.
const COMPOSE_GRACE_SECONDS = BUDGET_SECONDS + MARGIN_SECONDS;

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
  it('needs more than the default stop timeout of 10 s', () => {
    expect(BUDGET_SECONDS).toBeGreaterThan(10);
    expect(COMPOSE_GRACE_SECONDS).toBeGreaterThan(BUDGET_SECONDS);
  });

  describe('docker-compose.yml', () => {
    const compose = read('docker-compose.yml');

    it.each(APP_SERVICES)('gives %s a stop_grace_period of at least the budget plus the margin', (name) => {
      const match = /^ {4}stop_grace_period: (\d+)s$/m.exec(composeService(compose, name));
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(COMPOSE_GRACE_SECONDS);
    });
  });

  // On Kubernetes the pod is removed from the Service endpoints at the same time
  // as the container gets SIGTERM, and kube-proxy and the ingress take a moment
  // to notice. The preStop sleep keeps the listener open during that moment, and
  // it runs before SIGTERM, so it comes off the same grace period.
  describe('pod specs (helm chart and k8s manifests)', () => {
    const dir = path.join(REPO_ROOT, 'k8s', 'deployments');
    const manifests: Record<string, string> = {
      'helm/deployment.yaml': read('helm', 'microservices-demo', 'templates', 'deployment.yaml'),
    };
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
      manifests[`k8s/${file}`] = fs.readFileSync(path.join(dir, file), 'utf8');
    }
    const names = Object.keys(manifests);

    it('has the helm template and the k8s deployments to check', () => {
      expect(names).toContain('helm/deployment.yaml');
      expect(names.length).toBeGreaterThan(1);
    });

    it.each(names)('%s sleeps in preStop before SIGTERM', (name) => {
      const match = /^ {12}preStop:\n {14}exec:\n {16}command: \["sleep", "(\d+)"\]$/m.exec(
        manifests[name],
      );
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(1);
    });

    it.each(names)('%s leaves room for preStop, the app close and the flush', (name) => {
      const text = manifests[name];
      const sleep = Number(/command: \["sleep", "(\d+)"\]/.exec(text)![1]);
      const grace = /^ {6}terminationGracePeriodSeconds: (\d+)$/m.exec(text);
      expect(grace).not.toBeNull();
      expect(Number(grace![1])).toBeGreaterThanOrEqual(sleep + BUDGET_SECONDS + MARGIN_SECONDS);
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

  it('adds no container command or args override to the helm chart or k8s manifests', () => {
    const files = [
      path.join(REPO_ROOT, 'helm', 'microservices-demo', 'templates', 'deployment.yaml'),
      ...fs
        .readdirSync(path.join(REPO_ROOT, 'k8s', 'deployments'))
        .map((file) => path.join(REPO_ROOT, 'k8s', 'deployments', file)),
    ];
    for (const file of files) {
      // Container level only (ten spaces): the preStop exec has its own command.
      expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^ {10}(command|args):/m);
    }
  });
});
