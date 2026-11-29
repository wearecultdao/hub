export function retryDelayMs(response, attempt, now = Date.now(), baseDelayMs = 1000) {
  const retryAfter = response?.headers?.get("retry-after");
  let serverDelay = 0;
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    serverDelay = Number.isFinite(seconds)
      ? Math.max(0, seconds * 1000)
      : Math.max(0, Date.parse(retryAfter) - now) || 0;
  }
  if (response?.status === 429) {
    const reset = Number(response.headers?.get("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) {
      const resetDelay = reset > 1e12 ? reset - now : reset > 1e9 ? reset * 1000 - now : reset;
      serverDelay = Math.max(serverDelay, resetDelay);
    }
  }
  const minimum = response?.status === 429 ? Math.max(5000, baseDelayMs) : baseDelayMs;
  return Math.max(serverDelay, Math.min(30000, minimum * 2 ** attempt));
}

export function createJsonClient({
  fetchImpl = (...args) => fetch(...args),
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now = () => Date.now(),
  intervalMs = 500,
  attempts: defaultAttempts = 3,
  timeoutMs = 9000,
  retryBaseMs = 1000,
  maxCooldownWaitMs = 30000,
  skipQueuedCooldown = false
} = {}) {
  const origins = new Map();

  return function requestJson(url, { attempts = defaultAttempts, timeout = timeoutMs, onRetry } = {}) {
    const parsed = new URL(url);
    const paced = parsed.hostname === "blockscout.com" || parsed.hostname.endsWith(".blockscout.com")
      || parsed.hostname === "api.routescan.io";
    const state = origins.get(parsed.origin) || { tail: Promise.resolve(), availableAt: 0 };
    if (paced) origins.set(parsed.origin, state);

    const run = async () => {
      const pausedError = () => {
        const error = new Error(`${parsed.hostname}: explorer paused for ${Math.max(1, Math.ceil((state.availableAt - now()) / 1000))}s; using available data`);
        error.code = "EXPLORER_COOLDOWN";
        error.status = state.status || 429;
        error.retryAt = state.availableAt;
        return error;
      };
      if (paced && skipQueuedCooldown && state.retryNotBefore > now()) throw pausedError();
      let lastError;
      let waitedMs = 0;
      for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
        const wait = state.availableAt - now();
        if (wait > Math.max(0, maxCooldownWaitMs - waitedMs)) {
          throw pausedError();
        }
        if (wait > 0) { await sleep(wait); waitedMs += wait; }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let response;
        let delayMs = 0;
        try {
          response = await fetchImpl(url, { signal: controller.signal, cache: "no-store" });
          if (!response.ok) {
            const error = new Error(`${parsed.hostname}: ${response.status} ${response.statusText}`);
            error.status = response.status;
            throw error;
          }
          const result = await response.json();
          state.retryNotBefore = 0;
          state.status = 0;
          return result;
        } catch (error) {
          lastError = error;
          if (error.status && error.status !== 408 && error.status !== 429 && error.status < 500) throw error;
          delayMs = retryDelayMs(response, attempt, now(), retryBaseMs);
          state.availableAt = Math.max(state.availableAt, now() + delayMs);
          state.retryNotBefore = state.availableAt;
          state.status = response?.status ?? 0;
          if (attempt + 1 < attempts) {
            onRetry?.({ origin: parsed.origin, status: response?.status ?? 0, delayMs, attempt: attempt + 1, attempts,
              deferred: delayMs > Math.max(0, maxCooldownWaitMs - waitedMs) });
          }
        } finally {
          clearTimeout(timer);
          if (paced) state.availableAt = Math.max(state.availableAt, now() + intervalMs);
        }
      }
      throw lastError || new Error("Request failed");
    };

    if (!paced) return run();
    // All consumers of one explorer share the same queue and cooldown. A 429
    // must not cause another token or optional valuation to immediately retry.
    const result = state.tail.then(run);
    state.tail = result.catch(() => {});
    return result;
  };
}
