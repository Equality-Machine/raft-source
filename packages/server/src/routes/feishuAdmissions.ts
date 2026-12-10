// This fork: an owner or admin answers Feishu sign-in requests and lets emails in ahead of time
// (services/feishuAdmission.ts), at /api/servers/:id/feishu-admissions (mounted in servers.ts
// beside the invites). Only on the internal Raft (RAFT_INTERNAL); elsewhere every path is 404.
// Admissions are the deployment's, not one Server's: where AUTO_JOIN_SERVER_SLUG names the
// Server everyone joins, only that Server's admins answer them.
//
//   GET    /                     the requests (pending first) and the pre-allowed emails; whether each
//                                person with an account is in this Server, and Feishu people removed
//                                from it without a request (removedMembers)
//   POST   /:unionId/approve     their next sign-in makes the account
//   POST   /:unionId/reject
//   POST   /:unionId/rejoin      a removed person with an account is a member of this Server again
//   POST   /preallowed           { email }: that Feishu email gets in at its first sign-in
//   DELETE /preallowed/:email
//
// Every answer is written to the Server's audit log (`feishu_admission.*`,
// services/integrationAuditService.ts; Settings → Administration → Audit log), and an approval,
// rejection or rejoin sends the person a Feishu card when the bot is on (services/feishuBot.ts).
import { Router, type Router as RouterType } from "express";
import type { Server as SocketServer } from "socket.io";
import { validateEmailAddress } from "@botiverse/raft-shared";
import { isRaftInternal } from "../config/raftInternal";
import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { refuse } from "../lib/refusal";
import { kickAppNotificationDelivery } from "../services/appNotificationDeliveryService";
import { autoJoinServerSlug } from "../services/autoJoinServer";
import { DeploymentUserLimitError, deploymentUserLimitReached } from "../services/deploymentUserLimit";
import {
  decideFeishuAdmission,
  listFeishuAdmissions,
  normalizeAdmissionEmail,
  notifyFeishuApplicantInBackground,
  preallowFeishuEmail,
  readmitFeishuMember,
  removePreallowedFeishuEmail,
} from "../services/feishuAdmission";
import { recordIntegrationAuditEventBestEffort, type IntegrationAuditEventType } from "../services/integrationAuditService";
import { getServer, getServerBySlug } from "../services/serverService";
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
    res.json(await listFeishuAdmissions(serverIdOf(req)));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to load requests to join", logPrefix: "[feishu-admission] list failed:", err });
  }
});

/** The Server of the mount (servers.ts `/:id/feishu-admissions`, mergeParams). */
function serverIdOf(req: { params: unknown }): string {
  return String((req.params as { id?: string }).id);
}

/** One `feishu_admission.*` row in this Server's audit log; a failed write is logged, never refused. */
async function audit(
  req: { params: unknown; userId?: string },
  eventType: Extract<IntegrationAuditEventType, `feishu_admission.${string}`>,
  details: { unionId?: string; name?: string | null; email?: string | null; userId?: string | null },
): Promise<void> {
  await recordIntegrationAuditEventBestEffort({
    serverId: serverIdOf(req),
    eventType,
    outcome: "success",
    source: "web",
    actor: { type: "human", id: req.userId! },
    ...(details.userId ? { subject: { type: "human" as const, id: details.userId } } : {}),
    target: details.userId ? { type: "human", id: details.userId } : { type: "feishu_admission", id: null },
    metadata: {
      ...(details.unionId ? { unionId: details.unionId } : {}),
      ...(details.name ? { name: details.name } : {}),
      ...(details.email ? { email: details.email } : {}),
    },
  });
}

for (const decision of ["approve", "reject"] as const) {
  feishuAdmissionsRouter.post(`/:unionId/${decision}`, async (req, res) => {
    try {
      if (decision === "approve" && await refuseWhenFull(res)) return;
      const unionId = String(req.params.unionId);
      const status = decision === "approve" ? "approved" : "rejected";
      const found = await decideFeishuAdmission(unionId, status, req.userId!);
      if (!found) {
        refuse(res, 404, { code: "admission_not_found", error: "There is no request to join from this person." });
        return;
      }
      console.info(`[feishu-admission] ${unionId} ${status} by ${req.userId}`);
      await audit(req, `feishu_admission.${status}`, { unionId, name: found.name, email: found.email });
      notifyFeishuApplicantInBackground(unionId, status);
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
    await audit(req, "feishu_admission.preallowed_added", { email });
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
    await audit(req, "feishu_admission.preallowed_removed", { email });
    res.json({ ok: true });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to take this email off the list", logPrefix: "[feishu-admission] remove failed:", err });
  }
});

// A Feishu person an owner or admin removed (or who never made it in) is a member again. Their account
// stays as it was; only the seat comes back. Counted against the deployment's user limit.
feishuAdmissionsRouter.post("/:unionId/rejoin", async (req, res) => {
  try {
    if (await refuseWhenFull(res)) return;
    const serverId = serverIdOf(req);
    const unionId = String(req.params.unionId);
    const outcome = await readmitFeishuMember(serverId, unionId, req.userId!);
    if (outcome.kind === "no_account") {
      refuse(res, 404, { code: "feishu_account_not_found", error: "Nobody with an account here signs in with this Feishu identity." });
      return;
    }
    if (outcome.kind === "already_member") {
      res.json({ ok: true, userId: outcome.userId, alreadyMember: true });
      return;
    }
    console.info(`[feishu-admission] ${unionId} rejoined ${serverId} by ${req.userId}`);
    await audit(req, "feishu_admission.rejoined", { unionId, name: outcome.name, userId: outcome.userId });
    // Committed: what an auto-join does after its commit (services/autoJoinServer.ts).
    kickAppNotificationDelivery();
    const io = req.app.get("io") as SocketServer | undefined;
    io?.to(`server:${serverId}`).emit("server:member-added", { serverId, userId: outcome.userId });
    notifyFeishuApplicantInBackground(unionId, "rejoined", (await getServer(serverId))?.slug ?? null);
    res.json({ ok: true, userId: outcome.userId, alreadyMember: false });
  } catch (err) {
    if (err instanceof DeploymentUserLimitError) {
      refuse(res, 403, err.refusal);
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to add this person back", logPrefix: "[feishu-admission] rejoin failed:", err });
  }
});
