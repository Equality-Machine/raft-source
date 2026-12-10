// This fork: messages' search_text on the internal Raft (services/searchTokenizer.ts): jieba's search
// mode, so a word inside a compound (财务 in 财务报告) is in the index and a search for it matches.
// Off, upstream's whole-word text, unchanged.
import assert from "node:assert/strict";
import { setRaftInternalForTest } from "../config/raftInternal";
import { buildSearchIndexText, buildSearchText, tokenizeSearchText } from "./searchTokenizer";

afterEach(() => setRaftInternalForTest(null));

test("RAFT_INTERNAL off: buildSearchText is the query side's whole words, as upstream", () => {
  setRaftInternalForTest(false);
  const text = "本周的**财务报告**已经发出，见 https://example.com";
  assert.equal(buildSearchText(text), tokenizeSearchText(text).join(" "));
  assert.ok(!buildSearchText(text).split(" ").includes("财务"), "no sub-word");
  assert.ok(buildSearchText(text).split(" ").includes("财务报告"));
});

test("RAFT_INTERNAL on: buildSearchText is the index side, with the sub-words of compounds", () => {
  setRaftInternalForTest(true);
  const text = "本周的**财务报告**已经发出，见 https://example.com";
  const words = buildSearchText(text).split(" ");
  assert.equal(buildSearchText(text), buildSearchIndexText(text));
  for (const word of ["财务", "报告", "财务报告"]) assert.ok(words.includes(word), word);
  assert.ok(!words.some((word) => word.includes("example")), "URLs stay out");
  // Every word a query for the compound or its parts tokenizes to is stored.
  for (const query of ["财务", "报告", "财务报告"]) {
    for (const token of tokenizeSearchText(query)) assert.ok(words.includes(token), `${query} -> ${token}`);
  }
  // ASCII words are lowercased as before.
  assert.deepEqual(buildSearchText("Deploy the README"), "deploy the readme");
});
