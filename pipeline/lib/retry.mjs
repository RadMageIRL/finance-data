// Transient failures of the pipeline's GitHub reads (DATA_CONVENTIONS 22.11, amendment 4 to v0.8):
// the rule V3 follows for a file (22.5, amendment 2), applied to the GitHub REST API and to public
// release downloads. A network error, no complete answer within 60 seconds, or the status 408, 429
// or 500 to 599 is retried up to three times, after 2, 4 and 8 seconds; any other answer ends the
// request at once. Only requests that may be repeated go through `retrying`: a create, an upload, a
// publish or a dispatch is sent once, since a lost answer can hide a write that took place.

/** The waits in seconds before the retries (22.5, amendment 2; 22.11). */
export const RETRY_WAITS = [2, 4, 8];

/** A request without a complete answer within this many milliseconds failed (22.5). */
export const REQUEST_TIMEOUT_MS = 60_000;

export const pause = (seconds) => new Promise((res) => setTimeout(res, seconds * 1000));

/** A transient status (22.5, amendment 2): 408, 429 or 500 to 599. */
export const transientStatus = (status) => status === 408 || status === 429 || (status >= 500 && status <= 599);

/** Whether a request's result is a transient failure: a network failure or a transient status. */
export const isTransient = (r) => !r.ok && (r.network === true || transientStatus(r.status));

/**
 * One request through `fetchImpl`. Returns { ok: true, status, body } for a 2xx, where body is
 * `read(response)` (null for a 204); { ok: false, status } for any other status; { ok: false,
 * network: true, cause } when the request or its body fails or takes longer than `timeoutMs`.
 * Never throws.
 */
export async function request(fetchImpl, url, init, read, timeoutMs = REQUEST_TIMEOUT_MS) {
  try {
    const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) {
      await r.body?.cancel?.().catch(() => {});
      return { ok: false, status: r.status };
    }
    return { ok: true, status: r.status, body: r.status === 204 ? null : await read(r) };
  } catch (e) {
    return { ok: false, network: true, cause: String(e?.cause?.code ?? e?.name ?? 'error') };
  }
}

/**
 * `once()`, a request as above, repeated after each of `waits` while its result is a transient
 * failure. Returns the last result with `retries`, the number of repeats.
 */
export async function retrying(once, { waits = RETRY_WAITS, sleep = pause } = {}) {
  let r = await once();
  let retries = 0;
  while (isTransient(r) && retries < waits.length) {
    await sleep(waits[retries]);
    retries += 1;
    r = await once();
  }
  return { ...r, retries };
}

/** A failed result in words: "answered 403", "answered 502 after 3 retries", "failed with a network error (ECONNRESET)". */
export const failureText = (r) => {
  const how = r.network === true ? `failed with a network error${r.cause ? ` (${r.cause})` : ''}` : `answered ${r.status}`;
  return `${how}${r.retries ? ` after ${r.retries} ${r.retries === 1 ? 'retry' : 'retries'}` : ''}`;
};

/** The Error of a failed request, `transient` when its last result was a transient failure (22.11). */
export const requestError = (what, r) => Object.assign(new Error(`${what} ${failureText(r)}`), { transient: isTransient(r), status: r.status ?? null });

/**
 * A read with the retries of 22.11: the body of a 2xx (`read`, JSON by default), or a thrown
 * requestError named by `what`. The caller gives the fetch function: this folder has no network code.
 */
export async function readRetrying({ fetchImpl, url, init = {}, what, read = (r) => r.json(), waits, sleep }) {
  const r = await retrying(() => request(fetchImpl, url, init, read), { waits, sleep });
  if (!r.ok) throw requestError(what, r);
  return r.body;
}
