import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const workflow = (name) => read(`../../workflows/picgo-hub-${name}.yml`);
const preview = workflow('preview');
const cleanup = workflow('cleanup');
function job(text, id) {
  const body = text.split(`\n  ${id}:\n`)[1]?.split(/\n  [a-z-]+:\n/)[0];
  assert.ok(body, `missing ${id}`);
  return body;
}

const head = 'a'.repeat(40);
const repo = { full_name: 'PicGo/picgo-hub' };
const closed = {
  number: 42, state: 'closed', closed_at: '2026-12-31T12:00:00Z',
  head: { sha: head, ref: 'feat/preview', repo }, base: { ref: 'main', repo },
};
const dispatch = { pr_number: '42', head_sha: head, head_ref: 'feat/preview', target_branch: 'main' };

test('guard rejects stale dispatches, forks, reopens and reruns after another close', async () => {
  const { verifyPull } = await import('../preview-guard.mjs');
  const open = { ...closed, state: 'open', closed_at: null };
  assert.doesNotThrow(() => verifyPull(open, dispatch, 'open'));
  assert.doesNotThrow(() => verifyPull(closed, dispatch, 'closed', closed.closed_at));
  assert.throws(() => verifyPull(closed, dispatch, 'open'));
  for (const pr of [open, { ...closed, number: 41 }, { ...closed, closed_at: '2027-01-01T00:00:00Z' },
    { ...closed, head: { ...closed.head, sha: 'b'.repeat(40) } },
    { ...closed, head: { ...closed.head, repo: { full_name: 'other/picgo-hub' } } },
    { ...closed, base: { ...closed.base, ref: 'other' } },
    { ...closed, head: { ...closed.head, ref: 'other' } }]) {
    assert.throws(() => verifyPull(pr, dispatch, 'closed', closed.closed_at));
  }
});

test('branch lookup requires the exact generation and fails closed on ambiguous results', async () => {
  const { previewGeneration } = await import('../preview-guard.mjs');
  const branch = { name: 'pr-42', id: 'br-old-123' };
  const other = { name: 'pr-420', id: 'br-other' };
  assert.equal(previewGeneration({ branches: [other, branch] }, '42'), branch.id);
  assert.equal(previewGeneration({ branches: [other] }, '42'), 'absent');
  for (const result of [{}, { branches: [branch, branch] }, { branches: [{ ...branch, id: 'main' }] },
    { branches: [], pagination: { cursor: 'more' } }]) {
    assert.throws(() => previewGeneration(result, '42'));
  }
  assert.throws(() => previewGeneration({ branches: [branch] }, '42', 'br-new'));
  assert.throws(() => previewGeneration({ branches: [branch] }, '42', 'absent'));
});

