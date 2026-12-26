// A registry version that ages out of the window (DATA_CONVENTIONS 17.6, 22.5 check 8 and 22.9,
// amendment 5 to v0.8; the publications refused on 2026-12-26). Stage C runs write a store whose
// second snapshot was built from an earlier registry version. When that snapshot leaves the 35 day
// window, the manifest of a snapshot still in the window keeps naming the earlier copy, so the copy
// stays in live/, and the independent checker's publication mode accepts it. A copy that nothing in
// the window names is still refused. No test opens a network connection.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
import * as m1 from '../../../pipeline/bin/collect.mjs';
const { collect, collectStageC, runChecker } = m1 as unknown as Loose;
import * as m2 from '../../../pipeline/bin/state-op.mjs';
const { operate } = m2 as unknown as Loose;
import * as m3 from '../../../pipeline/lib/fixture-transport.mjs';
const { effrRawRecord, fixtureRequest, loadRawFixtures, makeFixtureTransport } = m3 as unknown as Loose;
import * as m4 from '../../../pipeline/bin/fixture-scenario.mjs';
const { debtDay, effrDay, loadInputs } = m4 as unknown as Loose;
import * as m5 from '../../../pipeline/bin/publish.mjs';
const { assemble } = m5 as unknown as Loose;
import * as m6 from '../../../pipeline/lib/canonical.mjs';
const { canonicalJson, sha256Hex } = m6 as unknown as Loose;
import * as m7 from '../../../pipeline/lib/calendar.mjs';
const { addDays, makeCalendar } = m7 as unknown as Loose;
import * as m8 from '../../../pipeline/lib/rules.mjs';
const { registryCopyPath } = m8 as unknown as Loose;

const dirs: string[] = [];
const newDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'rmf-expiry-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}, 120_000);

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const passing = () => ({ pass: 1, fail: 0, skip: 0 });
const current = loadInputs();
/** The same registry with another terms check date: an edit within v0.8 (22.9, I44). */
const earlier = { ...current, registry: structuredClone(current.registry) };
earlier.registry.sources.fiscaldata.terms_checked = '2026-11-19';
const hashOf = (inputs: Loose) => sha256Hex(canonicalJson(inputs.registry));
const EARLIER = registryCopyPath(hashOf(earlier));

