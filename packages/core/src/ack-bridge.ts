export type AckHandler = (ids: string[]) => void;

const handlers = new Map<string, AckHandler>();

export function registerAckHandler(
  monitorID: string,
  handler: AckHandler,
): () => void {
  handlers.set(monitorID, handler);

  return () => {
    if (handlers.get(monitorID) === handler) handlers.delete(monitorID);
  };
}

export function notifyAck(monitorID: string, ids: string[]): void {
  if (ids.length === 0) return;

  handlers.get(monitorID)?.(ids);
}

export function clearAckHandlers(): void {
  handlers.clear();
}
