const controllers = new Map<string, AbortController>();

export function registerRunCancellation(runId: string): AbortSignal {
  const existing = controllers.get(runId);
  if (existing) return existing.signal;
  const controller = new AbortController();
  controllers.set(runId, controller);
  return controller.signal;
}

export function getRunCancellationSignal(runId: string): AbortSignal {
  return registerRunCancellation(runId);
}

export function releaseRunCancellation(runId: string): void {
  controllers.delete(runId);
}

export function abortAllRunCancellations(reason = "Global kill switch activated"): number {
  let aborted = 0;
  for (const controller of controllers.values()) {
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason));
      aborted += 1;
    }
  }
  return aborted;
}

export function clearRunCancellationsForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Cancellation reset is available only in isolated tests");
  controllers.clear();
}
