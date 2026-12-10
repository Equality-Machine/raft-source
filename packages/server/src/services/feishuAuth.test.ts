import assert from "node:assert/strict";
import { isValidEmailAddress } from "@botiverse/raft-shared";
import {
  exchangeFeishuCode,
  feishuAuthorizationUrl,
  feishuSignInRefusedForMissingTenantKey,
  feishuTenantKeyStartupWarning,
  fetchFeishuProfile,
  isFeishuLoginConfigured,
  passwordSignInOffered,
} from "./feishuAuth";
import { getSocialAuthProvider, isSocialAuthProviderConfigured, socialSignInAvailable } from "./socialAuthService";

const ENV_KEYS = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_TENANT_KEY", "FEISHU_OAUTH_SCOPE", "PASSWORD_LOGIN"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const REDIRECT = "https://raft.example.test/api/auth/feishu/callback";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(response: Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response;
  });
  return calls;
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.FEISHU_APP_ID = "cli_test";
  process.env.FEISHU_APP_SECRET = "secret_test";
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("Feishu sign-in", () => {
  it("is offered in this edition only once the app is configured", () => {
    assert.equal(getSocialAuthProvider("feishu")?.label, "飞书");
    assert.equal(isFeishuLoginConfigured(), true);
    assert.equal(isSocialAuthProviderConfigured("feishu"), true);
    assert.equal(socialSignInAvailable(), true);
    delete process.env.FEISHU_APP_SECRET;
    assert.equal(isSocialAuthProviderConfigured("feishu"), false);
  });

  it("asks for the email permission by default, or the configured scope", () => {
    const url = new URL(feishuAuthorizationUrl("state-1", REDIRECT));
    assert.equal(url.origin + url.pathname, "https://accounts.feishu.cn/open-apis/authen/v1/authorize");
    assert.equal(url.searchParams.get("client_id"), "cli_test");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(url.searchParams.get("state"), "state-1");
    assert.equal(url.searchParams.get("scope"), "contact:user.email:readonly");
    process.env.FEISHU_OAUTH_SCOPE = "contact:user.email:readonly contact:user.employee:readonly";
    assert.equal(new URL(feishuAuthorizationUrl("s", REDIRECT)).searchParams.get("scope"), "contact:user.email:readonly contact:user.employee:readonly");
  });

  it("exchanges the code with a JSON body and returns the user access token", async () => {
    const calls = stubFetch(jsonResponse({ code: 0, access_token: "u-token", token_type: "Bearer", expires_in: 7200 }));
    assert.deepEqual(await exchangeFeishuCode("the-code", REDIRECT), { accessToken: "u-token" });
    assert.equal(calls[0]!.url, "https://open.feishu.cn/open-apis/authen/v2/oauth/token");
    assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
      grant_type: "authorization_code",
      client_id: "cli_test",
      client_secret: "secret_test",
      code: "the-code",
      redirect_uri: REDIRECT,
    });
  });

  it("fails the exchange on a non-zero code, with Feishu's description", async () => {
    stubFetch(jsonResponse({ code: 20065, error: "invalid_grant", error_description: "code already used" }, 400));
    await assert.rejects(exchangeFeishuCode("used", REDIRECT), /20065.*code already used/);
  });

  it("maps the profile: union_id, the enterprise email first, the name, big avatar and open_id", async () => {
    stubFetch(jsonResponse({
      code: 0,
      data: {
        name: "张三",
        avatar_url: "https://img.example/a.png",
        avatar_big: "https://img.example/big.png",
        open_id: "ou_1",
        union_id: "on_1",
        email: "zhangsan@example.com",
        enterprise_email: "zhangsan@corp.example",
        tenant_key: "tenant-a",
      },
    }));
    assert.deepEqual(await fetchFeishuProfile("u-token"), {
      provider: "feishu",
      providerUserId: "on_1",
      email: "zhangsan@corp.example",
      emailVerified: true,
      displayName: "张三",
      avatarUrl: "https://img.example/big.png",
      // Kept with an admission request on the internal Raft (feishuAdmission.ts).
      feishuOpenId: "ou_1",
    });
  });

  it("falls back to the contact email", async () => {
    stubFetch(jsonResponse({ code: 0, data: { name: "李四", union_id: "on_2", email: "lisi@example.com" } }));
    assert.equal((await fetchFeishuProfile("u-token")).email, "lisi@example.com");
  });

  it("gives a profile without an email a placeholder address from the union_id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(jsonResponse({ code: 0, data: { name: "王五", union_id: "on_3", open_id: "ou_3" } }));
    const profile = await fetchFeishuProfile("u-token");
    assert.equal(profile.email, "on_3@feishu.invalid");
    assert.equal(profile.emailVerified, true);
    assert.equal(isValidEmailAddress(profile.email!), true);
    // Says which fields came back, not their values.
    assert.match(String(warn.mock.calls[0]?.[0]), /fields: name,open_id,union_id/);
    assert.doesNotMatch(String(warn.mock.calls[0]?.[0]), /王五/);
  });

  it("refuses a profile without union_id", async () => {
    stubFetch(jsonResponse({ code: 0, data: { name: "王五", open_id: "ou_3", email: "w@example.com" } }));
    await assert.rejects(fetchFeishuProfile("u-token"), /union_id/);
  });

  it("turns password and passkey sign-in off where Feishu is configured, unless PASSWORD_LOGIN=on", () => {
    assert.equal(passwordSignInOffered(), false);
    process.env.PASSWORD_LOGIN = "on";
    assert.equal(passwordSignInOffered(), true);
    process.env.PASSWORD_LOGIN = "off";
    assert.equal(passwordSignInOffered(), false);
    delete process.env.PASSWORD_LOGIN;
    delete process.env.FEISHU_APP_ID;
    assert.equal(passwordSignInOffered(), true);
  });

  it("refuses another tenant when FEISHU_TENANT_KEY is set", async () => {
    process.env.FEISHU_TENANT_KEY = "tenant-a";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(jsonResponse({ code: 0, data: { union_id: "on_4", email: "x@other.example", tenant_key: "tenant-b" } }));
    await assert.rejects(fetchFeishuProfile("u-token"), /不属于本公司/);
    stubFetch(jsonResponse({ code: 0, data: { union_id: "on_4", email: "x@corp.example", tenant_key: "tenant-a" } }));
    assert.equal((await fetchFeishuProfile("u-token")).providerUserId, "on_4");
  });

  // This fork (PR-E): the internal Raft says loudly when FEISHU_TENANT_KEY is missing, and can refuse.
  it("on the internal Raft, warns at start without FEISHU_TENANT_KEY, and refuses sign-in when FEISHU_REQUIRE_TENANT_KEY is on", async () => {
    const base = { FEISHU_APP_ID: "cli_test", FEISHU_APP_SECRET: "secret_test" };
    assert.equal(feishuTenantKeyStartupWarning({ ...base }), null, "upstream mode says nothing");
    assert.match(feishuTenantKeyStartupWarning({ ...base, RAFT_INTERNAL: "on" }) ?? "", /FEISHU_TENANT_KEY is not set: people of any Feishu tenant/);
    assert.match(feishuTenantKeyStartupWarning({ ...base, RAFT_INTERNAL: "on", FEISHU_REQUIRE_TENANT_KEY: "on" }) ?? "", /every Feishu sign-in is refused/);
    assert.equal(feishuTenantKeyStartupWarning({ ...base, RAFT_INTERNAL: "on", FEISHU_TENANT_KEY: "tenant-a" }), null);
    assert.equal(feishuTenantKeyStartupWarning({ RAFT_INTERNAL: "on" }), null, "no Feishu app, nothing to say");
    assert.equal(feishuSignInRefusedForMissingTenantKey({ RAFT_INTERNAL: "on", FEISHU_REQUIRE_TENANT_KEY: "on", FEISHU_TENANT_KEY: "tenant-a" }), false);
    assert.equal(feishuSignInRefusedForMissingTenantKey({ FEISHU_REQUIRE_TENANT_KEY: "on" }), false, "upstream mode never refuses");

    const savedInternal = process.env.RAFT_INTERNAL;
    const savedRequire = process.env.FEISHU_REQUIRE_TENANT_KEY;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.RAFT_INTERNAL = "on";
      process.env.FEISHU_REQUIRE_TENANT_KEY = "on";
      stubFetch(jsonResponse({ code: 0, data: { union_id: "on_5", email: "x@corp.example", tenant_key: "tenant-a" } }));
      await assert.rejects(fetchFeishuProfile("u-token"), /FEISHU_TENANT_KEY/);
      delete process.env.FEISHU_REQUIRE_TENANT_KEY;
      stubFetch(jsonResponse({ code: 0, data: { union_id: "on_5", email: "x@corp.example", tenant_key: "tenant-a" } }));
      assert.equal((await fetchFeishuProfile("u-token")).providerUserId, "on_5", "a warning only, without the require switch");
    } finally {
      if (savedInternal === undefined) delete process.env.RAFT_INTERNAL;
      else process.env.RAFT_INTERNAL = savedInternal;
      if (savedRequire === undefined) delete process.env.FEISHU_REQUIRE_TENANT_KEY;
      else process.env.FEISHU_REQUIRE_TENANT_KEY = savedRequire;
    }
  });

  it("fails on a non-zero user_info code", async () => {
    stubFetch(jsonResponse({ code: 99991663, msg: "Invalid access token" }));
    await assert.rejects(fetchFeishuProfile("bad"), /99991663.*Invalid access token/);
  });
});
