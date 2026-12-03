import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildCollaborationApprovalCard } from "../src/card.mjs";
import {
  rememberCollaborationApproval,
  startCollaborationApproval,
  updateCollaborationApproval,
} from "../src/collaboration-cards.mjs";

async function makeAccount(t) {
  const configDir = await mkdtemp(join(tmpdir(), "orange-approval-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  return {
    account: {
      configDir,
      cliPath: "/bin/true",
      scratchDir: configDir,
      identity: "bot",
      replyInThread: false,
      sendTimeoutMs: 1_000,
      env: {},
    },
    storePath: join(configDir, "orange-lark-cli", "collaboration-cards.json"),
  };
}

async function readStore(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function collectButtons(node, found = []) {
  if (!node || typeof node !== "object") return found;
  if (node.tag === "button") found.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((item) => collectButtons(item, found));
    else collectButtons(value, found);
  }
  return found;
}

test("pending approval card carries approve/reject buttons, terminal cards do not", () => {
  const approval = { approval_id: "approval-1", task_id: "task-1", tool_name: "shell" };
  const pending = collectButtons(buildCollaborationApprovalCard(approval, "pending"));
  assert.equal(pending.length, 2);
  assert.equal(pending[0].name, "orange_collaboration_approve_approval-1");
  assert.equal(pending[1].name, "orange_collaboration_reject_approval-1");
  assert.deepEqual(pending[0].value, { action: "approve_collaboration", approval_id: "approval-1" });
  assert.deepEqual(pending[1].value, { action: "reject_collaboration", approval_id: "approval-1" });
  for (const state of ["approved", "denied", "expired", "interrupted", "cancelled"]) {
    assert.equal(collectButtons(buildCollaborationApprovalCard(approval, state)).length, 0, state);
  }
});

test("rememberCollaborationApproval persists a pending card record", async (t) => {
  const { account, storePath } = await makeAccount(t);
  await rememberCollaborationApproval(account, "approval-1", {
    cardId: "card-1",
    approval: { approval_id: "approval-1", arguments: '{"command":"pwd"}' },
  });
  const record = (await readStore(storePath))["approval:approval-1"];
  assert.equal(record.cardId, "card-1");
  assert.equal(record.state, "pending");
  assert.equal(record.sequence, 1);
  assert.equal(record.approval.arguments, '{"command":"pwd"}');
  assert.ok(typeof record.updatedAt === "number");
});

test("rememberCollaborationApproval ignores incomplete records", async (t) => {
  const { account, storePath } = await makeAccount(t);
  await rememberCollaborationApproval(account, "", { cardId: "card-1" });
  await rememberCollaborationApproval(account, "approval-1", {});
  assert.deepEqual(await readStore(storePath), {});
});

test("startCollaborationApproval creates, registers and sends the card", async (t) => {
  const { account, storePath } = await makeAccount(t);
  const calls = [];
  const deps = {
    createCardEntity: async (_account, card) => {
      calls.push({ kind: "create", card });
      return "card-xyz";
    },
    sendCard: async (options) => {
      calls.push({ kind: "send", options });
      return { messageId: "om_sent" };
    },
    sendTextChunked: async () => {
      throw new Error("unexpected text fallback");
    },
  };
  const approval = {
    approval_id: "approval-1",
    task_id: "task-1",
    tool_name: "shell",
    arguments: { command: "pwd" },
    reply_to_message_id: "om_source",
  };
  const result = await startCollaborationApproval(account, approval, { to: "chat:oc_group" }, { deps });

  assert.equal(result.messageId, "om_sent");
  assert.equal(calls[0].kind, "create");
  assert.equal(collectButtons(calls[0].card).length, 2);
  assert.equal(calls[1].kind, "send");
  assert.deepEqual(calls[1].options.content, { type: "card", data: { card_id: "card-xyz" } });
  assert.equal(calls[1].options.replyToMessageId, "om_source");
  assert.equal(calls[1].options.idempotencyKey, "approval-approval-1");

  const record = (await readStore(storePath))["approval:approval-1"];
  assert.equal(record.cardId, "card-xyz");
  assert.equal(record.state, "pending");
  assert.equal(record.approval.arguments, '{"command":"pwd"}');
});

test("startCollaborationApproval falls back to text without registering a card", async (t) => {
  const { account, storePath } = await makeAccount(t);
  const sentText = [];
  const deps = {
    createCardEntity: async () => {
      throw new Error("cardkit down");
    },
    sendCard: async () => {
      throw new Error("unexpected card send");
    },
    sendTextChunked: async (options) => {
      sentText.push(options.text);
      return ["om_fallback"];
    },
  };
  const approval = { approval_id: "approval-2", task_id: "task-2", tool_name: "shell" };
  const result = await startCollaborationApproval(account, approval, { to: "chat:oc_group" }, { deps });

  assert.equal(result.messageId, "om_fallback");
  assert.equal(sentText.length, 1);
  assert.match(sentText[0], /处理审批 approval-2 批准/);
  assert.match(sentText[0], /处理审批 approval-2 拒绝/);
  assert.deepEqual(await readStore(storePath), {});
});

test("terminal update finds the card registered by start, and is idempotent", async (t) => {
  const { account, storePath } = await makeAccount(t);
  await rememberCollaborationApproval(account, "approval-3", {
    cardId: "card-3",
    approval: { approval_id: "approval-3" },
  });
  const updates = [];
  const deps = {
    updateCard: async (_account, cardId, _card, sequence) => {
      updates.push({ cardId, sequence });
    },
  };

  assert.equal(await updateCollaborationApproval(account, "approval-3", "approved", { deps }), true);
  assert.deepEqual(updates, [{ cardId: "card-3", sequence: 2 }]);
  assert.equal((await readStore(storePath))["approval:approval-3"].state, "approved");

  assert.equal(await updateCollaborationApproval(account, "approval-3", "approved", { deps }), true);
  assert.equal(updates.length, 1, "repeated terminal update must not hit CardKit again");
});

test("terminal update rejects conflicting transitions and unknown approvals", async (t) => {
  const { account } = await makeAccount(t);
  const deps = { updateCard: async () => {} };
  assert.equal(await updateCollaborationApproval(account, "missing", "approved", { deps }), false);
  await rememberCollaborationApproval(account, "approval-x", { cardId: "card-x", approval: {} });
  await assert.rejects(() => updateCollaborationApproval(account, "approval-x", "pending", { deps }));
  await assert.rejects(() => updateCollaborationApproval(account, "approval-x", "nonsense", { deps }));
});
