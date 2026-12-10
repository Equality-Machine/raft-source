/**
 * This fork: whether this deployment is the company's internal Raft (the
 * server's RAFT_INTERNAL, config/raftInternal.ts). Then the web shows one
 * Server, no plans or billing, and none of the hosted service's entry points.
 * Off, everything is as upstream has it.
 *
 * Learned from the per-deploy client config (`raftInternal`,
 * store/clientConfig.ts) and remembered on this device, so a page that comes
 * back doesn't flash what the internal Raft hides while the config is on its
 * way; a first visit assumes off until it answers. A failed read keeps the
 * remembered value.
 */
import { useSyncExternalStore } from "react";

export const RAFT_INTERNAL_STORAGE = "raft:internal:v1";

function remembered(): boolean {
  try {
    return localStorage.getItem(RAFT_INTERNAL_STORAGE) === "on";
  } catch {
    return false;
  }
}

let internal = remembered();
const listeners = new Set<() => void>();

export function isRaftInternal(): boolean {
  return internal;
}

/** Takes the client config's `raftInternal`: only `true` is on; a missing field is off. */
export function setRaftInternal(value: unknown): void {
  const next = value === true;
  try {
    localStorage.setItem(RAFT_INTERNAL_STORAGE, next ? "on" : "off");
  } catch {
    // Private mode, quota: the next page load starts from off again.
  }
  if (next === internal) return;
  internal = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The switch for a component: re-renders when the client config answers differently from what was remembered. */
export function useRaftInternal(): boolean {
  return useSyncExternalStore(subscribe, isRaftInternal, isRaftInternal);
}

/** Tests: set the switch without touching storage. */
export function setRaftInternalForTests(on: boolean): void {
  if (on === internal) return;
  internal = on;
  for (const listener of listeners) listener();
}
