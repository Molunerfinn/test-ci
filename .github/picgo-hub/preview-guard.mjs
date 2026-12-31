import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateInputs } from './validate-inputs.mjs';

const repository = 'PicGo/picgo-hub';
const branchId = /^br-[a-z0-9-]+$/u;

export function verifyPull(pr, dispatch, state, closedAt) {
  if (pr.number !== Number(dispatch.pr_number) || pr.state !== state ||
      pr.base.repo.full_name !== repository || pr.head.repo.full_name !== repository ||
      pr.base.ref !== dispatch.target_branch || pr.head.ref !== dispatch.head_ref || pr.head.sha !== dispatch.head_sha ||
      (state === 'closed' && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(pr.closed_at) || (closedAt && closedAt !== pr.closed_at)))) {
    throw new Error('Stale or mismatched preview dispatch.');
  }
}

export function previewGeneration(result, number, expected) {
  const branches = result.branches.filter(({ name }) => name === `pr-${number}`);
  if (result.pagination?.cursor || branches.length > 1 || (branches.length && !branchId.test(branches[0].id))) {
    throw new Error('Cannot determine the preview generation.');
  }
  const generation = branches.length ? branches[0].id : 'absent';
  if (expected && generation !== expected) throw new Error('Preview generation changed.');
  return generation;
}

async function get(url, token) {
  if (!token) throw new Error('Missing API token.');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Cannot verify preview state.');
  return response.json();
}

async function guard(env) {
  const input = JSON.parse(env.DISPATCH);
  const closing = env.STATE === 'closed';
  validateInputs({
    kind: closing ? 'cleanup' : 'preview', requestId: input.request_id, eventName: input.event_name,
    headSha: input.head_sha, baseSha: input.base_sha, targetBranch: input.target_branch,
    prNumber: input.pr_number, headRef: input.head_ref, forcePages: input.force_pages,
  });
  const pr = await get(`https://api.github.com/repos/${repository}/pulls/${input.pr_number}`, env.GH_TOKEN);
  verifyPull(pr, input, env.STATE, env.CLOSED_AT);
  if (closing) appendFileSync(env.GITHUB_OUTPUT, `closed_at=${pr.closed_at}\n`);
  if (env.CHECK_GENERATION === 'true') {
    if (!env.NEON_PROJECT_ID || (!closing && !branchId.test(env.GENERATION))) throw new Error('Missing generation.');
    const project = encodeURIComponent(env.NEON_PROJECT_ID);
    const result = await get(`https://console.neon.tech/api/v2/projects/${project}/branches?search=pr-${input.pr_number}&limit=100`, env.NEON_API_KEY);
    const generation = previewGeneration(result, input.pr_number, env.GENERATION);
    appendFileSync(env.GITHUB_OUTPUT, `generation=${generation}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await guard(process.env);
  } catch {
    // Never include private response bodies, URLs, branch names or request details in public logs.
    console.error('::error::Cannot confirm the current preview. Discard stale events or retry after verification.');
    process.exitCode = 1;
  }
}
