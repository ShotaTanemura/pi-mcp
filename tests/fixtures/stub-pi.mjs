#!/usr/bin/env node
// Scripted stand-in for `pi --mode rpc`. It speaks the same JSONL protocol and reacts to
// prompts whose first word starts with "/", so tests can drive exact behaviors without a model.
// Usage: stub-pi.mjs --mode rpc --session-dir <dir> --session-id <id> [extension flags...]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const argValue = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};
const sessionDir = argValue("--session-dir");
const sessionId = argValue("--session-id") ?? "stub-session";

if (sessionDir) {
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: "session", id: sessionId })}\n`,
  );
  writeFileSync(join(sessionDir, "argv.json"), JSON.stringify(argv));
}

process.stderr.write("stub-pi: rpc mode ready\n");

let streaming = false;
let activeTool = null;
let runTimer = null;
let steering = [];
let followUps = [];
const dialogWaiters = new Map();
let dialogCount = 0;
let toolCount = 0;

const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id, command, data) =>
  send({ type: "response", id, command, success: true, data });
const fail = (id, command, error) =>
  send({ type: "response", id, command, success: false, error });

function later(ms, fn) {
  runTimer = setTimeout(() => {
    runTimer = null;
    fn();
  }, ms);
}

function cancelLater() {
  if (runTimer) clearTimeout(runTimer);
  runTimer = null;
}

function assistantEnd(text, stopReason = "stop", errorMessage) {
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    usage: { input: 1, output: 1, totalTokens: 2 },
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  send({ type: "message_end", message });
}

function startTool(name) {
  activeTool = { id: `call_${++toolCount}`, name };
  send({
    type: "tool_execution_start",
    toolCallId: activeTool.id,
    toolName: name,
    args: {},
  });
}

function endTool() {
  if (!activeTool) return;
  send({
    type: "tool_execution_end",
    toolCallId: activeTool.id,
    toolName: activeTool.name,
    result: { content: [] },
    isError: false,
  });
  activeTool = null;
}

function finishRun(aborted) {
  streaming = false;
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted });
}

// Finishes the current model turn. Queued steering and follow-up messages continue the session
// with a new run, which emits agent_start again but no agent_settled in between.
function settle(aborted) {
  if (!aborted && steering.length > 0) {
    const next = steering.shift();
    send({ type: "agent_end", messages: [], willRetry: false });
    startRun(next, `steered: ${next}`);
    return;
  }
  if (!aborted && followUps.length > 0) {
    const next = followUps.shift();
    send({ type: "agent_end", messages: [], willRetry: false });
    startRun(next, `follow-up: ${next}`);
    return;
  }
  finishRun(aborted);
}

function reply(text) {
  assistantEnd(text);
  settle(false);
}

function openDialog(method, onAnswer) {
  const id = `ui-${++dialogCount}`;
  const request = {
    type: "extension_ui_request",
    id,
    method,
    title: `${method} title`,
  };
  if (method === "select") {
    request.title = "Allow dangerous command?";
    request.options = ["Allow", "Block"];
  } else if (method === "confirm") {
    request.title = "Clear session?";
    request.message = "All messages will be lost.";
  } else if (method === "input") {
    request.title = "Enter a value";
    request.placeholder = "type something...";
  } else if (method === "editor") {
    request.title = "Edit some text";
    request.prefill = "Line 1\nLine 2";
  }
  send(request);
  dialogWaiters.set(id, onAnswer);
}

function dialogRunReply(method) {
  return (answer) => {
    const payload = {
      value: answer.value,
      confirmed: answer.confirmed,
      cancelled: answer.cancelled,
    };
    reply(`dialog:${method}:${JSON.stringify(payload)}`);
  };
}

// Starts a model run. `replyText` overrides the directive-driven behavior (used for steering).
function startRun(message, replyText) {
  streaming = true;
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  if (replyText !== undefined) {
    later(10, () => reply(replyText));
    return;
  }
  const space = message.indexOf(" ");
  const verb = space === -1 ? message : message.slice(0, space);
  const rest = space === -1 ? "" : message.slice(space + 1);
  switch (verb) {
    case "/slow":
      later(Number(rest) || 100, () => reply(`echo: ${message}`));
      return;
    case "/tools":
      startTool("bash");
      later(30, () => {
        endTool();
        reply("used tools");
      });
      return;
    case "/fail":
      assistantEnd("", "error", `boom: ${message}`);
      settle(false);
      return;
    case "/abort":
      assistantEnd("was aborting", "aborted");
      settle(true);
      return;
    case "/hang":
      startTool("bash");
      return;
    case "/dialog":
      openDialog(rest || "select", dialogRunReply(rest || "select"));
      return;
    case "/notify":
      send({
        type: "extension_ui_request",
        id: `ui-${++dialogCount}`,
        method: "notify",
        message: "heads up",
        notifyType: "info",
      });
      send({
        type: "extension_ui_request",
        id: `ui-${++dialogCount}`,
        method: "setStatus",
        statusKey: "stub",
        statusText: "busy",
      });
      reply("notified");
      return;
    case "/u2028":
      reply("a\u2028b\u2029c");
      return;
    case "/exit":
      later(20, () => process.exit(rest === "" ? 3 : Number(rest)));
      return;
    case "/crash":
      later(10, () => process.exit(7));
      return;
    case "/spawnchild": {
      const child = spawn("sleep", ["600"], { stdio: "ignore" });
      if (sessionDir)
        writeFileSync(join(sessionDir, "childpid"), String(child.pid));
      process.stderr.write(`childpid:${child.pid}\n`);
      reply("spawned");
      return;
    }
    case "/spawnchild-ignore-term": {
      const child = spawn("sh", ["-c", 'trap "" TERM; sleep 600'], {
        stdio: "ignore",
      });
      if (sessionDir)
        writeFileSync(join(sessionDir, "childpid"), String(child.pid));
      process.stderr.write(`childpid:${child.pid}\n`);
      reply("spawned");
      return;
    }
    case "/multi":
      assistantEnd("first");
      assistantEnd("final");
      settle(false);
      return;
    case "/argv":
      reply(JSON.stringify(argv));
      return;
    default:
      later(10, () => reply(`echo: ${message}`));
  }
}

function handlePrompt(id, message) {
  if (streaming) {
    fail(id, "prompt", "agent is streaming; specify streamingBehavior");
    return;
  }
  const verb = message.split(" ")[0];
  if (verb === "/no-response") return;
  if (verb === "/handled") {
    respond(id, "prompt", { disposition: "handled" });
    return;
  }
  if (verb === "/handled-dialog") {
    respond(id, "prompt", { disposition: "handled" });
    openDialog("confirm", () => undefined);
    return;
  }
  if (verb === "/background") {
    // An extension starts a run on its own; the prompt itself is handled.
    respond(id, "prompt", { disposition: "handled" });
    later(20, () => startRun("background work", "background: done"));
    return;
  }
  respond(id, "prompt", { disposition: "started" });
  startRun(message);
}

function handleCommand(command) {
  const id = typeof command.id === "string" ? command.id : undefined;
  switch (command.type) {
    case "get_state":
      respond(id, "get_state", {
        isStreaming: streaming,
        sessionId,
        sessionFile: sessionDir
          ? join(sessionDir, `${sessionId}.jsonl`)
          : undefined,
      });
      return;
    case "prompt": {
      const message =
        typeof command.message === "string" ? command.message : "";
      if (streaming && command.streamingBehavior !== undefined) {
        if (command.streamingBehavior === "followUp") followUps.push(message);
        else steering.push(message);
        respond(id, "prompt", { disposition: "queued" });
        return;
      }
      handlePrompt(id, message);
      return;
    }
    case "steer":
      if (!streaming) {
        fail(id, "steer", "agent is not streaming");
        return;
      }
      steering.push(command.message ?? "");
      respond(id, "steer", { disposition: "queued" });
      return;
    case "follow_up":
      if (!streaming) {
        fail(id, "follow_up", "agent is not streaming");
        return;
      }
      followUps.push(command.message ?? "");
      respond(id, "follow_up", { disposition: "queued" });
      return;
    case "abort":
      steering = [];
      followUps = [];
      dialogWaiters.clear();
      cancelLater();
      if (streaming) {
        endTool();
        settle(true);
      }
      respond(id, "abort");
      return;
    case "clear_queue": {
      const data = { steering, followUp: followUps };
      steering = [];
      followUps = [];
      respond(id, "clear_queue", data);
      return;
    }
    case "extension_ui_response": {
      const waiter = dialogWaiters.get(command.id);
      if (waiter) {
        dialogWaiters.delete(command.id);
        waiter(command);
      }
      return;
    }
    case "__emit_raw":
      process.stdout.write(`${command.line}\n`);
      return;
    case "__emit_raw_no_newline":
      process.stdout.write(command.line);
      setTimeout(() => process.exit(0), 10);
      return;
    case "__never":
      return;
    default:
      fail(
        id,
        String(command.type),
        `unknown command: ${String(command.type)}`,
      );
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index === -1) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    try {
      handleCommand(JSON.parse(line));
    } catch (error) {
      process.stderr.write(
        `stub-pi: failed to handle command: ${error.message}\n`,
      );
    }
  }
});
