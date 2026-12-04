// Transient failures of the pipeline's GitHub reads (DATA_CONVENTIONS 22.11, amendment 4 to v0.8):
// reads of the GitHub REST API and of public release downloads retry a network error, a timeout
// or the status 408, 429 or 500 to 599 up to three times after 2, 4 and 8 seconds; writes that
// could take effect twice are sent once; the release job repeats its whole try and ends
// successfully when an earlier try already published its tag. The failure shapes are the ones of
// 2026-12-03 16:39Z (release, network error), 2026-12-04 00:38Z (assemble, 502 on a run's jobs)
// and the site builds' deployed-state reads. No test opens a network connection or really waits.
import { describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
import * as m1 from '../../../pipeline/lib/retry.mjs';
const { RETRY_WAITS, failureText, isTransient, readRetrying, request, requestError, retrying, transientStatus } = m1 as unknown as Loose;
import * as m2 from '../../../pipeline/bin/publication-facts.mjs';
const { readCollectFacts } = m2 as unknown as Loose;
import * as m3 from '../../../pipeline/bin/site-data.mjs';
const { downloadRelease, siteRuns } = m3 as unknown as Loose;
import * as m4 from '../../../pipeline/bin/watch.mjs';
const { readFacts, readPublicationFacts } = m4 as unknown as Loose;
import * as m5 from '../../../pipeline/bin/issues.mjs';
const { githubApi } = m5 as unknown as Loose;
import * as m6 from '../../../pipeline/bin/publish.mjs';
const { RELEASE_ASSETS, githubCall, release } = m6 as unknown as Loose;
import * as m7 from '../../../pipeline/lib/publication.mjs';
const { nextLog, releaseTag } = m7 as unknown as Loose;
import * as m8 from '../../../pipeline/lib/canonical.mjs';
const { canonicalJson } = m8 as unknown as Loose;
import * as m9 from '../../../pipeline/lib/site-build.mjs';
const { deployedState, runName } = m9 as unknown as Loose;
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const json = (v: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => v, text: async () => JSON.stringify(v), arrayBuffer: async () => Buffer.from(JSON.stringify(v)) });
const bytes = (b: Buffer) => ({ ok: true, status: 200, arrayBuffer: async () => b, text: async () => b.toString('utf8') });
const status = (s: number) => ({ ok: false, status: s });
const networkError = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
/** A fake sleep that records its waits. */
const sleeper = () => {
  const waits: number[] = [];
  const sleep = async (s: number) => {
    waits.push(s);
  };
  return { waits, sleep };
};
/** Answers each URL from a queue of outcomes (a response, a status number, or 'network'); the last outcome repeats. */
const scripted = (routes: Record<string, unknown[]>) => {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: Loose = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return status(404);
    const queue = routes[key]!;
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next === 'network') throw networkError();
    if (typeof next === 'number') return status(next);
    return next;
  };
  return { calls, fetchImpl };
};

