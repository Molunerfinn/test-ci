import assert from 'node:assert/strict';
import test from 'node:test';

import { removeDnsRecords, removeTenants } from '../cleanup-routing.mjs';

const distributionId = 'EPREVIEW';
const awsError = (code) => Object.assign(new Error(code), { code });

/** A CloudFront account where disabling takes one read to deploy and a certificate is in use until its tenant is gone. */
function account(tenants) {
  const calls = [];
  const certificates = new Map(tenants.map(({ id }) => [`arn:${id}`, []]));
  let inUse = 1;
  const aws = (args) => {
    const [, command] = args;
    const value = (flag) => args[args.indexOf(flag) + 1];
    calls.push(command);
    if (command === 'list-distribution-tenants') return { DistributionTenantList: tenants.map(({ id }) => ({ Id: id })) };
    if (command === 'list-certificates') return { CertificateSummaryList: [...certificates.keys()].map((CertificateArn) => ({ CertificateArn })) };
    if (command === 'list-tags-for-certificate') return { Tags: certificates.get(value('--certificate-arn')) };
    if (command === 'add-tags-to-certificate') {
      const tags = args.slice(args.indexOf('--tags') + 1).map((tag) => /^Key=(.*),Value=(.*)$/u.exec(tag));
      certificates.set(value('--certificate-arn'), tags.map(([, Key, Value]) => ({ Key, Value })));
      return {};
    }
    if (command === 'delete-certificate') {
      if (inUse-- > 0) throw awsError('ResourceInUseException');
      certificates.delete(value('--certificate-arn'));
      return {};
    }
    const index = tenants.findIndex(({ id }) => id === (command.startsWith('get') ? value('--identifier') : value('--id')));
    if (index === -1) throw awsError('EntityNotFound');
    const tenant = tenants[index];
    if (command === 'get-managed-certificate-details') return { ManagedCertificateDetails: { CertificateArn: `arn:${tenant.id}` } };
    if (command === 'get-distribution-tenant') {
      const Status = tenant.deploying ? 'InProgress' : 'Deployed';
      tenant.deploying = false;
      return { ETag: 'etag', DistributionTenant: { DistributionId: distributionId, Enabled: !tenant.disabled, Status, Parameters: [{ Name: 'edge', Value: tenant.edge }] } };
    }
    if (command === 'update-distribution-tenant') { tenant.disabled = true; tenant.deploying = true; return {}; }
    assert.equal(command, 'delete-distribution-tenant');
    assert.ok(tenant.disabled && !tenant.deploying);
    tenants.splice(index, 1);
    return {};
  };
  return { aws, calls, certificates, tenants };
}

const sleep = async () => {};

test('removes only the tenants and certificates of this pull request', async () => {
  const state = account([{ id: 'mine', edge: 'picgo-edge-pr-27' }, { id: 'other', edge: 'picgo-edge-pr-274' }]);
  assert.equal(await removeTenants({ pr: '27', distributionId, aws: state.aws, sleep }), 1);
  assert.deepEqual(state.tenants.map(({ id, disabled }) => [id, disabled]), [['other', undefined]]);
  assert.deepEqual([...state.certificates.keys()], ['arn:other']);
});

test('a second run still finds the certificate of a tenant the first run deleted', async () => {
  const state = account([{ id: 'mine', edge: 'picgo-edge-pr-27' }, { id: 'other', edge: 'picgo-edge-pr-274' }]);
  await assert.rejects(removeTenants({ pr: '27', distributionId, aws: state.aws, sleep, attempts: 3 }), /0 tenant\(s\) and 1 certificate/u);
  await removeTenants({ pr: '27', distributionId, aws: state.aws, sleep });
  assert.deepEqual([...state.certificates.keys()], ['arn:other']);
});

test('fails instead of reporting success while a tenant is still there or AWS refuses', async () => {
  const state = account([{ id: 'mine', edge: 'picgo-edge-pr-27' }]);
  await assert.rejects(removeTenants({ pr: '27', distributionId, aws: state.aws, sleep, attempts: 1 }), /run this cleanup again/u);
  await assert.rejects(removeTenants({ pr: '27', distributionId, sleep, aws: () => { throw awsError('AccessDenied'); } }), { code: 'AccessDenied' });
});

test('removes only the dedicated records under this pull request suffix', async () => {
  let records = [
    { id: 'mine', name: 'a.pr-27.routes.picgocloud.com', comment: 'picgo-binding:a' },
    { id: 'unmarked', name: 'b.pr-27.routes.picgocloud.com', comment: null },
    { id: 'other', name: 'a.pr-127.routes.picgocloud.com', comment: 'picgo-binding:a' },
    { id: 'site', name: 'picgocloud.com', comment: 'picgo-binding:a' },
  ];
  const fetch = async (url, { method }) => {
    if (method === 'DELETE') records = records.filter(({ id }) => !url.endsWith(`/${id}`));
    return Response.json({ success: true, result: records });
  };
  assert.equal(await removeDnsRecords({ pr: '27', zoneId: 'zone', token: 'token', fetch }), 1);
  assert.deepEqual(records.map(({ id }) => id), ['unmarked', 'other', 'site']);
  await assert.rejects(removeDnsRecords({ pr: '27', zoneId: 'zone', token: 'token', fetch: async () => Response.json({ success: false }, { status: 403 }) }), /HTTP 403/u);
});
