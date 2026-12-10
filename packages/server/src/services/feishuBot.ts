// This fork: the internal Raft's own way to reach a person who is not looking at Raft
// (selfhost/README.md, "飞书机器人通知"). The deployment runs without Raft's apps, Resend, FCM,
// APNs or VAPID, so a browser tab in the background shows nothing; the company's Feishu app
// (the same FEISHU_APP_ID / FEISHU_APP_SECRET that signs people in, services/feishuAuth.ts) sends
// them a direct message card instead, by their union_id.
//
// Off unless all of: RAFT_INTERNAL on (config/raftInternal.ts), the Feishu app configured, and
// FEISHU_BOT_NOTIFICATIONS=on. So tests and a local run without credentials never call Feishu.
// The app needs the bot capability and the permission to send messages as the app
// (im:message:send_as_bot); a person receives a card only within the app's availability range.
//
// What sends here:
// - services/notifications/transports/feishuBot.ts: mentions, DMs, tasks and the rest of the
//   notification pipeline, for a person not using Raft right now;
// - services/feishuAdmission.ts and routes/feishuAdmissions.ts: a request to join, for the
//   Server's owners and admins, and the answer, for the person who asked.
//
// Nothing here throws into its caller's work unless asked to: sendFeishuCardToUnionId throws
// (the notification transport counts it), notifyFeishuInBackground logs and moves on.
import { isRaftInternal } from "../config/raftInternal";

const TENANT_TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const SEND_MESSAGE_URL = "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=union_id";
const REQUEST_TIMEOUT_MS = 10_000;
/** A tenant_access_token lives 2 hours; a new one is fetched this long before it expires. */
export const FEISHU_TENANT_TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000;
/** Feishu's codes for a tenant_access_token that is missing, invalid or expired: fetch a new one and send once more. */
const TOKEN_REJECTED_CODES = new Set([99991661, 99991663, 99991668]);
/** Card text is cut to this many characters (Feishu caps a card at 30 KB). */
const CARD_TEXT_MAX = 1_500;
const CARD_TITLE_MAX = 120;

const ON = /^(?:on|1|true)$/iu;

/** Whether the Feishu bot sends anything here (see the top of this file). */
export function isFeishuBotNotificationsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRaftInternal(env)
    && !!env.FEISHU_APP_ID?.trim()
    && !!env.FEISHU_APP_SECRET?.trim()
    && ON.test(env.FEISHU_BOT_NOTIFICATIONS?.trim() ?? "");
}

/** A Feishu API call that did not do what was asked. `code` is Feishu's own (0 never), `status` the HTTP status. */
export class FeishuBotError extends Error {
  constructor(message: string, readonly code: number | null, readonly status: number | null) {
    super(message);
    this.name = "FeishuBotError";
  }

  /** For the notification pipeline's failure record (dispatcher.ts failureReason). */
  get reason(): string {
    return this.code !== null ? `feishu_${this.code}` : this.status !== null ? `status_${this.status}` : "feishu_error";
  }
}

// ── Runtime seams (tests) ──

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface FeishuBotRuntime {
  /** null: the global fetch at call time (so a test's stubbed globalThis.fetch is used too). */
  fetch: FetchLike | null;
  now(): number;
}

const defaultRuntime = (): FeishuBotRuntime => ({ fetch: null, now: () => Date.now() });
let runtime: FeishuBotRuntime = defaultRuntime();

let cachedToken: { appId: string; token: string; expiresAt: number } | null = null;
let tokenInFlight: Promise<string> | null = null;
const backgroundTasks = new Set<Promise<void>>();

export function __setFeishuBotRuntimeForTests(overrides: Partial<FeishuBotRuntime>): void {
  runtime = { ...runtime, ...overrides };
}

export function __resetFeishuBotForTests(): void {
  runtime = defaultRuntime();
  cachedToken = null;
  tokenInFlight = null;
}

/** Tests: wait for every notifyFeishuInBackground send started so far. */
export async function drainFeishuBotTasksForTests(): Promise<void> {
  while (backgroundTasks.size > 0) await Promise.allSettled([...backgroundTasks]);
}