test('only opt-in compatible builds share the exact generation and head across both cf deployments', (t) => {
  assert.match(job(preview, 'setup-env'), /branch_id: \$\{\{ steps.create-branch.outputs.branch_id \}\}/);
  const deploy = job(preview, 'deploy-worker');
  const select = deploy.split('name: Select PR Hyperdrive for cf')[1].split('      - name:')[0];
  assert.match(select, /GENERATION: \$\{\{ needs.setup-env.outputs.branch_id \}\}/);
  assert.match(select, /HEAD_SHA: \$\{\{ inputs.head_sha \}\}/);
  const script = select.split('run: |\n')[1];
  const cwd = mkdtempSync(join(tmpdir(), 'preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, 'hub/packages/worker/scripts/domain-routing');
  mkdirSync(dir, { recursive: true });
  const run = (enabled, compatible, generation = 'br-example', configured = false) => {
    const cli = join(dir, 'cli.ts');
    if (compatible) writeFileSync(cli, '');
    else rmSync(cli, { force: true });
    writeFileSync(join(cwd, 'env'), '');
    const result = spawnSync('bash', ['-ec', script], { cwd, encoding: 'utf8', env: {
      GITHUB_ENV: 'env', GITHUB_OUTPUT: 'env', PR_NUMBER: '42', SETUP_HYPERDRIVE_ID: 'abc',
      HEAD_SHA: head, GENERATION: generation, PICGO_ROUTING_ENABLED: enabled,
      ROUTING_CONFIGURED: String(configured),
    } });
    return { ...result, output: readFileSync(join(cwd, 'env'), 'utf8') };
  };
  for (const [enabled, compatible] of [['', true], ['false', true], ['true', false]]) {
    const legacy = run(enabled, compatible);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.doesNotMatch(legacy.output, /PICGO_DOMAIN_/);
  }
  const active = run('true', true);
  assert.equal(active.status, 0, active.stderr);
  assert.match(active.output, /PICGO_PR_NUMBER=42/);
  assert.match(active.output, /PICGO_DOMAIN_ENV=preview/);
  assert.match(active.output, /PICGO_DOMAIN_GENERATION=br-example/);
  assert.ok(active.output.includes(`PICGO_DOMAIN_SHA=${head}`));
  assert.match(select, /ROUTING_CONFIGURED: \$\{\{ vars.PICGO_ROUTING_SHA != '' \}\}/);
  const drain = run('false', true, 'br-example', true);
  assert.equal(drain.status, 0);
  assert.equal(drain.output, active.output);
  assert.doesNotMatch(run('false', false, 'br-example', true).output, /PICGO_DOMAIN_/);
  assert.notEqual(run('true', true, 'br-x\nBAD=value').status, 0);
  assert.match(deploy, /if env.PICGO_DOMAIN_ENV == "preview" then del\(\.CLOUDFLARE_API_TOKEN, \.CLOUDFLARE_CUSTOM_HOSTNAMES_API_TOKEN\)/);
});

test('register waits for deployed Workers; preview and cleanup serialize without interrupting close', () => {
  for (const text of [preview, cleanup]) {
    assert.match(text, /group: picgo-hub-preview-\$\{\{ inputs.pr_number \}\}\n  cancel-in-progress: false/);
    assert.doesNotMatch(text, /secrets: inherit|configure-aws-credentials/);
  }
  const register = job(preview, 'register-routing');
  assert.match(register, /needs: \[setup-env, deploy-worker\]/);
  assert.match(register, /vars.PICGO_ROUTING_ENABLED == 'true' && needs.deploy-worker.outputs.routing == 'true'/);
  assert.match(register, /generation: \$\{\{ needs.setup-env.outputs.branch_id \}\}/);
  for (const [body, command] of [[register, 'register'], [job(cleanup, 'close-routing'), 'close']]) {
    assert.match(body, /uses: .\/\.github\/workflows\/picgo-hub-domain-routing.yml/);
    assert.ok(body.includes(`command: ${command}`));
    assert.match(body, /dispatch: \$\{\{ toJSON\(inputs\) \}\}/);
  }
});

test('close failure, cancellation or omitted metadata never authorizes destructive jobs', () => {
  const close = job(cleanup, 'close-routing');
  assert.match(close, /vars.PICGO_ROUTING_ENABLED == 'true' \|\| vars.PICGO_ROUTING_SHA != '' \|\| vars.PICGO_ROUTING_ROLE_ARN != ''/);
  const first = job(cleanup, 'cleanup-custom-hostnames');
  assert.match(first, /needs: close-routing/);
  assert.match(first, /needs.close-routing.result == 'success' && needs.close-routing.outputs.closed_at != '' && needs.close-routing.outputs.generation != ''/);
  assert.match(first, /needs.close-routing.result == 'skipped' && vars.PICGO_ROUTING_ENABLED != 'true' && vars.PICGO_ROUTING_SHA == '' && vars.PICGO_ROUTING_ROLE_ARN == ''/);
  assert.doesNotMatch(first, /^ +echo [^|\n]*\$(?:\{(?:HOSTNAME|HOSTNAME_ID|(?:MEDIA_)?ROUTE_PATTERN)\}|item)[^|\n]*$/m);
  for (const id of ['cleanup-database', 'cleanup-worker', 'cleanup-dns', 'cleanup-hyperdrive']) {
    const body = job(cleanup, id);
    assert.match(body, /needs: .*cleanup-custom-hostnames/);
    assert.doesNotMatch(body, /always\(|continue-on-error/);
    assert.match(body, /closed-at: \$\{\{ needs.cleanup-custom-hostnames.outputs.closed_at \}\}/);
    assert.match(body, /generation: \$\{\{ needs.cleanup-custom-hostnames.outputs.generation \}\}\n +check-generation: 'true'/);
    assert.match(body, /needs.cleanup-custom-hostnames.outputs.generation != ''/);
  }
  assert.match(job(cleanup, 'cleanup-database'), /branch: \$\{\{ needs.cleanup-custom-hostnames.outputs.generation \}\}/);
  const database = job(cleanup, 'cleanup-database');
  for (const id of ['cleanup-worker', 'cleanup-dns', 'cleanup-hyperdrive']) {
    assert.ok(database.includes(`needs.${id}.result == 'success'`), id);
    assert.ok(database.match(/needs: \[.+\]/)?.[0].includes(id), id);
  }
});

test('only the shared isolated job runs trusted code with routing permissions and no shared cache', () => {
  const text = workflow('domain-routing');
  assert.match(text, /cron: '\*\/5 \* \* \* \*'/);
  assert.match(text, /if: vars.PICGO_ROUTING_ENABLED == 'true' \|\| vars.PICGO_ROUTING_SHA != '' \|\| vars.PICGO_ROUTING_ROLE_ARN != ''/);
  assert.match(text, /group: picgo-hub-domain-routing\n      cancel-in-progress: false/);
  assert.match(text, /^      queue: max$/m);
  assert.match(text, /runs-on: ubuntu-latest/);
  assert.match(text, /id-token: write/);
  assert.match(text, /repository: PicGo\/picgo-hub\n +ref: \$\{\{ vars.PICGO_ROUTING_SHA \}\}/);
  assert.match(text, /git rev-parse HEAD/);
  assert.match(text, /permission-pull-requests: read/);
  assert.match(text, /node-version: 24/);
  assert.match(text, /pnpm install --frozen-lockfile/);
  assert.match(text, /role-to-assume: \$\{\{ vars.PICGO_ROUTING_ROLE_ARN \}\}\n +aws-region: us-east-1/);
  assert.match(text, /PICGO_ROUTING_DRAIN:/);
  assert.match(text, /pnpm --dir packages\/worker exec tsx scripts\/domain-routing\/cli.ts "\$COMMAND" >\/dev\/null 2>&1/);
  assert.doesNotMatch(text, /ref: .*head|artifact|cache: pnpm|persist-credentials: true|continue-on-error|pull_request_target/);
  for (const name of ['NEON_API_KEY', 'NEON_PROJECT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_CUSTOM_HOSTNAMES_ZONE_ID', 'CLOUDFLARE_CUSTOM_HOSTNAMES_API_TOKEN', 'PICGO_ROUTING_CONFIG']) {
    assert.ok(text.includes(`${name}: \${{ secrets.${name} }}`), name);
  }
});

test('trusted preflight rejects mutable refs, missing role, non-default runner ref and disabled registration', () => {
  const script = workflow('domain-routing').split('run: |\n')[1].split('      - name:')[0];
  const run = (env) => spawnSync('bash', ['-ec', script], { env: {
    GITHUB_REF: 'refs/heads/main', DEFAULT_BRANCH: 'main', ROLE: 'role', TRUSTED_SHA: head,
    COMMAND: 'register', PICGO_ROUTING_ENABLED: 'true', ...env,
  } }).status;
  assert.equal(run({}), 0);
  for (const COMMAND of ['close', 'tick']) assert.equal(run({ COMMAND, PICGO_ROUTING_ENABLED: 'false' }), 0);
  for (const env of [{ TRUSTED_SHA: 'main' }, { TRUSTED_SHA: '' }, { TRUSTED_SHA: '0'.repeat(40) }, { ROLE: '' },
    { GITHUB_REF: 'refs/heads/other' }, { COMMAND: 'unexpected' }, { PICGO_ROUTING_ENABLED: 'false' }]) {
    assert.notEqual(run(env), 0);
  }
});

test('preview verifies the current PR before checking out and executing the dispatched source', () => {
  const action = read('../checkout/action.yml');
  const guard = action.indexOf('uses: ./.github/picgo-hub/preview-guard');
  assert.ok(guard > 0 && guard < action.indexOf('uses: actions/checkout@'));
  assert.match(action, /state: open/);
  assert.doesNotMatch(action, /permission-pull-requests/);
  assert.match(read('../preview-guard/action.yml'), /permission-pull-requests: read/);
});

test('routing failures propagate without logging CLI output or JSON settings', () => {
  const script = workflow('domain-routing').split('name: Run reviewed routing command')[1].split('run: |\n')[1];
  const run = (config, code = 0) => spawnSync('bash', ['-ec', `pnpm() { echo "$PICGO_ROUTING_CONFIG"; echo sensitive >&2; return ${code}; }\n${script}`], {
    encoding: 'utf8', env: {
      PICGO_ROUTING_CONFIG: config, GH_TOKEN: 'test', NEON_API_KEY: 'test', NEON_PROJECT_ID: 'test',
      CLOUDFLARE_ACCOUNT_ID: 'test', CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_CUSTOM_HOSTNAMES_ZONE_ID: 'test',
      CLOUDFLARE_CUSTOM_HOSTNAMES_API_TOKEN: 'test', COMMAND: 'close',
    },
  });
  assert.notEqual(run('').status, 0);
  for (const code of [0, 1]) {
    const result = run('{"sensitive":true}', code);
    assert.equal(result.status, code);
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive/);
  }
});
