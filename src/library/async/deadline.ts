/**
 * Bounds an operation that may involve several network calls (retries, fallbacks) with ONE
 * overall budget. Rejects with a DOMException named `TimeoutError` when the budget elapses.
 * The losing operation keeps running (it can't be cancelled from here), so callers must make
 * sure a late result has no effect; its late rejection is swallowed so it is never unhandled.
 */
export async function withDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message = 'Operation timed out',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException(message, 'TimeoutError')), timeoutMs);
  });
  operation.catch(() => {}); // a late failure after the deadline must not be unhandled
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
