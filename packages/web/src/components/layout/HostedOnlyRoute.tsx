// This fork: a page only Raft's hosted service has (RaftBench, release notes) is not a page on the
// internal Raft (store/raftInternal.ts): its address goes to the Server's home instead of a page
// whose data the server no longer serves (their API routes answer 404 there). Off, it renders.
import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { useRaftInternal } from "../../store/raftInternal";
import { useServerStore } from "../../store/serverStore";

export function HostedOnlyRoute({ children }: { children: ReactNode }) {
  const raftInternal = useRaftInternal();
  const serverSlug = useServerStore((s) => s.current?.slug);
  if (raftInternal) return <Navigate to={serverSlug ? `/s/${serverSlug}` : "/"} replace />;
  return children;
}
