// This fork: the internal Raft's Feishu bot (services/feishuBot.ts): when it may send, its cached
// tenant_access_token, and the cards it sends. Feishu is a stubbed fetch; nothing leaves the test.
import assert from "node:assert/strict";
import {
  FEISHU_TENANT_TOKEN_REFRESH_MARGIN_MS,
  FeishuBotError,
  __resetFeishuBotForTests,
  __setFeishuBotRuntimeForTests,
  drainFeishuBotTasksForTests,
  feishuCardContent,
  getFeishuTenantAccessToken,
  isFeishuBotNotificationsEnabled,
  notifyFeishuInBackground,
  sendFeishuCardToUnionId,
} from "./feishuBot";

const TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const MESSAGE_URL = "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=union_id";
const ENV_KEYS = ["RAFT_INTERNAL", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_BOT_NOTIFICATIONS"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

type Call = { url: string; headers: Headers; body: Record<string, unknown> };

/** A Feishu that hands out t-1, t-2, … and answers sends with `sendAnswers` in turn (then code 0). */
function stubFeishu(sendAnswers: Array<Record<string, unknown>> = []) {
  const calls: Call[] = [];
  let tokens = 0;
  let clock = 1_000_000;
  __setFeishuBotRuntimeForTests({
    now: () => clock,
    fetch: async (url, init) => {
      calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      if (url === TOKEN_URL) {
        tokens += 1;
        return Response.json({ code: 0, msg: "ok", tenant_access_token: `t-${tokens}`, expire: 7200 });
      }
      if (url === MESSAGE_URL) return Response.json(sendAnswers.shift() ?? { code: 0, data: { message_id: "om_1" } });
      throw new Error(`unexpected ${url}`);
    },
  });
  return {
    calls,
    advance(ms: number) { clock += ms; },
  };
}

const CARD = { title: "#general · efflora", body: "Alice: <at id=all></at> [link](https://evil.test)", url: "https://raft.corp.test/s/efflora/channel/c1", buttonLabel: "在 Raft 中查看" };

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.RAFT_INTERNAL = "on";
  process.env.FEISHU_APP_ID = "cli_bot";
  process.env.FEISHU_APP_SECRET = "secret_bot";
  process.env.FEISHU_BOT_NOTIFICATIONS = "on";
  __resetFeishuBotForTests();
});

