// This fork: an owner or admin answers Feishu sign-in requests and lets emails in ahead of time
// (services/feishuAdmission.ts), at /api/servers/:id/feishu-admissions (mounted in servers.ts
// beside the invites). Only on the internal Raft (RAFT_INTERNAL); elsewhere every path is 404.
// Admissions are the deployment's, not one Server's: where AUTO_JOIN_SERVER_SLUG names the
// Server everyone joins, only that Server's admins answer them.
//
//   GET    /                     the requests (pending first) and the pre-allowed emails
//   POST   /:unionId/approve     their next sign-in makes the account
//   POST   /:unionId/reject
//   POST   /preallowed           { email }: that Feishu email gets in at its first sign-in
//   DELETE /preallowed/:email
import { Router, type Router as RouterType } from "express";
import { validateEmailAddress } from "@botiverse/raft-shared";
import { isRaftInternal } from "../config/raftInternal";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { refuse } from "../lib/refusal";
import { autoJoinServerSlug } from "../services/autoJoinServer";
import { DeploymentUserLimitError, deploymentUserLimitReached } from "../services/deploymentUserLimit";
import {
  decideFeishuAdmission,
  listFeishuAdmissions,
  normalizeAdmissionEmail,
  preallowFeishuEmail,
  removePreallowedFeishuEmail,
} from "../services/feishuAdmission";
import { getServerBySlug } from "../services/serverService";
import { humanUserLimit } from "../edition";
import { sendJsonServerError } from "./errorResponse";

export const feishuAdmissionsRouter: RouterType = Router({ mergeParams: true });

feishuAdmissionsRouter.use(async (req, res, next) => {
  if (!isRaftInternal()) {
    refuse(res, 404, { code: "not_found", error: "There is no such page on this server." });
    return;
  }
  try {
    const serverId = String((req.params as { id?: string }).id);
    const role = await getActorServerRoleInServer(serverId, "user", req.userId!);
    if (!actorRoleHasServerCapability(role, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can answer requests to join." });
      return;
    }
    const slug = autoJoinServerSlug();
    if (slug) {
      const joinServer = await getServerBySlug(slug);
      if (joinServer && joinServer.id !== serverId) {
        refuse(res, 404, { code: "not_found", error: "Requests to join are answered in the server everyone joins." });
        return;
      }
    }
    next();
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to check your role", logPrefix: "[feishu-admission] role check failed:", err });
  }
});

/** Approving or letting one more person in when the deployment is full only makes an account that can join nothing: said up front. */
async function refuseWhenFull(res: Parameters<typeof refuse>[0]): Promise<boolean> {
  if (!(await deploymentUserLimitReached())) return false;
  const err = new DeploymentUserLimitError(humanUserLimit() ?? 0);
  refuse(res, 403, err.refusal);
  return true;
}

feishuAdmissionsRouter.get("/", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listFeishuAdmissions());
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load requests to join", logPrefix: "[feishu-admission] list failed:", err });
  }
});

for (const decision of ["approve", "reject"] as const) {
  feishuAdmissionsRouter.post(`/:unionId/${decision}`, async (req, res) => {
    try {
      if (decision === "approve" && await refuseWhenFull(res)) return;
      const found = await decideFeishuAdmission(String(req.params.unionId), decision === "approve" ? "approved" : "rejected", req.userId!);
      if (!found) {
        refuse(res, 404, { code: "admission_not_found", error: "There is no request to join from this person." });
        return;
      }
      console.info(`[feishu-admission] ${req.params.unionId} ${decision === "approve" ? "approved" : "rejected"} by ${req.userId}`);
      res.json({ ok: true });
    } catch (err) {
      sendJsonServerError(req, res, { error: "Failed to answer the request to join", logPrefix: `[feishu-admission] ${decision} failed:`, err });
    }
  });
}

feishuAdmissionsRouter.post("/preallowed", async (req, res) => {
  try {
    const raw = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    const problem = raw ? validateEmailAddress(raw) : "Enter the person's Feishu email.";
    const email = normalizeAdmissionEmail(raw);
    if (problem || !email) {
      refuse(res, 400, { code: "invite_email_invalid", error: problem ?? "Enter the person's Feishu email." });
      return;
    }
    if (await refuseWhenFull(res)) return;
    await preallowFeishuEmail(email, req.userId!);
    res.json({ ok: true, email });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to let this email in", logPrefix: "[feishu-admission] preallow failed:", err });
  }
});

feishuAdmissionsRouter.delete("/preallowed/:email", async (req, res) => {
  try {
    const email = normalizeAdmissionEmail(String(req.params.email));
    if (!email || !(await removePreallowedFeishuEmail(email))) {
      refuse(res, 404, { code: "preallowed_email_not_found", error: "This email is not on the list of people let in ahead of time." });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to take this email off the list", logPrefix: "[feishu-admission] remove failed:", err });
  }
});
