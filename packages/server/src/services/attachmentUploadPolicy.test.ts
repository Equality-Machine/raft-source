// This fork: the multipart upload's cap on the internal Raft (services/attachmentUploadPolicy.ts):
// its own Traefik has no Cloudflare 100 MB request ceiling, so it is the plan's limit (200 MiB for
// founder, every internal Server's plan) or LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES. Off, upstream's 90 MiB.
import assert from "node:assert/strict";
import { setRaftInternalForTest } from "../config/raftInternal";
import {
  getAttachmentFileSizeLimitBytes,
  getEffectiveAttachmentDirectUploadThresholdBytes,
  getLegacyAttachmentFileSizeLimitBytes,
} from "./attachmentUploadPolicy";

const MiB = 1024 * 1024;
const POST_TRIAL = new Date("2026-06-23T12:00:00Z");
const ENV_KEYS = ["LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES", "ATTACHMENT_DIRECT_UPLOAD_THRESHOLD_BYTES"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  setRaftInternalForTest(null);
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("RAFT_INTERNAL off: the legacy transport keeps upstream's 90 MiB margin, and the env changes nothing", () => {
  setRaftInternalForTest(false);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 90 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("pro", POST_TRIAL), 90 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("free", POST_TRIAL), 50 * MiB);
  process.env.LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES = String(200 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 90 * MiB);
});

test("RAFT_INTERNAL on: the legacy transport takes the plan's whole limit, 200 MiB for founder", () => {
  setRaftInternalForTest(true);
  assert.equal(getAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 200 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 200 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("pro", POST_TRIAL), 200 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("free", POST_TRIAL), 50 * MiB, "never above the plan's own limit");
  // The direct-upload threshold is still capped by the transport (10 MiB default, below it).
  assert.equal(getEffectiveAttachmentDirectUploadThresholdBytes("founder", POST_TRIAL), 10 * MiB);
  process.env.ATTACHMENT_DIRECT_UPLOAD_THRESHOLD_BYTES = String(150 * MiB);
  assert.equal(getEffectiveAttachmentDirectUploadThresholdBytes("founder", POST_TRIAL), 150 * MiB, "up to the new cap, no longer 90 MiB");
});

test("RAFT_INTERNAL on: LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES sets the cap from 1 MiB to 200 MiB; anything else is ignored", () => {
  setRaftInternalForTest(true);
  process.env.LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES = String(120 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 120 * MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("free", POST_TRIAL), 50 * MiB, "the plan's limit still wins below it");
  process.env.LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES = String(MiB);
  assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), MiB);
  for (const invalid of [String(300 * MiB), String(MiB - 1), "0", "-5", "lots", "1048576.5"]) {
    process.env.LEGACY_ATTACHMENT_SAFE_LIMIT_BYTES = invalid;
    assert.equal(getLegacyAttachmentFileSizeLimitBytes("founder", POST_TRIAL), 200 * MiB, invalid);
  }
});
