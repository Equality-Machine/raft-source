import type { NextFunction, Request, Response } from "express";
import { isRaftInternal } from "../config/raftInternal";
import { requestedPath, unknownRouteBody } from "../lib/unknownRoute";

// This fork: a route the internal Raft does not offer (selfhost/README.md, "官方云服务的入口").
// Put first on its mount: with RAFT_INTERNAL on the request is answered exactly as one no route
// takes (app.ts's catch-all 404), before any auth, rate limit or body parser runs, so the route
// is as good as not mounted. Off, it passes straight through and nothing changes.
export function hiddenInRaftInternal(req: Request, res: Response, next: NextFunction): void {
  if (!isRaftInternal()) {
    next();
    return;
  }
  // refusal-ok: the catch-all 404 carries top-level `path`, which refuse() cannot carry
  res.status(404).json(unknownRouteBody(requestedPath(req)));
}
