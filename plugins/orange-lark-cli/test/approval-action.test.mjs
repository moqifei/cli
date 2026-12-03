import assert from "node:assert/strict";
import test from "node:test";

import { handleCardActionEvent } from "../src/ask-user.mjs";

const LOG = { info() {}, warn() {}, error() {} };

function harness() {
  const injected = [];
  return {
    injected,
    runtime: {
      async dispatchSyntheticUserMessage(message) {
        injected.push(message);
      },
    },
    account: { accountId: "work" },
  };
}

test("approval button feeds the exact Orange command back as a synthetic message", async () => {
  const { injected, runtime, account } = harness();
  const result = await handleCardActionEvent(
    {
      type: "card.action.trigger",
      event_id: "approval-action-1",
      action_name: "orange_collaboration_approve_approval-1",
      chat_id: "oc_group",
      chat_type: "",
      operator_id: "ou_admin",
      message_id: "om_card",
    },
    { account, runtime, log: LOG },
  );

  assert.equal(result.handled, true);
  assert.match(result.note, /approve_collaboration/);
  assert.equal(injected.length, 1);
  assert.equal(injected[0].text, "处理审批 approval-1 批准");
  assert.equal(injected[0].chatId, "oc_group");
  assert.equal(injected[0].senderId, "ou_admin");
  assert.equal(injected[0].chatType, "group");
  assert.match(injected[0].idSuffix, /collaboration-approval:approval-1/);
});

test("reject button uses the reject command from action_value", async () => {
  const { injected, runtime, account } = harness();
  const result = await handleCardActionEvent(
    {
      type: "card.action.trigger",
      event_id: "approval-action-2",
      action_name: "orange_collaboration_reject_approval-2",
      action_value: { action: "reject_collaboration", approval_id: "approval-2" },
      chat_id: "oc_group",
      chat_type: "p2p",
      operator_id: "ou_admin",
      message_id: "om_card",
    },
    { account, runtime, log: LOG },
  );

  assert.equal(result.handled, true);
  assert.match(result.note, /reject_collaboration/);
  assert.equal(injected.length, 1);
  assert.equal(injected[0].text, "处理审批 approval-2 拒绝");
  assert.equal(injected[0].chatType, "direct");
});

test("a repeated card action is ignored", async () => {
  const { injected, runtime, account } = harness();
  const event = {
    type: "card.action.trigger",
    event_id: "approval-action-dup",
    action_name: "approve_collaboration_approval-3",
    chat_id: "oc_group",
    operator_id: "ou_admin",
    message_id: "om_card",
  };
  await handleCardActionEvent(event, { account, runtime, log: LOG });
  await handleCardActionEvent(event, { account, runtime, log: LOG });
  assert.equal(injected.length, 1);
});

test("non-approval card actions are left to the ask-user handler", async () => {
  const { injected, runtime, account } = harness();
  const result = await handleCardActionEvent(
    { type: "card.action.trigger", event_id: "other-action", action_name: "unrelated" },
    { account, runtime, log: LOG },
  );
  assert.equal(result.handled, false);
  assert.equal(injected.length, 0);
});
