// Sign in with Feishu (飞书), this fork's own provider (selfhost/README.md).
// Unlike Google, GitHub and Apple, which only the cloud edition offers
// (edition.ts), Feishu is offered in every edition once a Feishu self-built
// app (企业自建应用) is configured: FEISHU_APP_ID and FEISHU_APP_SECRET.
//
// It is ordinary OAuth 2.0 (authorization code), driven by socialAuthService
// like the others: what is Feishu's own lives here.
//
// Who a person is: their union_id, stable across one tenant's apps. The email
// Feishu returns is the one the tenant's admin imported, which Feishu says is
// not verified by the person and is not to be used alone as a login
// credential. So it is only the new account's address: an email that already
// belongs to an account is a conflict (userService.findExistingSocialLoginUser)
// that the account's own password has to settle before the two are linked.
// FEISHU_TENANT_KEY, when set, also refuses anyone from another tenant.
//
// A person with no email in Feishu (many tenants sign people up by phone
// number), or an app whose email permission is only on for the app identity,
// still gets in: their account's address is a placeholder made from the
// union_id at FEISHU_PLACEHOLDER_EMAIL_DOMAIN, a reserved domain no mail
// reaches (RFC 2606). It never clashes with another account, and an email
// invite can't be accepted with it: invite such a person by a join link.
//
// Where Feishu is configured, it is the only way in (passwordSignInOffered):
// no password sign-in or sign-up, no reset, no passkey, unless the operator
// sets PASSWORD_LOGIN=on.
//
// This fork's internal Raft (RAFT_INTERNAL): a first sign-in makes no account until an
// admin approves the person (services/feishuAdmission.ts), and an email that
// already belongs to an account is not linked here: the person asks an admin.
//
// Nothing here creates a Human User Account by itself: signing in makes an
// account in no server. A seat takes an admin's invite, or the operator's
// AUTO_JOIN_SERVER_SLUG (services/autoJoinServer.ts), always under the Raft
// License's User Limit (services/deploymentUserLimit.ts).
//
// This fork's internal Raft also checks FEISHU_TENANT_KEY is there: without it a person of any
// Feishu tenant the app is available to can sign in (and ask to join). The server warns at
// start (feishuTenantKeyStartupWarning), and FEISHU_REQUIRE_TENANT_KEY=on refuses every Feishu
// sign-in until FEISHU_TENANT_KEY is set.
import { isRaftInternal } from "../config/raftInternal";
import type { SocialAuthProfile } from "./socialAuthService";

const AUTHORIZE_URL = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
const TOKEN_URL = "https://open.feishu.cn/open-apis/authen/v2/oauth/token";
const USER_INFO_URL = "https://open.feishu.cn/open-apis/authen/v1/user_info";
/** The permission user_info needs for `email` (开发者后台 → 权限管理: 获取用户邮箱信息). */
const DEFAULT_SCOPE = "contact:user.email:readonly";
const REQUEST_TIMEOUT_MS = 10_000;

interface FeishuTokenResponse {
  code?: number;
  access_token?: string;
  error?: string;
  error_description?: string;
}

interface FeishuUserInfoResponse {
  code?: number;
  msg?: string;
  data?: {
    name?: string;
    en_name?: string;
    avatar_url?: string;
    avatar_big?: string;
    open_id?: string;
    union_id?: string;
    email?: string;
    enterprise_email?: string;
    tenant_key?: string;
  };
}

/** The address of an account whose Feishu profile has no email: `<union_id>@feishu.invalid`. */
export const FEISHU_PLACEHOLDER_EMAIL_DOMAIN = "feishu.invalid";

export function isFeishuLoginConfigured(): boolean {
  return !!process.env.FEISHU_APP_ID && !!process.env.FEISHU_APP_SECRET;
}

const ON = /^(?:on|1|true|yes)$/iu;

/** This fork: on the internal Raft, FEISHU_REQUIRE_TENANT_KEY=on refuses Feishu sign-in while FEISHU_TENANT_KEY is unset. */
export function feishuSignInRefusedForMissingTenantKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRaftInternal(env) && !env.FEISHU_TENANT_KEY?.trim() && ON.test(env.FEISHU_REQUIRE_TENANT_KEY?.trim() ?? "");
}

/**
 * This fork: what the server logs at start when the internal Raft signs people in with Feishu
 * but FEISHU_TENANT_KEY is unset; null when there is nothing to say.
 */
export function feishuTenantKeyStartupWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isRaftInternal(env) || !env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET || env.FEISHU_TENANT_KEY?.trim()) return null;
  return feishuSignInRefusedForMissingTenantKey(env)
    ? "[feishu] FEISHU_TENANT_KEY is not set and FEISHU_REQUIRE_TENANT_KEY is on: every Feishu sign-in is refused until FEISHU_TENANT_KEY is set in server.env."
    : "[feishu] FEISHU_TENANT_KEY is not set: people of any Feishu tenant the app is available to can sign in and ask to join. Set it in server.env (or FEISHU_REQUIRE_TENANT_KEY=on to refuse sign-in without it).";
}

/**
 * Whether email-and-password sign-in, sign-up, password reset and passkey
 * sign-in are offered: not where Feishu is configured (Feishu is then the only
 * way in), unless PASSWORD_LOGIN=on. Without Feishu nothing changes.
 */
export function passwordSignInOffered(): boolean {
  if (!isFeishuLoginConfigured()) return true;
  return process.env.PASSWORD_LOGIN?.trim().toLowerCase() === "on";
}

export function feishuAuthorizationUrl(state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: process.env.FEISHU_APP_ID!,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: process.env.FEISHU_OAUTH_SCOPE?.trim() || DEFAULT_SCOPE,
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

async function readJson<T>(response: Response, what: string): Promise<T> {
  try {
    return await response.json() as T;
  } catch {
    throw new Error(`Feishu ${what} failed (${response.status})`);
  }
}

export async function exchangeFeishuCode(code: string, redirectUri: string): Promise<{ accessToken: string }> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: process.env.FEISHU_APP_ID!,
      client_secret: process.env.FEISHU_APP_SECRET!,
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await readJson<FeishuTokenResponse>(response, "token exchange");
  if (data.code !== 0 || !data.access_token) {
    const detail = data.error_description || data.error || `HTTP ${response.status}`;
    throw new Error(`Feishu token exchange failed (${data.code ?? response.status}): ${detail}`);
  }
  return { accessToken: data.access_token };
}

export async function fetchFeishuProfile(accessToken: string): Promise<SocialAuthProfile> {
  const response = await fetch(USER_INFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await readJson<FeishuUserInfoResponse>(response, "profile fetch");
  if (body.code !== 0 || !body.data) {
    throw new Error(`Feishu profile fetch failed (${body.code ?? response.status}): ${body.msg ?? "no data"}`);
  }
  const user = body.data;
  if (!user.union_id) {
    throw new Error("Feishu profile is missing union_id");
  }
  const tenantKey = process.env.FEISHU_TENANT_KEY?.trim();
  // This fork: the internal Raft can insist on a tenant (see the top of this file).
  if (!tenantKey && feishuSignInRefusedForMissingTenantKey()) {
    console.warn("[feishu] sign-in refused: FEISHU_REQUIRE_TENANT_KEY is on and FEISHU_TENANT_KEY is not set");
    throw new Error("飞书登录还没有配置本公司的租户（FEISHU_TENANT_KEY），暂时不能登录。请联系管理员。");
  }
  if (tenantKey && user.tenant_key !== tenantKey) {
    console.warn(`[feishu] sign-in refused for tenant ${user.tenant_key ?? "(none)"}: not FEISHU_TENANT_KEY`);
    throw new Error("这个飞书账号不属于本公司，不能登录。");
  }
  let email = (user.enterprise_email || user.email || "").trim();
  if (!email) {
    // Which fields came back, never their values: says whether the user-identity
    // email permission is missing or the person has no email in Feishu.
    console.warn(`[feishu] user_info has no email (fields: ${Object.keys(user).sort().join(",")}); using a placeholder address`);
    email = `${user.union_id}@${FEISHU_PLACEHOLDER_EMAIL_DOMAIN}`;
  }
  const profile: SocialAuthProfile & { feishuOpenId?: string | null } = {
    provider: "feishu",
    providerUserId: user.union_id,
    email,
    // The tenant's admin set it (see the top of this file); a clash with an
    // existing account still needs that account's password.
    emailVerified: true,
    displayName: user.name || user.en_name || null,
    avatarUrl: user.avatar_big || user.avatar_url || null,
    // This fork: the person's id in this app, kept with an admission request (services/feishuAdmission.ts).
    feishuOpenId: user.open_id || null,
  };
  return profile;
}
