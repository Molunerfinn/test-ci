import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { cleanup } from '../cloudflare-cleanup.mjs';

const env = {
  PR_NUMBER: '42', CF_ACCOUNT_ID: 'account', CF_ZONE_ID: 'app', MEDIA_ZONE_ID: 'media', CF_API_TOKEN: 'private-token',
  WORKER_NAME: 'picgo-worker-pr-42', EDGE_WORKER_NAME: 'picgo-edge-pr-42',
  PR_PORTAL_DOMAIN: 'pr-42-dev-cloud.picgo.app', PR_ADMIN_DOMAIN: 'pr-42-dev-admin.picgo.app', PR_MEDIA_DOMAIN: 'pr-42.picgocloud.com',
};
const records = [{ hostname: 'private.example', providerHostnameId: 'host' }];
const configs = '/accounts/account/hyperdrive/configs';
const scripts = '/accounts/account/workers/scripts';
const pages = '/accounts/account/pages/projects';
const hostnames = '/zones/app/custom_hostnames';
const routes = '/zones/app/workers/routes';
const inventory = {
  [configs]: [{ id: 'other', name: 'picgo-pr-420' }, { id: 'config', name: 'picgo-pr-42' }],
  [scripts]: [{ id: env.WORKER_NAME }, { id: 'picgo-edge-pr-420' }, { id: env.EDGE_WORKER_NAME }],
  [`${pages}/picgo-portal/domains`]: [{ name: env.PR_PORTAL_DOMAIN }, { name: 'cloud.picgo.app' }],
  [`${pages}/picgo-admin/domains`]: [{ name: env.PR_ADMIN_DOMAIN }],
  '/zones/app/dns_records': [{ name: env.PR_PORTAL_DOMAIN, type: 'CNAME', id: 'portal' }, { name: env.PR_ADMIN_DOMAIN, type: 'CNAME', id: 'admin' }],
  '/zones/media/dns_records': [{ name: env.PR_MEDIA_DOMAIN, type: 'CNAME', id: 'media' }, { name: env.PR_MEDIA_DOMAIN, type: 'TXT', id: 'other' }],
  [hostnames]: [
    { id: 'host', hostname: 'private.example', custom_origin_server: env.PR_MEDIA_DOMAIN },
    { id: 'other', hostname: 'private.example', custom_origin_server: env.PR_MEDIA_DOMAIN },
    { id: 'another', hostname: 'another.example', custom_origin_server: 'elsewhere.example' },
  ],
  [routes]: [
    { id: 'core', pattern: 'private.example/*', script: env.WORKER_NAME },
    { id: 'edge', pattern: 'private.example/m/*', script: env.EDGE_WORKER_NAME },
    { id: 'other', pattern: 'private.example/m/*', script: 'picgo-edge-pr-420' },
  ],
};
const targets = {
  hyperdrive: [`${configs}/config`],
  worker: [`${scripts}/${env.WORKER_NAME}`, `${scripts}/${env.EDGE_WORKER_NAME}`],
  dns: [`${pages}/picgo-portal/domains/${env.PR_PORTAL_DOMAIN}`, '/zones/app/dns_records/portal',
    `${pages}/picgo-admin/domains/${env.PR_ADMIN_DOMAIN}`, '/zones/app/dns_records/admin', '/zones/media/dns_records/media'],
  'custom-hostnames': [`${routes}/core`, `${routes}/edge`, `${hostnames}/host`],
};

function fixture(override = () => undefined) {
  const deleted = [];
  async function request(url, options) {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.slice('/client/v4'.length);
    if (options.method === 'DELETE') deleted.push(path);
    return override(path, options.method, searchParams) ?? Response.json({ success: true, result: inventory[path] });
  }
  return { deleted, run: (kind, config = env) => cleanup(kind, config, request, records) };
}

for (const [kind, expected] of Object.entries(targets)) {
  test(`${kind}: only delete exact PR resources, routes before hostname`, async () => {
    const { deleted, run } = fixture();
    await run(kind);
    assert.deepEqual(deleted, expected);
  });
  test(`${kind}: confirmed empty inventory is idempotent; unconfirmed inventory fails`, async () => {
    const { deleted, run } = fixture(() => Response.json({ success: true, result: [] }));
    await run(kind);
    assert.deepEqual(deleted, []);
    for (const body of [{ success: false, result: [] }, { success: true, result: {} }, { success: true, result: [{}] }]) {
      await assert.rejects(fixture(() => Response.json(body)).run(kind));
    }
  });
  test(`${kind}: propagate each failed deletion and stop immediately`, async () => {
    for (const [index, target] of expected.entries()) {
      const { deleted, run } = fixture(path => path === target ? Response.json({ success: false }) : undefined);
      await assert.rejects(run(kind));
      assert.deepEqual(deleted, expected.slice(0, index + 1));
    }
  });
}

test('checks later pages before deciding absence and rejects partial reads', async () => {
  const first = () => Response.json({ success: true, result: [inventory[configs][0]], result_info: { page: 1, total_pages: 2 } });
  const { run, deleted } = fixture((path, method, query) => {
    if (method === 'GET') return query.get('page') === '1' ? first() : Response.json({ success: true, result: [inventory[configs][1]], result_info: { page: 2, total_pages: 2 } });
  });
  await run('hyperdrive');
  assert.deepEqual(deleted, targets.hyperdrive);
  await assert.rejects(fixture((path, method, query) => query.get('page') === '1' ? first() : Response.json({ success: false, result: [] })).run('hyperdrive'));
});

test('inconsistent pagination cannot prove absence', async () => {
  for (const result_info of ['invalid', { page: 2 }, { page: 1, total_pages: 2 }, { count: 1, total_count: 1, per_page: 50 }, { cursors: { after: 'next' } }]) {
    await assert.rejects(fixture(() => Response.json({ success: true, result: [], result_info })).run('worker'));
  }
});

test('an empty Neon inventory is sufficient to skip custom hostname cleanup without a zone', async () => {
  await cleanup('custom-hostnames', { ...env, CF_ZONE_ID: '' }, assert.fail, []);
});

test('neither HTTP failures, ambiguous 404s nor malformed responses count as success', async () => {
  for (const method of ['GET', 'DELETE']) {
    for (const response of [Response.json({ success: true, result: [] }, { status: 403 }), new Response('', { status: 404 }), new Response('not JSON')]) {
      await assert.rejects(fixture((path, verb) => verb === method ? response : undefined).run('worker'));
    }
  }
});

test('reject missing zones and unexpected Worker names', async () => {
  for (const [kind, key] of [['dns', 'MEDIA_ZONE_ID'], ['dns', 'CF_ZONE_ID'], ['custom-hostnames', 'CF_ZONE_ID'], ['worker', 'WORKER_NAME'], ['worker', 'EDGE_WORKER_NAME']]) {
    await assert.rejects(fixture().run(kind, { ...env, [key]: key.endsWith('NAME') ? `${env[key]}0` : '' }));
  }
});

test('CLI fails without leaking provider or request details', () => {
  const helper = new URL('../cloudflare-cleanup.mjs', import.meta.url);
  const script = `globalThis.fetch = async () => { throw new Error('private-error') }; process.argv[1] = ${JSON.stringify(helper.pathname)}; await import(${JSON.stringify(helper.href)});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', 'helper', 'worker'], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|api\.cloudflare\.com/);
});
