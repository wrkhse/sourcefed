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
  const handler = closeHandlerRegistry().get(monitorID);
  await Promise.all([handler].filter(Boolean).map((fn) => fn!()));
}

export function clearCloseHandlers(): void {
  closeHandlerRegistry().clear();
}

const CLOSED_MONITORS = Symbol.for("sourcefed.core.closed-monitors");

export const MAX_CLOSED_MONITORS = 4096;

// Long-removed ids are evicted oldest first so the cap keeps memory bounded;
// the marker only has to cover ticks in flight around stop/remove.
const closedOrder: string[] = [];

function closedMonitorRegistry(): Set<string> {
  const store = globalThis as unknown as Record<symbol, unknown>;
  let closed = store[CLOSED_MONITORS];
  if (!closed) {
    closed = new Set<string>();
    store[CLOSED_MONITORS] = closed;
  }
  return closed as Set<string>;
}

export function markClosed(monitorID: string): void {
  const existing = closedOrder.indexOf(monitorID);
  if (existing !== -1) closedOrder.splice(existing, 1);
  closedMonitorRegistry().add(monitorID);
  closedOrder.push(monitorID);
  while (closedMonitorRegistry().size > MAX_CLOSED_MONITORS) {
    const oldest = closedOrder.shift();
    if (oldest === undefined) break;
    closedMonitorRegistry().delete(oldest);
  }
}

export function clearClosed(monitorID: string): void {
  closedMonitorRegistry().delete(monitorID);
  const existing = closedOrder.indexOf(monitorID);
  if (existing !== -1) closedOrder.splice(existing, 1);
}

export function isClosed(monitorID: string): boolean {
  return closedMonitorRegistry().has(monitorID);
}

export function closedMonitorCount(): number {
  return closedMonitorRegistry().size;
}

export async function closeMonitor(monitorID: string): Promise<void> {
  markClosed(monitorID);
  await notifyClose(monitorID);
}