describe('the retry rule of 22.11 (the transient failures of 22.5, amendment 2)', () => {
  it('counts a network failure and the status 408, 429 and 500 to 599 as transient, and nothing else', () => {
    expect(RETRY_WAITS).toEqual([2, 4, 8]);
    for (const s of [408, 429, 500, 502, 503, 504, 599]) expect(transientStatus(s)).toBe(true);
    for (const s of [200, 204, 301, 400, 401, 403, 404, 409, 422, 499, 600]) expect(transientStatus(s)).toBe(false);
    expect(isTransient({ ok: false, network: true })).toBe(true);
    expect(isTransient({ ok: false, status: 502 })).toBe(true);
    expect(isTransient({ ok: false, status: 403 })).toBe(false);
    expect(isTransient({ ok: true, status: 200 })).toBe(false);
  });

  it('repeats a transient failure after 2, 4 and 8 seconds and returns the first answer', async () => {
    for (const first of [502, 503, 500, 429, 408, 'network']) {
      const { waits, sleep } = sleeper();
      const { calls, fetchImpl } = scripted({ '/x': [first, json({ fine: true })] });
      expect(await readRetrying({ fetchImpl, url: 'https://api.github.com/x', what: 'GET /x', sleep })).toEqual({ fine: true });
      expect(waits).toEqual([2]);
      expect(calls).toHaveLength(2);
    }
    const { waits, sleep } = sleeper();
    const { fetchImpl } = scripted({ '/x': [502, 'network', 504, json(1)] });
    const r = await retrying(() => request(fetchImpl, 'https://api.github.com/x', {}, (res: Loose) => res.json()), { sleep });
    expect(r).toMatchObject({ ok: true, body: 1, retries: 3 });
    expect(waits).toEqual([2, 4, 8]);
  });

  it('gives up after the third retry when the failure persists, with an error marked transient that names the read', async () => {
    const { waits, sleep } = sleeper();
    const { calls, fetchImpl } = scripted({ '/jobs': [502] });
    const e = await readRetrying({ fetchImpl, url: 'https://api.github.com/repos/o/r/actions/runs/1/jobs', what: 'GitHub API GET /actions/runs/1/jobs', sleep }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe('GitHub API GET /actions/runs/1/jobs answered 502 after 3 retries');
    expect(e.transient).toBe(true);
    expect(calls).toHaveLength(4);
    expect(waits).toEqual([2, 4, 8]);
    const n = sleeper();
    const net = await readRetrying({ fetchImpl: scripted({ '/x': ['network'] }).fetchImpl, url: 'https://api.github.com/x', what: 'GitHub API GET /x', sleep: n.sleep }).catch((x: Error) => x);
    expect(net.message).toBe('GitHub API GET /x failed with a network error (ECONNRESET) after 3 retries');
  });

  it('throws at once on any other status, without a retry', async () => {
    for (const s of [400, 401, 403, 404, 422]) {
      const { waits, sleep } = sleeper();
      const { calls, fetchImpl } = scripted({ '/x': [s, json(1)] });
      await expect(readRetrying({ fetchImpl, url: 'https://api.github.com/x', what: 'GitHub API GET /x', sleep })).rejects.toThrow(`GitHub API GET /x answered ${s}`);
      expect(calls).toHaveLength(1);
      expect(waits).toEqual([]);
    }
    expect(requestError('GET /x', { ok: false, status: 403, retries: 0 }).transient).toBe(false);
    expect(failureText({ ok: false, status: 502, retries: 1 })).toBe('answered 502 after 1 retry');
  });

  it('ends a request without a complete answer within the timeout as a network failure, and a failed body read too', async () => {
    const hanging = (_url: string, init: Loose) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)));
    const r = await request(hanging, 'https://api.github.com/x', {}, (res: Loose) => res.json(), 20);
    expect(r).toEqual({ ok: false, network: true, cause: 'TimeoutError' });
    const broken = async () => ({ ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } });
    expect(await request(broken, 'https://api.github.com/x', {}, (res: Loose) => res.json())).toMatchObject({ ok: false, network: true });
    expect(await request(async () => ({ ok: true, status: 204 }), 'https://api.github.com/x', {}, () => { throw new Error('no body to read'); })).toEqual({ ok: true, status: 204, body: null });
  });
});