afterEach(() => {
  __resetFeishuBotForTests();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("Feishu bot", () => {
  it("is on only on the internal Raft, with the Feishu app configured, when FEISHU_BOT_NOTIFICATIONS says so", () => {
    assert.equal(isFeishuBotNotificationsEnabled(), true);
    for (const value of ["true", "1", "ON"]) {
      process.env.FEISHU_BOT_NOTIFICATIONS = value;
      assert.equal(isFeishuBotNotificationsEnabled(), true, value);
    }
    for (const value of ["", "off", "no", "0"]) {
      process.env.FEISHU_BOT_NOTIFICATIONS = value;
      assert.equal(isFeishuBotNotificationsEnabled(), false, value);
    }
    process.env.FEISHU_BOT_NOTIFICATIONS = "on";
    delete process.env.RAFT_INTERNAL;
    assert.equal(isFeishuBotNotificationsEnabled(), false, "upstream mode");
    process.env.RAFT_INTERNAL = "on";
    delete process.env.FEISHU_APP_SECRET;
    assert.equal(isFeishuBotNotificationsEnabled(), false, "no app secret");
  });

  it("fetches one tenant_access_token for many sends, and a new one shortly before it expires", async () => {
    const feishu = stubFeishu();
    const [a, b] = await Promise.all([getFeishuTenantAccessToken(), getFeishuTenantAccessToken()]);
    assert.equal(a, "t-1");
    assert.equal(b, "t-1", "callers at once share one request");
    assert.deepEqual(feishu.calls.filter((call) => call.url === TOKEN_URL).map((call) => call.body), [{ app_id: "cli_bot", app_secret: "secret_bot" }]);
    await sendFeishuCardToUnionId("on_alice", CARD);
    await sendFeishuCardToUnionId("on_bob", CARD);
    assert.equal(feishu.calls.filter((call) => call.url === TOKEN_URL).length, 1, "cached");
    feishu.advance(7200 * 1000 - FEISHU_TENANT_TOKEN_REFRESH_MARGIN_MS - 1);
    assert.equal(await getFeishuTenantAccessToken(), "t-1", "still inside its life");
    feishu.advance(2);
    assert.equal(await getFeishuTenantAccessToken(), "t-2", "refreshed before it expires");
  });

  it("sends an interactive card by union_id, every text plain, the button to the link", async () => {
    const feishu = stubFeishu();
    const { messageId } = await sendFeishuCardToUnionId("on_alice", CARD, { dedupeKey: "raft-row-1" });
    assert.equal(messageId, "om_1");
    const send = feishu.calls.find((call) => call.url === MESSAGE_URL)!;
    assert.equal(send.headers.get("authorization"), "Bearer t-1");
    assert.equal(send.body.receive_id, "on_alice");
    assert.equal(send.body.msg_type, "interactive");
    assert.equal(send.body.uuid, "raft-row-1");
    const content = JSON.parse(String(send.body.content)) as {
      header: { title: { content: string } };
      elements: [{ text: { tag: string; content: string } }, { actions: [{ url: string; text: { content: string } }] }];
    };
    assert.deepEqual(content, feishuCardContent(CARD));
    assert.equal(content.header.title.content, "#general · efflora");
    const texts = JSON.stringify(content.elements);
    assert.ok(!texts.includes("lark_md"), "no markdown: a preview cannot become a link or a mention");
    assert.equal(content.elements[0].text.tag, "plain_text");
    assert.equal(content.elements[0].text.content, CARD.body);
    assert.equal(content.elements[1].actions[0].url, CARD.url);
    assert.equal(content.elements[1].actions[0].text.content, "在 Raft 中查看");
  });

  it("gets a new token and sends once more when Feishu says the token is no good; any other refusal throws", async () => {
    const feishu = stubFeishu([{ code: 99991663, msg: "Invalid access token for authorization" }]);
    await sendFeishuCardToUnionId("on_alice", CARD);
    const sends = feishu.calls.filter((call) => call.url === MESSAGE_URL);
    assert.deepEqual(sends.map((call) => call.headers.get("authorization")), ["Bearer t-1", "Bearer t-2"]);

    __resetFeishuBotForTests();
    stubFeishu([{ code: 230013, msg: "Bot has NO availability to this user." }]);
    await assert.rejects(sendFeishuCardToUnionId("on_outsider", CARD), (err: unknown) => {
      assert.ok(err instanceof FeishuBotError);
      assert.equal(err.code, 230013);
      assert.equal(err.reason, "feishu_230013");
      return true;
    });
  });

  it("a background send never throws into its caller and sends nothing when the bot is off", async () => {
    const feishu = stubFeishu([{ code: 230013, msg: "no availability" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      notifyFeishuInBackground(["on_a", "on_b", "on_a", ""], CARD);
      await drainFeishuBotTasksForTests();
      assert.deepEqual(feishu.calls.filter((call) => call.url === MESSAGE_URL).map((call) => call.body.receive_id), ["on_a", "on_b"], "each person once");
      assert.equal(warn.mock.calls.length, 1, "the refused one is logged");

      process.env.FEISHU_BOT_NOTIFICATIONS = "off";
      notifyFeishuInBackground(["on_c"], CARD);
      await drainFeishuBotTasksForTests();
      assert.equal(feishu.calls.filter((call) => call.url === MESSAGE_URL).length, 2, "nothing more");
    } finally {
      warn.mockRestore();
    }
  });
});
