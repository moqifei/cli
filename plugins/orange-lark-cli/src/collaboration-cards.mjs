import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createCard as createCardEntity, updateCard } from "./cardkit.mjs";
import { buildCollaborationApprovalCard } from "./card.mjs";
import { sendCard, sendTextChunked } from "./outbound.mjs";

const writes = new Map();
const TERMINAL_STATES = new Set(["approved", "denied", "expired", "interrupted", "cancelled"]);

/** Remember a newly created card so terminal updates can find it later. */
export async function rememberCollaborationApproval(account, approvalId, value) {
  if (!approvalId || !value?.cardId) return;
  return serializeWrite(account, async () => {
    const store = await readStore(account);
    store[`approval:${approvalId}`] = {
      ...value,
      state: "pending",
      sequence: 1,
      updatedAt: Date.now(),
    };
    await writeStore(account, store);
  });
}

/**
 * Build, register and send the initial interactive approval card.
 * `deps` is injectable so the flow can be unit tested without a CLI binary.
 */
export async function startCollaborationApproval(account, approval, params, { log, deps = {} } = {}) {
  const approvalId = String(approval?.approval_id ?? "");
  const create = deps.createCardEntity ?? createCardEntity;
  const send = deps.sendCard ?? sendCard;
  const sendText = deps.sendTextChunked ?? sendTextChunked;
  const card = buildCollaborationApprovalCard(approval);
  const argumentsText =
    typeof approval?.arguments === "string"
      ? approval.arguments
      : JSON.stringify(approval?.arguments ?? {});
  try {
    const cardId = await create(account, card, { log });
    await rememberCollaborationApproval(account, approvalId, {
      cardId,
      approval: { ...approval, arguments: argumentsText },
    });
    const sent = await send({
      cliPath: account.cliPath,
      configDir: account.configDir,
      cwd: account.scratchDir,
      identity: account.identity,
      to: params?.to,
      content: { type: "card", data: { card_id: cardId } },
      replyToMessageId: approval?.reply_to_message_id,
      replyInThread: account.replyInThread,
      timeoutMs: account.sendTimeoutMs,
      env: account.env,
      idempotencyKey: `approval-${approvalId}`,
      log,
    });
    return { messageId: sent?.messageId };
  } catch (error) {
    log?.warn?.(`collaboration approval card failed: ${error?.message ?? error}`);
    const text =
      `需要群内授权后才能继续执行：${String(approval?.tool_name ?? "操作")}` +
      `（任务 ${String(approval?.task_id ?? "未知")}）。审批卡片发送失败；` +
      `可回复“处理审批 ${approvalId} 批准”或“处理审批 ${approvalId} 拒绝”。`;
    const ids = await sendText({
      cliPath: account.cliPath,
      configDir: account.configDir,
      cwd: account.scratchDir,
      identity: account.identity,
      to: params?.to,
      text,
      timeoutMs: account.sendTimeoutMs,
      env: account.env,
      log,
    });
    return { messageId: ids?.[0] };
  }
}

function storePath(account) {
  return join(account.configDir, "orange-lark-cli", "collaboration-cards.json");
}

async function readStore(account) {
  try {
    const value = JSON.parse(await readFile(storePath(account), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function serializeWrite(account, operation) {
  const path = storePath(account);
  const previous = writes.get(path) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  writes.set(path, next);
  return next.finally(() => {
    if (writes.get(path) === next) writes.delete(path);
  });
}

async function writeStore(account, store) {
  const path = storePath(account);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(store), { mode: 0o600 });
  await rename(temporaryPath, path);
}

/** Update an existing approval card. Repeated terminal controls are idempotent. */
export async function updateCollaborationApproval(account, approvalId, state, { log, deps = {} } = {}) {
  if (!approvalId || !TERMINAL_STATES.has(state)) {
    throw new Error(`invalid collaboration approval update (${approvalId || "missing id"}, ${state || "missing state"})`);
  }
  return serializeWrite(account, async () => {
    const store = await readStore(account);
    const key = `approval:${approvalId}`;
    const approval = store[key];
    if (!approval?.cardId) return false;
    if (approval.state === state && !approval.pendingState) return true;
    const recoveryInterrupt = approval.state === "approved" && state === "interrupted";
    if ((approval.state !== "pending" && !recoveryInterrupt) || (approval.pendingState && approval.pendingState !== state)) return false;

    // Persist intent before the network call. If the process dies after CardKit
    // accepts the update, Orange can safely retry and advance the sequence.
    const sequence = Number(approval.sequence || 1) + 1;
    store[key] = { ...approval, pendingState: state, sequence, updatedAt: Date.now() };
    await writeStore(account, store);
    try {
      await (deps.updateCard ?? updateCard)(
        account,
        approval.cardId,
        buildCollaborationApprovalCard(approval.approval ?? approval, state),
        sequence,
        { log },
      );
      store[key] = { ...store[key], state, updatedAt: Date.now() };
      delete store[key].pendingState;
      await writeStore(account, store);
      return true;
    } catch (error) {
      log?.warn?.(`collaboration approval card update failed (${approvalId}): ${error?.message ?? error}`);
      throw error;
    }
  });
}
