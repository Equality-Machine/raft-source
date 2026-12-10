// This fork's deployment puts everyone who signs in into one Server, as a
// member: AUTO_JOIN_SERVER_SLUG names it (selfhost/README.md). Unset, nothing
// happens.
//
// Called after a social sign-in has committed its session (routes/auth.ts
// sendWebSocialSignIn / sendMobileSocialSignIn), on every sign-in, new account
// or not: inviteService.admitBySso is idempotent (already a member: nothing),
// takes the Server's admission lock, and never brings back someone an owner or
// admin removed. Never inside the sign-in's own transaction: that one holds
// the user's row, which the member insert waits on.
//
// The Raft License's User Limit still holds (services/deploymentUserLimit.ts):
// once the deployment has its 5 people, joining refuses with
// DeploymentUserLimitError. The sign-in stands either way; the person is just
// not added, and it is tried again at their next sign-in.
//
// Who can sign in at all is the Feishu app's availability scope (可用范围), set
// by the company's Feishu admin: a self-built app only signs in its own
// tenant's people.
import type { Server as SocketServer } from "socket.io";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { kickAppNotificationDelivery } from "./appNotificationDeliveryService";
import { DeploymentUserLimitError } from "./deploymentUserLimit";
import { admitBySso } from "./inviteService";
import * as onboardingService from "./onboardingService";
import { getServerBySlug } from "./serverService";
import { isRaftInternal } from "../config/raftInternal";

export function autoJoinServerSlug(): string | null {
  const slug = process.env.AUTO_JOIN_SERVER_SLUG?.trim().replace(/^\/+/, "");
  return slug || null;
}

/**
 * Make the signed-in person a member of AUTO_JOIN_SERVER_SLUG's Server.
 * Returns the slug when they are a member afterwards (just joined, or were
 * already), null otherwise (unset, no such Server, refused). Never throws.
 */
export async function autoJoinServerAfterSignIn(
  deps: { io?: SocketServer; agentOrchestrator?: AgentOrchestrator },
  userId: string,
): Promise<string | null> {
  const slug = autoJoinServerSlug();
  if (!slug) return null;
  try {
    const server = await getServerBySlug(slug);
    if (!server) {
      console.warn(`[auto-join] AUTO_JOIN_SERVER_SLUG=${slug}: no such server`);
      return null;
    }
    const admission = await admitBySso({ serverId: server.id, userId });
    if (admission.kind === "already_member") return slug;
    if (admission.kind !== "joined") {
      console.warn(`[auto-join] ${userId} not added to ${slug}: ${admission.kind}`);
      return null;
    }
    // Committed: what accepting an invite does after its commit (routes/auth.ts accept-invite).
    kickAppNotificationDelivery();
    const { io, agentOrchestrator } = deps;
    if (io) {
      io.to(`server:${server.id}`).emit("server:member-added", { serverId: server.id, userId });
      if (agentOrchestrator) {
        void onboardingService.triggerNewMemberOnboarding(io, agentOrchestrator, server.id, userId).catch((err: unknown) => {
          console.warn(`[auto-join] member onboarding failed for ${userId}:`, serializeErrorForLog(err));
        });
        void onboardingService.triggerAllChannelUnlockOnboarding(io, agentOrchestrator, server.id).catch((err: unknown) => {
          console.warn(`[auto-join] #all unlock failed for ${userId}:`, serializeErrorForLog(err));
        });
      }
    }
    console.info(`[auto-join] ${userId} joined ${slug}`);
    return slug;
  } catch (err) {
    if (err instanceof DeploymentUserLimitError) {
      console.warn(`[auto-join] ${userId} not added to ${slug}: the deployment is at the Raft License user limit`);
    } else {
      console.error(`[auto-join] joining ${slug} failed for ${userId}:`, serializeErrorForLog(err));
    }
    return null;
  }
}

/** Where a sign-in that came from the root lands: the auto-join Server. Any other return path is kept. */
export function autoJoinReturnTo(returnTo: string | undefined, joinedSlug: string | null): string | undefined {
  if (!joinedSlug) return returnTo;
  if (returnTo && returnTo !== "/") return returnTo;
  return `/s/${encodeURIComponent(joinedSlug)}`;
}

/**
 * Under RAFT_INTERNAL (config/raftInternal.ts) the auto-join Server is the company's only one:
 * it can be neither deleted nor left (routes/servers.ts DELETE /:id, POST /:id/leave). An owner
 * or admin still removes people. Off, or without AUTO_JOIN_SERVER_SLUG, no Server is.
 */
export async function isPermanentInternalServer(serverId: string): Promise<boolean> {
  if (!isRaftInternal()) return false;
  const slug = autoJoinServerSlug();
  if (!slug) return false;
  const server = await getServerBySlug(slug);
  return server?.id === serverId;
}

/** The refusal for deleting or leaving that Server. */
export const PERMANENT_INTERNAL_SERVER_REFUSAL = {
  code: "internal_server_permanent",
  error: "This is the company's only server, so it can't be deleted or left. Ask an admin if someone should be removed.",
} as const;
