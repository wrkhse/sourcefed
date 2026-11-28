export type AckHandler = (ids: string[]) => void;

const ACK_HANDLERS = Symbol.for("sourcefed.core.ack-handlers");

function ackHandlerRegistry(): Map<string, AckHandler> {
  const store = globalThis as unknown as Record<symbol, unknown>;
  let handlers = store[ACK_HANDLERS];
  if (!handlers) {
    handlers = new Map<string, AckHandler>();
    store[ACK_HANDLERS] = handlers;
  }
  return handlers as Map<string, AckHandler>;
}

export function registerAckHandler(
  monitorID: string,
  handler: AckHandler,
): () => void {
  ackHandlerRegistry().set(monitorID, handler);

  return () => {
    const handlers = ackHandlerRegistry();
    if (handlers.get(monitorID) === handler) handlers.delete(monitorID);
  };
}

export function notifyAck(monitorID: string, ids: string[]): void {
  if (ids.length === 0) return;

  ackHandlerRegistry().get(monitorID)?.(ids);
}

export function clearAckHandlers(): void {
  ackHandlerRegistry().clear();
}

export type CloseHandler = () => void | Promise<void>;

const CLOSE_HANDLERS = Symbol.for("sourcefed.core.close-handlers");

function closeHandlerRegistry(): Map<string, CloseHandler> {
  const store = globalThis as unknown as Record<symbol, unknown>;
  let handlers = store[CLOSE_HANDLERS];
  if (!handlers) {
    handlers = new Map<string, CloseHandler>();
    store[CLOSE_HANDLERS] = handlers;
  }
  return handlers as Map<string, CloseHandler>;
}

export function registerCloseHandler(
  monitorID: string,
  handler: CloseHandler,
): () => void {
  closeHandlerRegistry().set(monitorID, handler);

  return () => {
    const handlers = closeHandlerRegistry();
    if (handlers.get(monitorID) === handler) handlers.delete(monitorID);
  };
}

export async function notifyClose(monitorID: string): Promise<void> {
  await closeHandlerRegistry().get(monitorID)?.();
}

export function clearCloseHandlers(): void {
  closeHandlerRegistry().clear();
}
