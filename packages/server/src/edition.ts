// Which build of Raft this is. The private repository is "cloud", our own
// deployment. scripts/source-available/export-snapshot.ts rewrites the one
// line below to "source-available" in every published snapshot, and the
// export fails unless it finds exactly that line.
//
// The source-available edition has no social account login (Google, GitHub,
// Apple): services/socialAuthService.ts refuses it whatever the environment
// configures. Nor does it have enterprise single sign-on (OIDC and SAML, with
// "Require SSO"): routes/sso.ts and routes/serverSso.ts refuse every route, and
// services/sso/ssoEnforcement.ts enforces no requirement, whatever rows the
// database holds.
//
// The same line carries this deployment's Human User Limit (HUMAN_USER_LIMIT
// below). This fork removed the upstream LICENSE and sets its own limit.
export const RAFT_EDITION: "cloud" | "source-available" = "source-available";

/** Whether this edition offers social account login at all; providers still need their configuration. */
export function socialLoginAllowed(edition: string = RAFT_EDITION): boolean {
  return edition === "cloud";
}

/** Whether this edition offers enterprise single sign-on (OIDC, SAML, "Require SSO") at all. */
export function enterpriseSsoAllowed(edition: string = RAFT_EDITION): boolean {
  return edition === "cloud";
}

/**
 * The most Human User Accounts a source-available Deployment may have. It was
 * 5 under the upstream Raft License; this fork raises it to 100 for internal
 * use and can change it freely (selfhost/README.md).
 *
 * A Deployment of the source-available edition has at most this many Human
 * User Accounts (services/deploymentUserLimit.ts says which accounts count and
 * refuses the change that would add one more).
 */
export const HUMAN_USER_LIMIT = 100;

/** The most Human User Accounts this edition lets a Deployment have, or null for no limit (cloud). */
export function humanUserLimit(edition: string = RAFT_EDITION): number | null {
  return edition === "source-available" ? HUMAN_USER_LIMIT : null;
}
