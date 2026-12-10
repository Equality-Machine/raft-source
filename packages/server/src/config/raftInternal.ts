// This fork: RAFT_INTERNAL=on turns this deployment into the company's internal Raft
// (selfhost/README.md, "内部定制"): one Server, no plans or billing, Feishu sign-in with an
// admin's approval, none of the hosted service's entry points. Every behavior the fork adds
// asks `isRaftInternal()` first; with the switch unset the server behaves as upstream's does,
// so upstream's own tests keep running unchanged. selfhost/compose.yaml turns it on.
//
// Read from the environment on each call (it is one string compare) so a test can set
// process.env, or pin it with setRaftInternalForTest.

const ON = /^(?:on|1|true|yes)$/iu;

let override: boolean | null = null;

export function isRaftInternal(env: NodeJS.ProcessEnv = process.env): boolean {
  if (override !== null) return override;
  return ON.test(env.RAFT_INTERNAL?.trim() ?? "");
}

/** Tests: pin the switch (null goes back to reading RAFT_INTERNAL). */
export function setRaftInternalForTest(on: boolean | null): void {
  override = on;
}