function doFetch(input: string, init: RequestInit): Promise<Response> {
  return (runtime.fetch ?? globalThis.fetch)(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

async function readFeishuJson<T extends { code?: number; msg?: string }>(response: Response, what: string): Promise<T> {
  let body: T;
  try {
    body = await response.json() as T;
  } catch {
    throw new FeishuBotError(`Feishu ${what} failed (HTTP ${response.status})`, null, response.status);
  }
  return body;
}

// ── tenant_access_token ──

interface TenantTokenResponse {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  /** Seconds left. */
  expire?: number;
}

/** The app's tenant_access_token, cached until FEISHU_TENANT_TOKEN_REFRESH_MARGIN_MS before it expires. */
export async function getFeishuTenantAccessToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const appId = env.FEISHU_APP_ID?.trim() ?? "";
  const appSecret = env.FEISHU_APP_SECRET?.trim() ?? "";
  if (!appId || !appSecret) throw new FeishuBotError("The Feishu app is not configured (FEISHU_APP_ID, FEISHU_APP_SECRET)", null, null);
  if (cachedToken && cachedToken.appId === appId && cachedToken.expiresAt - FEISHU_TENANT_TOKEN_REFRESH_MARGIN_MS > runtime.now()) {
    return cachedToken.token;
  }
  // One request for every caller that needs a token at once.
  if (tokenInFlight) return tokenInFlight;
  const request = (async () => {
    const response = await doFetch(TENANT_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const body = await readFeishuJson<TenantTokenResponse>(response, "tenant_access_token");
    if (body.code !== 0 || !body.tenant_access_token) {
      throw new FeishuBotError(`Feishu tenant_access_token failed (${body.code ?? response.status}): ${body.msg ?? "no token"}`, body.code ?? null, response.status);
    }
    const lifetimeMs = (typeof body.expire === "number" && body.expire > 0 ? body.expire : 7200) * 1000;
    cachedToken = { appId, token: body.tenant_access_token, expiresAt: runtime.now() + lifetimeMs };
    return body.tenant_access_token;
  })();
  tokenInFlight = request;
  try {
    return await request;
  } finally {
    if (tokenInFlight === request) tokenInFlight = null;
  }
}

function forgetToken(token: string): void {
  if (cachedToken?.token === token) cachedToken = null;
}

// ── Cards ──

export interface FeishuCardInput {
  title: string;
  body: string;
  /** Absolute link the card's button opens. */
  url: string;
  buttonLabel: string;
  /** Header color (Feishu card template). Default blue. */
  template?: "blue" | "green" | "red" | "orange" | "grey";
}

function cut(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * The interactive card (message card JSON 1.0). Every text is plain_text, never lark_md: a
 * message preview is someone's words and must not turn into a link, a mention or markup.
 */
export function feishuCardContent(input: FeishuCardInput): Record<string, unknown> {
  const body = cut(input.body, CARD_TEXT_MAX);
  return {
    config: { wide_screen_mode: true, enable_forward: false },
    header: {
      template: input.template ?? "blue",
      title: { tag: "plain_text", content: cut(input.title, CARD_TITLE_MAX) || "Raft" },
    },
    elements: [
      ...(body ? [{ tag: "div", text: { tag: "plain_text", content: body } }] : []),
      {
        tag: "action",
        actions: [{
          tag: "button",
          type: "primary",
          text: { tag: "plain_text", content: cut(input.buttonLabel, 40) || "Raft" },
          url: input.url,
        }],
      },
    ],
  };
}

interface SendMessageResponse {
  code?: number;
  msg?: string;
  data?: { message_id?: string };
}

/**
 * Send one card to one person by their union_id. Throws FeishuBotError when Feishu refuses it
 * (after one retry with a new token when Feishu says the token is no good). `dedupeKey`: Feishu's
 * `uuid`, so a retry of the same send within an hour is delivered once (at most 50 characters).
 */
export async function sendFeishuCardToUnionId(
  unionId: string,
  card: FeishuCardInput,
  options: { dedupeKey?: string } = {},
): Promise<{ messageId: string | null }> {
  const content = JSON.stringify(feishuCardContent(card));
  const payload = JSON.stringify({
    receive_id: unionId,
    msg_type: "interactive",
    content,
    ...(options.dedupeKey ? { uuid: options.dedupeKey.slice(0, 50) } : {}),
  });
  for (let attempt = 1; ; attempt += 1) {
    const token = await getFeishuTenantAccessToken();
    const response = await doFetch(SEND_MESSAGE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
      body: payload,
    });
    const body = await readFeishuJson<SendMessageResponse>(response, "message send");
    if (body.code === 0) return { messageId: body.data?.message_id ?? null };
    if (attempt === 1 && typeof body.code === "number" && TOKEN_REJECTED_CODES.has(body.code)) {
      forgetToken(token);
      continue;
    }
    throw new FeishuBotError(`Feishu message send failed (${body.code ?? response.status}): ${body.msg ?? "unknown"}`, body.code ?? null, response.status);
  }
}

/**
 * Fire and forget: send `card` to each union_id when the bot is on (isFeishuBotNotificationsEnabled),
 * logging what fails. Never throws and never delays the caller (the sends run after it returns).
 */
export function notifyFeishuInBackground(unionIds: Iterable<string>, card: FeishuCardInput, logPrefix = "[feishu-bot]"): void {
  if (!isFeishuBotNotificationsEnabled()) return;
  const targets = [...new Set([...unionIds].filter(Boolean))];
  if (targets.length === 0) return;
  runFeishuBotTaskInBackground(async () => {
    for (const unionId of targets) {
      try {
        await sendFeishuCardToUnionId(unionId, card);
      } catch (err) {
        console.warn(`${logPrefix} card to ${unionId} not sent:`, err instanceof Error ? err.message : String(err));
      }
    }
  }, logPrefix);
}

/**
 * Run bot work (a lookup, then sends) after the caller returns, logging what it throws. Tracked,
 * so a test can wait for it (drainFeishuBotTasksForTests).
 */
export function runFeishuBotTaskInBackground(work: () => Promise<void>, logPrefix = "[feishu-bot]"): void {
  const task = (async () => {
    await Promise.resolve();
    await work();
  })().catch((err: unknown) => {
    console.warn(`${logPrefix} background work failed:`, err instanceof Error ? err.message : String(err));
  });
  backgroundTasks.add(task);
  void task.finally(() => backgroundTasks.delete(task));
}
