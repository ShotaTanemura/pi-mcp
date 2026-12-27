import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import {
  PiCommandError,
  PiRpcClient,
  type ExtensionUiRequest,
  type PiExitInfo,
} from "../src/pi-rpc-client.js";
import { makeTempDir, sleep, STUB_PI, until } from "./helpers.js";

interface Harness {
  client: PiRpcClient;
  events: Record<string, unknown>[];
  dialogs: ExtensionUiRequest[];
  stderr: string[];
  exits: PiExitInfo[];
  sessionDir: string;
}

const harnesses: Harness[] = [];

function startClient(stubArgs: string[] = [], executable = STUB_PI): Harness {
  const sessionDir = makeTempDir();
  const harness: Harness = {
    client: undefined as unknown as PiRpcClient,
    events: [],
    dialogs: [],
    stderr: [],
    exits: [],
    sessionDir,
  };
  harness.client = new PiRpcClient({
    executable,
    args: [
      "--mode",
      "rpc",
      "--session-dir",
      sessionDir,
      "--session-id",
      "s1",
      ...stubArgs,
    ],
    cwd: process.cwd(),
    onEvent: (record) => harness.events.push(record),
    onDialog: (request) => harness.dialogs.push(request),
    onStderr: (line) => harness.stderr.push(line),
    onExit: (info) => harness.exits.push(info),
  });
  harness.client.spawn();
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.client.markExitExpected();
    harness.client.closeStdin();
    harness.client.killGroup("SIGKILL");
    rmSync(harness.sessionDir, { recursive: true, force: true });
  }
});

function ofType(harness: Harness, type: string): Record<string, unknown>[] {
  return harness.events.filter((event) => event.type === type);
}

function messageTexts(harness: Harness): string[] {
  return ofType(harness, "message_end").map((event) => {
    const content = (event.message as { content?: { text?: string }[] })
      .content;
    return content?.[0]?.text ?? "";
  });
}

test("correlates responses by id while another request stays pending", async () => {
  const h = startClient();
  let neverAnswered = false;
  void h.client.request({ type: "__never" }).catch(() => {
    neverAnswered = true;
  });
  const state = await h.client.request<Record<string, unknown>>({
    type: "get_state",
  });
  expect(state).toMatchObject({ isStreaming: false, sessionId: "s1" });
  await sleep(20);
  expect(neverAnswered).toBe(false);
});

test("rejects a failed command with PiCommandError naming the command", async () => {
  const h = startClient();
  const error = await h.client.request({ type: "bogus" }).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(PiCommandError);
  expect((error as PiCommandError).command).toBe("bogus");
  expect((error as PiCommandError).message).toContain("unknown command");
});

test("splits records only on LF and keeps U+2028 and U+2029 inside JSON strings", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/u2028" });
  await until(() => messageTexts(h).length === 1, 3000, "message_end");
  expect(messageTexts(h)[0]).toBe("a\u2028b\u2029c");
});

test("accepts CRLF-terminated records", async () => {
  const h = startClient();
  const record = JSON.stringify({ type: "agent_settled", aborted: false });
  await h.client.send({ type: "__emit_raw", line: `${record}\r` });
  await until(
    () => ofType(h, "agent_settled").length === 1,
    3000,
    "agent_settled",
  );
});

test("reports malformed JSON as a parse response and keeps reading", async () => {
  const h = startClient();
  await h.client.send({ type: "__emit_raw", line: "{oops not json" });
  await until(
    () => ofType(h, "response").some((event) => event.command === "parse"),
    3000,
    "parse response",
  );
  const parse = ofType(h, "response").find(
    (event) => event.command === "parse",
  )!;
  expect(parse.success).toBe(false);
  expect(h.stderr.some((line) => line.includes("parse error"))).toBe(true);
  await expect(h.client.request({ type: "get_state" })).resolves.toMatchObject({
    isStreaming: false,
  });
});

test("reports valid JSON that is not an object as a parse error", async () => {
  const h = startClient();
  await h.client.send({ type: "__emit_raw", line: "[1,2]" });
  await until(
    () =>
      ofType(h, "response").some(
        (event) =>
          event.command === "parse" &&
          String(event.error).includes("not a JSON object"),
      ),
    3000,
    "non-object parse response",
  );
  await expect(h.client.request({ type: "get_state" })).resolves.toMatchObject({
    isStreaming: false,
  });
});

test("prompt dispositions: handled starts no run, started, queued while streaming", async () => {
  const h = startClient();
  expect(
    await h.client.request({ type: "prompt", message: "/handled" }),
  ).toEqual({ disposition: "handled" });
  expect(ofType(h, "agent_start")).toHaveLength(0);

  expect(await h.client.request({ type: "prompt", message: "/hang" })).toEqual({
    disposition: "started",
  });
  expect(
    await h.client.request({
      type: "prompt",
      message: "later",
      streamingBehavior: "steer",
    }),
  ).toEqual({ disposition: "queued" });

  await h.client.request({ type: "abort" });
  await until(
    () => ofType(h, "agent_settled").length === 1,
    3000,
    "aborted settle",
  );
  expect(ofType(h, "agent_settled")[0]).toEqual({
    type: "agent_settled",
    aborted: true,
  });
});

test("emits authoritative message_end, tool events, and agent_settled in order", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/tools" });
  await until(() => ofType(h, "agent_settled").length === 1, 3000, "settle");
  const order = h.events
    .map((event) => event.type)
    .filter((type) =>
      [
        "agent_start",
        "tool_execution_start",
        "tool_execution_end",
        "message_end",
        "agent_end",
        "agent_settled",
      ].includes(String(type)),
    );
  expect(order).toEqual([
    "agent_start",
    "tool_execution_start",
    "tool_execution_end",
    "message_end",
    "agent_end",
    "agent_settled",
  ]);
  expect(messageTexts(h)).toEqual(["used tools"]);
});

