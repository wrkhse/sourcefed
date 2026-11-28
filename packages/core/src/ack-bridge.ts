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

export type CloseHandler = () => void | Promise<void>;

const closeHandlers = new Map<string, CloseHandler>();

export function registerCloseHandler(
  monitorID: string,
  handler: CloseHandler,
): () => void {
  closeHandlers.set(monitorID, handler);

  return () => {
    if (closeHandlers.get(monitorID) === handler)
      closeHandlers.delete(monitorID);
  };
}

export async function notifyClose(monitorID: string): Promise<void> {
  await closeHandlers.get(monitorID)?.();
}

export function clearCloseHandlers(): void {
  closeHandlers.clear();
}
