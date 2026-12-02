// Unit-test stand-in for lib/rpc-manager. By default there is no runtime; a test may install a fake one on
// globalThis.__testRpc = { sessions: Map<id, wrapper>, start(tempKey, file, cwd, opts) => { realSessionId, session } }.
type Fake = { sessions: Map<string, unknown>; start?: (...args: unknown[]) => Promise<unknown> };
const fake = (): Fake | undefined => (globalThis as unknown as { __testRpc?: Fake }).__testRpc;
export function getRpcSession(id?: string): unknown { return (id && fake()?.sessions.get(id)) || null; }
export async function startRpcSession(...args: unknown[]): Promise<unknown> {
  const f = fake();
  if (!f?.start) throw new Error("stub: no pi runtime in unit tests");
  return f.start(...args);
}
export function getRpcSessionInfos(): never[] { return []; }
export async function abortSubagent(): Promise<void> { /* No subagent controller in the stub. */ }
export function getRunningRpcSessionIds(): never[] { return []; }