test("forwards select dialogs and answers them with a value", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/dialog select" });
  await until(() => h.dialogs.length === 1, 3000, "dialog");
  expect(h.dialogs[0]).toMatchObject({
    method: "select",
    options: ["Allow", "Block"],
  });
  await h.client.respondToDialog(h.dialogs[0]!.id, { value: "Allow" });
  await until(() => messageTexts(h).length === 1, 3000, "dialog settle");
  expect(messageTexts(h)[0]).toBe('dialog:select:{"value":"Allow"}');
});

test("confirm dialogs answered with confirmed and cancel responses reach the extension", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/dialog confirm" });
  await until(() => h.dialogs.length === 1, 3000, "confirm dialog");
  expect(h.dialogs[0]!.message).toBe("All messages will be lost.");
  await h.client.respondToDialog(h.dialogs[0]!.id, { confirmed: false });
  await until(() => messageTexts(h).length === 1, 3000, "confirm settle");
  expect(messageTexts(h)[0]).toBe('dialog:confirm:{"confirmed":false}');

  await h.client.request({ type: "prompt", message: "/dialog input" });
  await until(() => h.dialogs.length === 2, 3000, "input dialog");
  expect(h.dialogs[1]).toMatchObject({
    method: "input",
    placeholder: "type something...",
  });
  await h.client.respondToDialog(h.dialogs[1]!.id, { cancelled: true });
  await until(() => messageTexts(h).length === 2, 3000, "input cancel settle");
  expect(messageTexts(h)[1]).toBe('dialog:input:{"cancelled":true}');
});

test("editor dialogs carry prefill text", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/dialog editor" });
  await until(() => h.dialogs.length === 1, 3000, "editor dialog");
  expect(h.dialogs[0]).toMatchObject({
    method: "editor",
    prefill: "Line 1\nLine 2",
  });
});

test("auto-cancels select dialogs without options", async () => {
  const h = startClient();
  await h.client.send({
    type: "__emit_raw",
    line: JSON.stringify({
      type: "extension_ui_request",
      id: "ui-empty",
      method: "select",
      title: "Pick one",
    }),
  });
  await sleep(50);
  expect(h.dialogs).toHaveLength(0);
});

test("ignores fire-and-forget UI requests", async () => {
  const h = startClient();
  await h.client.request({ type: "prompt", message: "/notify" });
  await until(() => messageTexts(h).length === 1, 3000, "notify settle");
  expect(messageTexts(h)[0]).toBe("notified");
  expect(h.dialogs).toHaveLength(0);
  expect(h.events.some((event) => event.type === "extension_ui_request")).toBe(
    false,
  );
});

test("rejects pending requests on unexpected exit and reports exit info", async () => {
  const h = startClient();
  const pending = h.client.request({ type: "__never" });
  await h.client.send({ type: "prompt", message: "/exit 3" });
  await expect(pending).rejects.toThrow(/exited/);
  await until(() => h.exits.length === 1, 3000, "exit info");
  expect(h.exits[0]).toMatchObject({ code: 3, signal: null, expected: false });
  await expect(h.client.request({ type: "get_state" })).rejects.toThrow(
    /exited/,
  );
});

test("closing stdin after markExitExpected is an expected exit", async () => {
  const h = startClient();
  await h.client.request({ type: "get_state" });
  h.client.markExitExpected();
  h.client.closeStdin();
  await until(() => h.exits.length === 1, 3000, "expected exit");
  expect(h.exits[0]).toMatchObject({ code: 0, expected: true });
});

test("spawn failure of a missing executable is reported as exit info with ENOENT", async () => {
  const h = startClient([], "/nonexistent/pi-binary-xyz");
  await until(() => h.exits.length === 1, 3000, "spawn failure");
  expect(h.exits[0]!.error).toContain("ENOENT");
  await expect(h.client.request({ type: "get_state" })).rejects.toThrow();
});

test("writes a 2 MB command and reads back its response without stalling", async () => {
  const h = startClient();
  const big = `/handled ${"x".repeat(2_000_000)}`;
  await expect(
    h.client.request({ type: "prompt", message: big }),
  ).resolves.toEqual({ disposition: "handled" });
});

test("answers many concurrent commands", async () => {
  const h = startClient();
  const states = await Promise.all(
    Array.from({ length: 100 }, () =>
      h.client.request<Record<string, unknown>>({ type: "get_state" }),
    ),
  );
  expect(states).toHaveLength(100);
  expect(states.every((state) => state.isStreaming === false)).toBe(true);
});

test("forwards stderr lines", async () => {
  const h = startClient();
  await until(
    () => h.stderr.some((line) => line.includes("rpc mode ready")),
    3000,
    "stderr line",
  );
});

test("flushes a final stdout record without a trailing newline", async () => {
  const h = startClient();
  const record = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "trailing" }],
    },
  });
  await h.client.send({ type: "__emit_raw_no_newline", line: record });
  await until(() => messageTexts(h).length === 1, 3000, "trailing record");
  expect(messageTexts(h)[0]).toBe("trailing");
});

test("keeps a large multibyte stdout record intact across chunks", async () => {
  const h = startClient();
  const text = "😀".repeat(60_000);
  const record = JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  await h.client.send({ type: "__emit_raw", line: record });
  await until(() => messageTexts(h).length === 1, 5000, "large record");
  expect(messageTexts(h)[0]).toBe(text);
});