describe('a registry version that ages out of the 35 day window (17.6, 22.5 check 8, amendment 5)', () => {
  // The first snapshot (significant, never pruned) and the third record the current registry; the
  // second records the earlier one. The fourth run is more than 35 days after the second but not
  // after the third; the last is more than 35 days after the third too, and in the next year, so
  // its notice file is a new one (22.9: `{year}`) beside the one the older manifests name.
  const FIRST = '2026-11-16T16:17:00Z';
  const SECOND = '2026-11-17T14:17:00Z';
  const THIRD = '2026-11-20T14:17:00Z';
  const FOURTH = '2026-12-23T14:17:00Z';
  const LAST = '2027-01-05T14:17:00Z';
  let before = '';
  let after = '';
  let later = '';

  beforeAll(async () => {
    const AUTH = { LIVE_COLLECTION_AUTHORIZED: 'true' };
    const state = newDir();
    const data = loadRawFixtures();
    const calendar = makeCalendar(current.holidays);
    let day = '2026-11-12';
    /** Adds the EFFR and debt records of every business day after the last one, up to `end`. */
    const until = (end: string) => {
      for (day = addDays(day, 1); day <= end; day = addDays(day, 1)) {
        if (!calendar.isBusinessDay(day)) continue;
        data.effr.push(effrRawRecord(effrDay(day)));
        data.debt.push(debtDay(data.debt[data.debt.length - 1], day, 1_000_000));
      }
      day = end;
    };
    const request = () => fixtureRequest(makeFixtureTransport(data));
    const run = (id: string, at: string, inputs: Loose) => collectStageC({ root: newDir(), state, run: id, trigger: 'schedule', env: AUTH, transportRequest: request(), clock: () => at, transportClock: () => new Date(at), wait: async () => {}, validate: passing, validateStore: passing, inputs });

    await collect({ mode: 'live', root: newDir(), responses: newDir(), state, run: 'e1', env: AUTH, transportRequest: request(), clock: () => FIRST, transportClock: () => new Date(FIRST), wait: async () => {}, inputs: current });
    const manifestSha256 = sha256Hex(readFileSync(join(state, 'unpublished', 'e1', 'live', 'manifest.json'), 'utf8'));
    await operate({ op: 'promote', state, root: newDir(), run: 'p1', actor: 'example-maintainer', permission: 'maintain', checkedAt: '2026-11-16T16:30:00Z', now: '2026-11-16T16:30:00Z', clock: () => '2026-11-16T16:30:00Z', validate: passing, inputs: current, manifestSha256, decision: { brief: 'docs/P26_STAGE_B_ACCEPTANCE_STAGE_C.md', decided_on: '2026-11-16' } });
    until('2026-11-13');
    expect((await run('e2', SECOND, earlier)).outcome).toBe('published');
    until('2026-11-19');
    expect((await run('e3', THIRD, current)).outcome).toBe('published');
    before = newDir();
    cpSync(state, before, { recursive: true });
    until('2026-12-22');
    expect((await run('e4', FOURTH, current)).outcome).toBe('published');
    after = newDir();
    cpSync(state, after, { recursive: true });
    until('2027-01-04');
    expect((await run('e5', LAST, current)).outcome).toBe('published');
    later = state;
  }, 600_000);

  const live = (state: string, path = '') => join(state, 'root', 'live', path);
  const recorded = (state: string) => new Set(readdirSync(live(state, 'snapshots')).map((f) => json(live(state, `snapshots/${f}`)).run.registry_sha256));
  /** The production command line's V2c on the accepted window: the real checker, no earlier release. */
  const publish = (state: string) => {
    const seen: Loose[] = [];
    const r = assemble({
      storeDir: state, mode: 'timer', input: null, runId: 900, attempt: 1, now: '2027-01-05T14:37:00Z', facts: null, siteCommit: 'a'.repeat(40), deployed: null, validateState: passing, outDir: newDir(),
      validatePublication: (tree: string, s: string) => {
        const c = runChecker(['--publication', tree, '--state', s]);
        seen.push(c);
        return c;
      },
    });
    return { ...r, checker: seen[0], p8: (seen[0]?.failures ?? []).filter((f: string) => f.startsWith('FAIL P8 ')) };
  };

  it('keeps the earlier copy in live/ after its snapshot left, because a manifest in the window names it, and no longer lists it', () => {
    expect([...recorded(before)].sort()).toEqual([hashOf(current), hashOf(earlier)].sort());
    expect(json(live(before, 'manifest.json')).rules.registry_versions).toEqual([{ path: EARLIER, sha256: hashOf(earlier) }]);
    expect([...recorded(after)]).toEqual([hashOf(current)]);
    expect(json(live(after, 'manifest.json')).rules.registry_versions).toEqual([]);
    // 9 and 17.6: the third snapshot's cached manifest still finds every file it names.
    expect(existsSync(live(after, EARLIER))).toBe(true);
    const third = readdirSync(join(after, 'root', 'archive', 'manifests')).map((f) => json(join(after, 'root', 'archive', 'manifests', f))).find((m: Loose) => m.generated_at === THIRD) as Loose;
    expect(existsSync(live(after, third.snapshot.path))).toBe(true);
    for (const r of [third.rules.registry, third.rules.holidays, third.rules.notice, ...third.rules.registry_versions]) expect(existsSync(live(after, r.path)), r.path).toBe(true);
  });

  it('drops the earlier copy once no manifest in the window names it, and keeps the older notice file while one does', () => {
    expect(existsSync(live(later, EARLIER))).toBe(false);
    expect(existsSync(join(later, 'root', 'archive', 'files', EARLIER))).toBe(true);
    expect(readdirSync(live(after, 'notices'))).toHaveLength(1);
    expect(readdirSync(live(later, 'notices'))).toHaveLength(2);
  });

  it('publishes before the expiry, after it and in the next year through the independent checker', () => {
    for (const state of [before, after, later]) {
      const r = publish(state);
      expect(r.checker.failures).toEqual([]);
      expect(r.outcome).toBe('assembled');
    }
  }, 600_000);

  it('refuses a registry copy that nothing in the window names', () => {
    const state = newDir();
    cpSync(after, state, { recursive: true });
    const stray = structuredClone(current.registry);
    stray.sources.fiscaldata.terms_checked = '2026-11-18';
    const text = canonicalJson(stray);
    const path = registryCopyPath(sha256Hex(text));
    for (const root of [live(state), join(state, 'root', 'archive', 'files')]) {
      mkdirSync(join(root, 'registry'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const r = publish(state);
    expect(r.outcome).toBe('refused-v2');
    expect(r.p8).toHaveLength(1);
    expect(r.p8[0]).toContain(path);
    expect(r.p8[0]).not.toContain(EARLIER);
  }, 600_000);

  it('refuses the earlier copy again when only manifests of snapshots outside the window name it', () => {
    const state = newDir();
    cpSync(later, state, { recursive: true });
    cpSync(join(state, 'root', 'archive', 'files', EARLIER), live(state, EARLIER));
    const r = publish(state);
    expect(r.outcome).toBe('refused-v2');
    expect(r.p8).toHaveLength(1);
    expect(r.p8[0]).toContain(EARLIER);
  }, 600_000);
});
