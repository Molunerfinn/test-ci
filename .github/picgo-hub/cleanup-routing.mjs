// Removes what a closed pull request's Worker created for custom domain routing outside its own database:
// the dedicated DNS records, and the CloudFront tenants and certificates of the distribution previews share.
// Logs are public, so customer hostnames and provider responses are never printed.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MEDIA_ZONE = 'picgocloud.com';
const DISTRIBUTION_TAG = 'picgo:custom-domain-distribution';
const EDGE_TAG = 'picgo:preview-edge';
const KEY_TYPES = ['RSA_1024', 'RSA_2048', 'RSA_3072', 'RSA_4096', 'EC_prime256v1', 'EC_secp384r1', 'EC_secp521r1'];

export async function removeDnsRecords({ pr, zoneId, token, fetch = globalThis.fetch }) {
  const suffix = `.pr-${pr}.routes.${MEDIA_ZONE}`;
  const base = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`;
  const call = async (url, method = 'GET') => {
    const response = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` } });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success !== true) throw new Error(`Cloudflare DNS ${method} failed (HTTP ${response.status})`);
    return payload.result;
  };
  let removed = 0;
  for (;;) {
    const records = await call(`${base}?${new URLSearchParams({ type: 'CNAME', 'name.endswith': suffix, per_page: '100' })}`);
    // Check the name again: a filter the API ignored must not widen what gets deleted.
    const owned = records.filter(({ name, comment }) => name.endsWith(suffix) && comment?.startsWith('picgo-binding:'));
    if (!owned.length) return removed;
    for (const { id } of owned) await call(`${base}/${id}`, 'DELETE');
    removed += owned.length;
  }
}

function awsCli(args) {
  try {
    const output = execFileSync('aws', [...args, '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return output.trim() ? JSON.parse(output) : {};
  } catch (error) {
    const code = /\(([A-Za-z]+)\) when calling/u.exec(String(error.stderr))?.[1] ?? 'unknown error';
    throw Object.assign(new Error(`aws ${args[0]} ${args[1]} failed: ${code}`), { code });
  }
}

const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function removeTenants({ pr, distributionId, aws = awsCli, sleep = sleepFor, attempts = 60 }) {
  const edge = `picgo-edge-pr-${pr}`;
  const unless = (codes, run) => {
    try { return run(); } catch (error) { if (codes.includes(error.code)) return null; throw error; }
  };
  const read = (id) => unless(['EntityNotFound'], () => aws(['cloudfront', 'get-distribution-tenant', '--identifier', id]));
  const { DistributionTenantList = [] } = aws(['cloudfront', 'list-distribution-tenants', '--association-filter', `DistributionId=${distributionId}`]);

  const pending = new Set();
  const certificates = new Set();
  // Certificates whose tenant is already gone, from an earlier run or from the PR Worker itself.
  const { CertificateSummaryList = [] } = aws(['acm', 'list-certificates', '--region', 'us-east-1', '--includes', `managedBy=CLOUDFRONT,keyTypes=${KEY_TYPES.join(',')}`]);
  for (const { CertificateArn: arn } of CertificateSummaryList) {
    const { Tags = [] } = unless(['ResourceNotFoundException'], () => aws(['acm', 'list-tags-for-certificate', '--region', 'us-east-1', '--certificate-arn', arn])) ?? {};
    if ([[DISTRIBUTION_TAG, distributionId], [EDGE_TAG, edge]].every(([key, value]) => Tags.some(({ Key, Value }) => Key === key && Value === value))) certificates.add(arn);
  }
  for (const { Id } of DistributionTenantList) {
    const current = read(Id);
    const tenant = current?.DistributionTenant;
    if (tenant?.DistributionId !== distributionId || !tenant.Parameters?.some(({ Name, Value }) => Name === 'edge' && Value === edge)) continue;
    const managed = unless(['EntityNotFound'], () => aws(['cloudfront', 'get-managed-certificate-details', '--identifier', Id]));
    const arn = managed?.ManagedCertificateDetails?.CertificateArn;
    if (arn) {
      // The credentials may only delete certificates carrying this tag.
      aws(['acm', 'add-tags-to-certificate', '--region', 'us-east-1', '--certificate-arn', arn, '--tags', `Key=${DISTRIBUTION_TAG},Value=${distributionId}`, `Key=${EDGE_TAG},Value=${edge}`]);
      certificates.add(arn);
    }
    pending.add(Id);
  }
  const removed = pending.size;

  // A tenant must be disabled and redeployed before deletion, and its certificate stays in use for a while after that.
  for (let attempt = 0; pending.size || certificates.size; attempt++) {
    if (attempt === attempts) throw new Error(`${pending.size} tenant(s) and ${certificates.size} certificate(s) are still being removed; run this cleanup again`);
    if (attempt) await sleep(15_000);
    for (const id of pending) {
      const current = read(id);
      if (!current) { pending.delete(id); continue; }
      const { DistributionTenant: tenant, ETag } = current;
      const busy = ['InvalidIfMatchVersion', 'PreconditionFailed', 'ResourceNotDisabled'];
      if (tenant.Enabled) unless(busy, () => aws(['cloudfront', 'update-distribution-tenant', '--id', id, '--if-match', ETag, '--no-enabled']));
      else if (tenant.Status === 'Deployed' && unless(busy, () => aws(['cloudfront', 'delete-distribution-tenant', '--id', id, '--if-match', ETag]))) pending.delete(id);
    }
    if (pending.size) continue;
    for (const arn of certificates) {
      const done = unless(['ResourceInUseException', 'ConflictException'], () => unless(['ResourceNotFoundException'],
        () => aws(['acm', 'delete-certificate', '--region', 'us-east-1', '--certificate-arn', arn])) ?? {});
      if (done) certificates.delete(arn);
    }
  }
  return removed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_NUMBER: pr = '', MEDIA_ZONE_ID: zoneId, CF_API_TOKEN: token, PREVIEW_DISTRIBUTION_ID: distributionId } = process.env;
  if (!/^[1-9][0-9]*$/u.test(pr) || !zoneId || !token || !distributionId) throw new Error('Preview routing cleanup is not configured');
  const results = await Promise.allSettled([
    removeDnsRecords({ pr, zoneId, token }).then((count) => console.log(`Removed ${count} dedicated DNS record(s).`)),
    removeTenants({ pr, distributionId }).then((count) => console.log(`Removed ${count} CloudFront tenant(s).`)),
  ]);
  for (const { reason } of results.filter(({ status }) => status === 'rejected')) {
    console.log(`::error::${reason.message}`);
    process.exitCode = 1;
  }
}
