import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function id(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(value)) throw new Error('Missing or invalid identifier.');
  return value;
}

export async function cleanup(kind, env, request, records) {
  const pr = env.PR_NUMBER;
  if (!/^[1-9]\d{0,9}$/u.test(pr) || env.WORKER_NAME !== `picgo-worker-pr-${pr}` || env.EDGE_WORKER_NAME !== `picgo-edge-pr-${pr}` ||
      env.PR_MEDIA_DOMAIN !== `pr-${pr}.picgocloud.com`) throw new Error('Unexpected preview target.');

  async function api(method, path) {
    if (!env.CF_API_TOKEN?.trim()) throw new Error('Missing Cloudflare token.');
    const response = await request(`https://api.cloudflare.com/client/v4/${path}`, {
      method, headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Cloudflare request failed.');
    const body = await response.json();
    if (body?.success !== true) throw new Error('Unconfirmed Cloudflare operation.');
    return body;
  }

  // Only a successful, complete list can establish absence. A failed DELETE (including a 404) must be retried.
  async function list(path, fields, filters = {}) {
    const rows = [];
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({ ...filters, page, per_page: 50 });
      const { result, result_info: info } = await api('GET', `${path}?${params}`);
      if (!Array.isArray(result) || result.some(row => fields.some(key => typeof row?.[key] !== 'string' || !row[key]))) {
        throw new Error('Invalid Cloudflare inventory.');
      }
      rows.push(...result);
      if (info == null && page === 1) return rows; // Some collections are unpaginated.
      if (!info || typeof info !== 'object' || Array.isArray(info) || info.cursor || info.cursors?.after ||
          (info.page !== undefined && info.page !== page) || (info.count !== undefined && info.count !== result.length) ||
          (info.total_count !== undefined && !Number.isSafeInteger(info.total_count))) throw new Error('Invalid Cloudflare page.');
      const pages = info.total_pages ?? (info.total_count === undefined ? 1 : Math.ceil(info.total_count / (info.per_page ?? 50)));
      if (!Number.isSafeInteger(pages) || pages < 0 || (!result.length && page < pages)) throw new Error('Invalid Cloudflare page count.');
      if (page >= pages) {
        if (page > Math.max(1, pages) || (info.total_count !== undefined && rows.length !== info.total_count)) {
          throw new Error('Incomplete Cloudflare inventory.');
        }
        return rows;
      }
    }
  }

  if (kind === 'custom-hostnames') {
    if (!Array.isArray(records) || records.some(row => !row?.providerHostnameId || !row.hostname)) throw new Error('Invalid preview inventory.');
    if (!records.length) return;
    const zone = `zones/${id(env.CF_ZONE_ID)}`;
    const hosts = await list(`${zone}/custom_hostnames`, ['id', 'hostname']);
    const matches = hosts.filter(host => host.custom_origin_server === env.PR_MEDIA_DOMAIN &&
      records.some(row => row.providerHostnameId === host.id && row.hostname === host.hostname));
    if (!matches.length) return;
    const routes = await list(`${zone}/workers/routes`, ['id', 'pattern'], { match: 'all' });
    for (const host of matches) {
      // Keep the matching hostname until both routes are gone, so a retry can still establish ownership.
      for (const route of routes) {
        if ((route.pattern === `${host.hostname}/*` && route.script === env.WORKER_NAME) ||
            (route.pattern === `${host.hostname}/m/*` && route.script === env.EDGE_WORKER_NAME)) {
          await api('DELETE', `${zone}/workers/routes/${id(route.id)}`);
        }
      }
      await api('DELETE', `${zone}/custom_hostnames/${id(host.id)}`);
    }
    return;
  }

  const account = `accounts/${id(env.CF_ACCOUNT_ID)}`;
  if (kind === 'hyperdrive') {
    const path = `${account}/hyperdrive/configs`;
    for (const config of await list(path, ['id', 'name'])) {
      if (config.name === `picgo-pr-${pr}`) await api('DELETE', `${path}/${id(config.id)}`);
    }
  } else if (kind === 'worker') {
    const path = `${account}/workers/scripts`;
    const scripts = await list(path, ['id']);
    for (const name of [env.WORKER_NAME, env.EDGE_WORKER_NAME]) {
      if (scripts.some(script => script.id === name)) await api('DELETE', `${path}/${name}`);
    }
  } else if (kind === 'dns') {
    if (env.PR_PORTAL_DOMAIN !== `pr-${pr}-dev-cloud.picgo.app` || env.PR_ADMIN_DOMAIN !== `pr-${pr}-dev-admin.picgo.app`) {
      throw new Error('Unexpected Pages target.');
    }
    const app = id(env.CF_ZONE_ID);
    const media = id(env.MEDIA_ZONE_ID);
    for (const [zone, name, project] of [[app, env.PR_PORTAL_DOMAIN, 'picgo-portal'], [app, env.PR_ADMIN_DOMAIN, 'picgo-admin'], [media, env.PR_MEDIA_DOMAIN]]) {
      if (project) {
        const path = `${account}/pages/projects/${project}/domains`;
        const domains = await list(path, ['name']);
        if (domains.some(domain => domain.name === name)) await api('DELETE', `${path}/${name}`);
      }
      const path = `zones/${zone}/dns_records`;
      for (const record of await list(path, ['id', 'name', 'type'], { type: 'CNAME', name })) {
        if (record.type === 'CNAME' && record.name === name) await api('DELETE', `${path}/${id(record.id)}`);
      }
    }
  } else throw new Error('Unknown cleanup job.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const kind = process.argv[2];
    const records = kind === 'custom-hostnames' ? JSON.parse(readFileSync(0, 'utf8')) : undefined;
    await cleanup(kind, process.env, fetch, records);
  } catch {
    console.error('::error::Cloudflare cleanup could not be confirmed. Retain the preview branch and retry.');
    process.exitCode = 1;
  }
}