describe('the publication readers retry a transient failure (22.11)', () => {
  const S1 = '20261203T161755Z';
  const H1 = 'a'.repeat(64);
  const tag = releaseTag(S1, 47197985251, 1);
  const log = nextLog(null, null, { published_at: '2026-12-03T20:38:00Z', run: 'pub-47197985251-1', trigger: 'timer', dataset: { snapshot: S1, manifest_sha256: H1 }, release: tag, site_commit: 'b'.repeat(40), artifact: { files: 1, bytes: 1, sha256: 'c'.repeat(64) }, checker: { pass: 1, fail: 0, skip: 0 } });
  const routes = (jobs: unknown[]) => ({
    '/finance-data/releases?': [json([{ tag_name: tag, id: 468318179, draft: false, published_at: '2026-12-03T20:38:55Z', assets: [{ name: 'deployments.json', url: 'https://api.github.com/repos/RadMageIRL/finance-data/releases/assets/1' }] }])],
    '/releases/assets/1': [bytes(Buffer.from(canonicalJson(log)))],
    '/actions/runs/47197985251/jobs': jobs,
    '/actions/runs/47197985251': [json({ status: 'completed' })],
    '/finance/actions/workflows/pages.yml/runs': [json({ workflow_runs: [{ display_title: runName('data', { snapshot: S1, manifest_sha256: H1 }, tag), status: 'completed', conclusion: 'success' }] })],
  });

  it('reads the publication facts when the newest run\'s jobs answer 502 once (the 2026-12-04 00:38Z assemble)', async () => {
    const { waits, sleep } = sleeper();
    const { calls, fetchImpl } = scripted(routes([502, json({ jobs: [{ name: 'verify', conclusion: 'success' }] })]));
    const facts = await readCollectFacts({ token: 't', repository: 'RadMageIRL/finance-data', siteRepository: 'RadMageIRL/finance', fetchImpl, sleep });
    expect(facts.newestRun).toEqual({ completed: true, siteConclusion: 'success', verifyConclusion: 'success' });
    expect(facts.newestLog).toEqual(log);
    expect(waits).toEqual([2]);
    expect(calls.filter((c) => c.endsWith('/jobs?per_page=100'))).toHaveLength(2);
  });

  it('throws when the jobs answer 502 on every try, and at once when the read is refused', async () => {
    const a = sleeper();
    await expect(readCollectFacts({ token: 't', repository: 'RadMageIRL/finance-data', siteRepository: 'RadMageIRL/finance', fetchImpl: scripted(routes([502])).fetchImpl, sleep: a.sleep })).rejects.toThrow('GitHub API GET /repos/RadMageIRL/finance-data/actions/runs/47197985251/jobs answered 502 after 3 retries');
    expect(a.waits).toEqual([2, 4, 8]);
    const b = sleeper();
    await expect(readCollectFacts({ token: 't', repository: 'RadMageIRL/finance-data', siteRepository: 'RadMageIRL/finance', fetchImpl: scripted(routes([403])).fetchImpl, sleep: b.sleep })).rejects.toThrow(/jobs answered 403$/);
    expect(b.waits).toEqual([]);
  });

  it('reads the deployed state when a site run\'s jobs answer 502 once (the site builds of 2026-12-01 and 2026-12-03)', async () => {
    const { waits, sleep } = sleeper();
    const site = scripted({
      '/actions/workflows/pages.yml/runs': [json({ workflow_runs: [{ id: 7, display_title: runName('data', { snapshot: S1, manifest_sha256: H1 }, tag), conclusion: 'success', created_at: '2026-12-03T20:39:20Z' }] })],
      '/actions/runs/7/jobs': [502, 'network', json({ jobs: [{ name: 'deploy', conclusion: 'success' }] })],
    });
    const d = deployedState(await siteRuns({ token: 't', siteRepository: 'RadMageIRL/finance', fetchImpl: site.fetchImpl, sleep }));
    expect(d).toEqual({ dataset: { snapshot: S1, manifest_sha256: H1 }, release: tag, mode: 'data' });
    expect(waits).toEqual([2, 4]);
  });

  it('downloads a release asset again after a network error, and throws on a 404 without a retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmf-retry-'));
    try {
      const { waits, sleep } = sleeper();
      const dl = scripted({ '/SHA256SUMS': ['network', bytes(Buffer.from('sums'))], '/artifact.tar.gz': [bytes(Buffer.from('tar'))], '/deployments.json': [bytes(Buffer.from('log'))], '/manifest.json': [bytes(Buffer.from('m'))] });
      await downloadRelease({ releaseRepository: 'RadMageIRL/finance-data', tag, dir, fetchImpl: dl.fetchImpl, sleep });
      expect(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')).toBe('sums');
      expect(waits).toEqual([2]);
      const gone = sleeper();
      await expect(downloadRelease({ releaseRepository: 'RadMageIRL/finance-data', tag, dir, fetchImpl: scripted({}).fetchImpl, sleep: gone.sleep })).rejects.toThrow(`release asset SHA256SUMS of ${tag} answered 404`);
      expect(gone.waits).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the watcher its facts after a transient failure, and a public file that stays unreadable counts as unreadable', async () => {
    const a = sleeper();
    const w = scripted({ '/actions/workflows/collect.yml/runs': [503, json({ workflow_runs: [] })], '/actions/workflows/collect.yml': [json({ state: 'active' })], 'repos/RadMageIRL/finance-data': [json({ pushed_at: '2026-12-04T12:38:00Z' })] });
    const facts = await readFacts({ token: 't', repository: 'RadMageIRL/finance-data', now: '2026-12-04T14:47:00Z', fetchImpl: w.fetchImpl, sleep: a.sleep });
    expect(facts.workflow).toEqual({ state: 'active' });
    expect(a.waits).toEqual([2]);
    const b = sleeper();
    const pub = scripted({
      '/finance-data/releases?': [502, json([{ tag_name: tag, id: 468318179, draft: false, published_at: '2026-12-03T20:38:55Z', assets: [{ name: 'deployments.json', url: 'https://api.github.com/repos/RadMageIRL/finance-data/releases/assets/1' }] }])],
      '/releases/assets/1': ['network', bytes(Buffer.from(canonicalJson(log)))],
      'example.test/econ/manifest.json': [503, json({ health: {} })],
      'example.test/econ/status/deployments.json': [502],
    });
    const p = await readPublicationFacts({ token: 't', repository: 'RadMageIRL/finance-data', publicBase: 'https://example.test/econ/', fetchImpl: pub.fetchImpl, sleep: b.sleep });
    expect(p.newest.tag).toBe(tag);
    expect(p.manifest).toEqual({ health: {} });
    expect(p.deployedLog).toBeNull();
    expect(pub.calls.filter((c) => c.endsWith('status/deployments.json'))).toHaveLength(4);
  });
});

describe('writes are repeated only when repeating them changes nothing more (22.11)', () => {
  it('retries an issue read, edit and close, and sends an issue create once', async () => {
    const { sleep } = sleeper();
    const ok = scripted({ '/issues?state=open': [502, json([])], '/issues/7': [503, json({ number: 7 })] });
    const api = githubApi({ token: 't', repository: 'RadMageIRL/finance-data', fetchImpl: ok.fetchImpl, sleep });
    expect(await api.listOpen()).toEqual([]);
    expect(await api.close(7)).toEqual({ number: 7 });
    expect(ok.calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(2);
    const bad = scripted({ '/issues': ['network', json({ number: 8 })] });
    const e = await githubApi({ token: 't', repository: 'RadMageIRL/finance-data', fetchImpl: bad.fetchImpl, sleep }).create({ title: 'x', body: 'y' }).catch((x: Error) => x);
    expect(e.message).toBe('GitHub API POST /issues failed with a network error (ECONNRESET)');
    expect(e.transient).toBe(true);
    expect(bad.calls).toHaveLength(1);
  });

  it('retries a publication read and a delete, ends a delete answered 404 after a retry, and sends a create, upload, publish or dispatch once', async () => {
    const { waits, sleep } = sleeper();
    const f = scripted({ '/releases?per_page': [502, json([])], '/releases/5': [502, 404], '/releases/6': [404], '/dispatches': [502], '/releases/9/assets': ['network'], '/releases/9': [502] });
    const call = githubCall({ token: 't', repo: 'RadMageIRL/finance-data', fetchImpl: f.fetchImpl, sleep });
    expect(await call('GET', '/releases?per_page=100&page=1')).toEqual([]);
    expect(await call('DELETE', '/releases/5')).toBeNull();
    await expect(call('DELETE', '/releases/6')).rejects.toThrow('GitHub API DELETE /releases/6 answered 404');
    expect(waits).toEqual([2, 2]);
    for (const [method, url] of [['POST', '/actions/workflows/pages.yml/dispatches'], ['POST', 'https://uploads.github.com/repos/RadMageIRL/finance-data/releases/9/assets?name=SHA256SUMS'], ['PATCH', '/releases/9']]) {
      const before = f.calls.length;
      const e = await call(method, url, { x: 1 }).catch((x: Error) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e.transient).toBe(true);
      expect(f.calls.length - before).toBe(1);
    }
    expect(waits).toEqual([2, 2]);
  });
});

describe('the release job repeats its whole try after a transient failure (22.11)', () => {
  const info = { tag: 'data-20261203T161755Z-47152857760-1', mode: 'timer', dataset: { snapshot: '20261203T161755Z', manifest_sha256: 'a'.repeat(64) }, site_commit: 'b'.repeat(40), artifact: { files: 1, bytes: 1, sha256: 'c'.repeat(64) } };
  const assets = { SHA256SUMS: Buffer.from('sums!'), 'artifact.tar.gz': Buffer.from('a tar archive'), 'deployments.json': Buffer.from('{"log":1}'), 'manifest.json': Buffer.from('{}') };
  const transient = (m: string) => Object.assign(new Error(m), { transient: true });
  /** A fake release API over a list of releases; `fail` decides per call whether it fails. */
  const fakeApi = (fail: (what: string, n: number) => Error | null, start: Loose[] = []) => {
    const releases: Loose[] = structuredClone(start);
    const calls: string[] = [];
    let next = 100;
    let n = 0;
    const step = (what: string) => {
      calls.push(what);
      n += 1;
      const e = fail(what, n);
      if (e) throw e;
    };
    const api = {
      listReleases: async () => { step('list'); return structuredClone(releases); },
      deleteRelease: async (id: number) => { step(`delete ${id}`); releases.splice(releases.findIndex((r) => r.id === id), 1); },
      createDraft: async (o: Loose) => { step(`draft ${o.tag}`); const r = { id: next++, tag_name: o.tag, draft: true, assets: [] as Loose[] }; releases.push(r); return { id: r.id }; },
      uploadAsset: async (id: number, name: string, b: Buffer) => { releases.find((r) => r.id === id)!.assets.push({ name, size: b.length }); step(`upload ${id} ${name}`); },
      publish: async (id: number) => { releases.find((r) => r.id === id)!.draft = false; step(`publish ${id}`); },
    };
    return { api, calls, releases };
  };

  it('starts again after a network error during an upload (the 2026-12-03 16:39Z release), deleting its own partial draft', async () => {
    const { waits, sleep } = sleeper();
    const lines: string[] = [];
    const { api, calls, releases } = fakeApi((what) => (what === 'upload 100 artifact.tar.gz' ? transient('GitHub API POST /releases/100/assets failed with a network error (ECONNRESET)') : null), [{ id: 1, draft: false, tag_name: 'data-20261203T001754Z-47004848166-1', assets: [] }]);
    const r = await release({ api, info, assets, sleep, log: (l: string) => lines.push(l) });
    expect(r).toEqual({ id: 101, tag: info.tag, already: false });
    expect(calls).toEqual(['list', `draft ${info.tag}`, 'upload 100 SHA256SUMS', 'upload 100 artifact.tar.gz', 'list', 'delete 100', `draft ${info.tag}`, ...RELEASE_ASSETS.map((n: string) => `upload 101 ${n}`), 'publish 101']);
    expect(releases.map((x) => [x.id, x.draft])).toEqual([[1, false], [101, false]]);
    expect(waits).toEqual([2]);
    expect(lines).toEqual(['publish release: GitHub API POST /releases/100/assets failed with a network error (ECONNRESET); the release job tries again in 2 s (22.11)']);
  });

  it('ends successfully when the publish answer was lost but the release is published with its four assets', async () => {
    const { sleep } = sleeper();
    const { api, calls, releases } = fakeApi((what) => (what === 'publish 100' ? transient('GitHub API PATCH /releases/100 failed with a network error (ECONNRESET)') : null));
    expect(await release({ api, info, assets, sleep })).toEqual({ id: 100, tag: info.tag, already: true });
    expect(calls.slice(-2)).toEqual(['publish 100', 'list']);
    expect(releases).toHaveLength(1);
  });

  it('throws when its published tag holds other assets, on a failure that is not transient, and after the third retry', async () => {
    const wrong = fakeApi(() => null, [{ id: 3, draft: false, tag_name: info.tag, assets: RELEASE_ASSETS.map((name: string) => ({ name, size: 1 })) }]);
    await expect(release({ api: wrong.api, info, assets, sleep: sleeper().sleep })).rejects.toThrow(`the release ${info.tag} is already published, with the assets`);
    expect(wrong.calls).toEqual(['list']);
    const refused = fakeApi((what) => (what.startsWith('draft') ? Object.assign(new Error('GitHub API POST /releases answered 422'), { transient: false }) : null));
    const a = sleeper();
    await expect(release({ api: refused.api, info, assets, sleep: a.sleep })).rejects.toThrow('answered 422');
    expect(a.waits).toEqual([]);
    const flaky = fakeApi((what) => (what === 'list' ? transient('GitHub API GET /releases answered 502 after 3 retries') : null));
    const b = sleeper();
    await expect(release({ api: flaky.api, info, assets, sleep: b.sleep })).rejects.toThrow('answered 502 after 3 retries');
    expect(b.waits).toEqual([2, 4, 8]);
    expect(flaky.calls).toEqual(['list', 'list', 'list', 'list']);
  });
});
