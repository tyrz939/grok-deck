import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseUpdates } from "../lib/history.js";
import { cleanImages } from "../lib/images.js";
import { hostAllowedName, isAllowedIp, isPrivateLan, lanHostAllowed } from "../lib/net.js";
import { contrastText, cssColor, neutralThemeColor, neutralVars, parseColors, prettifySlug, slugifyName, themeCss } from "../lib/theme.js";
import { applyEvent, extractImages, plainText } from "../public/reduce.js";
import { copyText } from "../public/clipboard.js";
import { composerAction, hasComposerContent, mergeDraft, swallowPairedClick } from "../public/composer.js";
import { applyReasoning, applyReview, longRunActive, modeChoice, reasoningChoice, reasoningChipText, REVIEW_HELP } from "../public/options.js";
import { findRefs, parseMedia, renderMarkdown, rewriteRefs } from "../public/markdown.js";
import { accountBody, createBillingCache, parseBilling, planUsageLabel } from "../lib/billing.js";
import { lastMessageSnippet } from "../lib/sessions.js";
import { buildSkillPlugin, frontmatterField, skillsFromCommands } from "../lib/skills.js";
import fsp from "node:fs/promises";
import { hasDone, intervalLabel, parseInterval, parseLoopCommand, runLabel, validateLoop } from "../lib/loops.js";

test("allows only loopback and Tailscale", () => {
  for (const ip of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "100.64.0.1", "100.64.0.10", "100.127.255.255"]) {
    assert.equal(isAllowedIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "10.1.2.3", "192.168.1.50", "172.16.0.1", "172.31.255.255", "1.1.1.1", "100.63.1.1", "100.128.0.1", "0.0.0.0", "", "not-an-ip"]) {
    assert.equal(isAllowedIp(ip), false, ip);
  }
});

test("LAN (RFC1918) clients are accepted only on the TLS listener", () => {
  for (const ip of ["10.1.2.3", "192.168.1.50", "::ffff:192.168.1.5", "172.16.0.1", "172.31.255.255"]) {
    assert.equal(isPrivateLan(ip), true, ip);
    assert.equal(isAllowedIp(ip), false, "plain " + ip);
    assert.equal(isAllowedIp(ip, { tls: true }), true, "tls " + ip);
  }
  for (const ip of ["172.32.0.1", "192.169.0.1", "8.8.8.8", "11.0.0.1", "", "1.2.3"]) {
    assert.equal(isPrivateLan(ip), false, ip);
    assert.equal(isAllowedIp(ip, { tls: true }), false, "tls " + ip);
  }
});

test("LAN host guard: LAN IP, hostname and .local on the TLS port only", () => {
  const names = ["192.168.1.50", "myhost", "myhost.local"];
  for (const h of ["192.168.1.50:8788", "myhost:8788", "MYHOST.local:8788", "myhost.local"]) assert.equal(lanHostAllowed(h, { names, port: 8788 }), true, h);
  for (const h of ["192.168.1.50:8787", "evil.example:8788", "myhost.evil:8788", "", "localhost:8788", "192.168.1.5:8788"]) assert.equal(lanHostAllowed(h, { names, port: 8788 }), false, h);
});

test("an unknown tailnet name does not allow every ts.net host", () => {
  assert.equal(hostAllowedName("evil.example.ts.net", { known: ["localhost"], tailnetName: "" }), false);
  assert.equal(hostAllowedName("myhost.tail.ts.net:443", { known: [], tailnetName: "myhost.tail.ts.net" }), true);
  assert.equal(hostAllowedName("evil.example.ts.net", { known: [], tailnetName: "myhost.tail.ts.net" }), false);
  assert.equal(hostAllowedName("localhost", { known: ["localhost"], tailnetName: "" }), true);
});

test("parses omarchy colors and names", () => {
  const colors = parseColors(`
# comment
mode = "dark"
accent = "#F3B77B"
background = '#151E26'
foreground = "#ECE5D8"
`);
  assert.equal(colors.mode, "dark");
  assert.equal(colors.accent, "#F3B77B");
  assert.equal(colors.background, "#151E26");
  assert.equal(prettifySlug("theme-liftoff"), "Theme Liftoff");
  assert.equal(slugifyName("Theme Liftoff"), "theme-liftoff");
  assert.equal(contrastText("#F3B77B"), "#16130f");
  assert.equal(contrastText("#1e66f5"), "#fffaf4");
  assert.equal(cssColor("#abc</style><form>", "#151E26"), "#151E26");
  assert.equal(cssColor("#abc", ""), "#abc");
  const css = themeCss({ vars: { "--bg": "#abc</style><form action=http://evil>", "--fg": "#ECE5D8", "color": "red" } });
  assert.equal(css.includes("</style>"), false);
  assert.match(css, /--fg:#ECE5D8/);
  const dark = themeCss({ vars: neutralVars("dark") });
  const light = themeCss({ vars: neutralVars("light") });
  assert.match(dark, /--bg:#000000/);
  assert.match(dark, /--accent:#ffffff/);
  assert.match(light, /--bg:#ffffff/);
  assert.match(light, /--accent:#000000/);
  assert.equal(neutralThemeColor("light"), "#ffffff");
  assert.equal(neutralThemeColor("nope"), "#000000");
  assert.equal(dark.includes("#7aa2f7"), false);
});

test("reduces streaming events without duplicating snapshots", () => {
  const state = { messages: [], n: 0 };
  applyEvent(state, { type: "thought", data: "Hmm" });
  applyEvent(state, { type: "thought", data: "Hmm." });
  applyEvent(state, { type: "text", data: "pon" });
  applyEvent(state, { type: "text", data: "g" });
  applyEvent(state, { type: "tool_call", toolCallId: "c1", toolName: "read_file", title: "Read", rawInput: { target_file: "SPEC.md" } });
  applyEvent(state, { type: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { ok: true } });
  applyEvent(state, { type: "text", data: "Done" });
  applyEvent(state, { type: "end", stopReason: "end_turn" });
  assert.equal(state.messages.find((message) => message.role === "thought").text, "Hmm.");
  assert.equal(state.messages.filter((message) => message.role === "assistant").map((message) => message.text).join("|"), "pong|Done");
  const tool = state.messages.find((message) => message.role === "tool");
  assert.equal(tool.tool.status, "completed");
  assert.match(tool.tool.input, /SPEC.md/);
  assert.equal(state.ended, true);
});

test("parses saved session updates", () => {
  const messages = parseUpdates(
    [
      JSON.stringify({ params: { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" } } } }),
      JSON.stringify({ params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Think" } } } }),
      JSON.stringify({ params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } } }),
      JSON.stringify({
        params: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            title: "Read file",
            rawInput: { target_file: "a.txt" },
            _meta: { "x.ai/tool": { name: "read_file" } },
          },
        },
      }),
      JSON.stringify({
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "t1",
            status: "completed",
            content: [{ type: "text", text: "contents" }],
          },
        },
      }),
    ].join("\n")
  );
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "thought", "assistant", "tool"]
  );
  assert.equal(messages[0].text, "Hi");
  assert.equal(messages[3].tool.name, "read_file");
  assert.equal(messages[3].tool.output, "contents");
  assert.equal(messages[3].tool.status, "completed");
});

test("keeps image blocks out of text and on the message", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const messages = parseUpdates(
    [
      JSON.stringify({ params: { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Look" } } } }),
      JSON.stringify({ params: { update: { sessionUpdate: "image_dropped", notes: ["Image 1 was left out."] } } }),
      JSON.stringify({ params: { update: { sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data: png } } } }),
      JSON.stringify({
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "shot",
            status: "completed",
            title: "Screenshot",
            content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png } }],
            rawOutput: { type: "ReadFile", ImageContent: { data: png, mime_type: "image/png" } },
          },
        },
      }),
    ].join("\n")
  );
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].text, "Look");
  assert.equal(messages[0].images[0].mime, "image/png");
  assert.equal(messages[1].text, "Image 1 was left out.");
  const tool = messages.find((message) => message.role === "tool");
  assert.equal(tool.tool.images.length, 1);
  assert.equal(tool.tool.images[0].data, png);
  assert.equal(String(tool.tool.output || "").includes(png), false);
  const found = extractImages({ ImageContent: { data: png, mime_type: "image/png" } });
  assert.equal(found[0].mime, "image/png");
  assert.equal(plainText({ type: "image", mimeType: "image/png", data: png }), "");
  const state = { messages: [], n: 0 };
  applyEvent(state, { type: "tool_call_update", toolCallId: "c2", status: "completed", images: found, content: "" });
  assert.equal(state.messages[0].tool.images[0].data, png);
  assert.equal(cleanImages([{ mime: "image/png", data: png }])[0].mime, "image/png");
  assert.throws(() => cleanImages([{ mime: "image/svg+xml", data: png }]), /JPEG/);
});

test("stores a scrypt hash and a session cookie secret", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "grok-deck-auth-"));
  process.env.DATA_DIR = dir;
  try {
    const auth = await import("../lib/auth.js");
    assert.equal((await auth.getAuthStatus()).needsSetup, true);
    await auth.setPassword("correct horse battery");
    await assert.rejects(auth.setPassword("another password here"), /already set/);
    assert.equal(await auth.verifyPassword("wrong password"), false);
    assert.equal(await auth.verifyPassword("correct horse battery"), true);
    const session = await auth.createSession();
    assert.equal(typeof session.token, "string");
    assert.equal((await auth.sessionFromToken(session.token))?.ok, true);
    await auth.destroySession(session.token);
    assert.equal(await auth.sessionFromToken(session.token), null);
    const raw = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "auth.json"), "utf8"));
    assert.equal(raw.includes("correct horse battery"), false);
    assert.match(raw, /scrypt|hash/i);
    const sessions = await import("../lib/sessions.js");
    assert.equal(sessions.cleanAppearance("light"), "light");
    assert.equal(sessions.cleanAppearance("dark"), "dark");
    assert.equal(sessions.cleanAppearance("nope"), "dark");
    assert.equal(await sessions.getAppearance(), "dark");
    assert.equal(await sessions.setAppearance("light"), "light");
    assert.equal(await sessions.getAppearance(), "light");
    assert.equal(await sessions.setAppearance("nope"), "dark");
    const meta = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "meta.json"), "utf8"));
    assert.match(meta, /"appAppearance": "dark"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maps ACP updates and approvals", async () => {
  const { fromAcp, permissionKind } = await import("../lib/runner.js");
  const call = fromAcp({
    sessionUpdate: "tool_call",
    toolCallId: "t9",
    title: "run_terminal_command",
    rawInput: { command: "uptime", description: "Check load" },
    _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } },
  });
  assert.equal(call.toolName, "run_terminal_command");
  assert.equal(call.rawInput, "uptime");
  assert.equal(fromAcp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }).data, "hi");
  assert.equal(permissionKind({ toolCall: { kind: "execute" } }), "execute");
  assert.equal(permissionKind({ toolCall: { kind: "edit" } }), "edit");
  const state = { messages: [], n: 0 };
  applyEvent(state, call);
  applyEvent(state, { type: "permission", reqId: "r1", toolCallId: "t9", kind: "execute", detail: "uptime" });
  assert.equal(state.messages[0].tool.status, "waiting");
  assert.equal(state.messages[0].tool.waiting.reqId, "r1");
  applyEvent(state, { type: "permission_resolved", reqId: "r1", toolCallId: "t9", decision: "deny", by: "user" });
  applyEvent(state, { type: "tool_call_update", toolCallId: "t9", status: "failed", content: "User rejected the execution" });
  assert.equal(state.messages[0].tool.status, "denied");
  assert.equal(state.messages[0].tool.waiting, undefined);
  applyEvent(state, { type: "end", stopReason: "denied" });
  assert.match(state.messages.at(-1).text, /Denied/);
});

test("tracks subagents, nested steps and their approvals", async () => {
  const { subagentEvent } = await import("../lib/runner.js");
  const { applyEvent } = await import("../public/reduce.js");
  const { parseUpdates } = await import("../lib/history.js");
  const spawned = subagentEvent({ sessionUpdate: "subagent_spawned", subagent_id: "s1", child_session_id: "s1", description: "plan it", subagent_type: "grok-deck-ultra:planner" });
  assert.equal(spawned.name, "plan it");
  const state = { messages: [] };
  applyEvent(state, spawned);
  applyEvent(state, { type: "tool_call", toolCallId: "c1", title: "ls", sub: "s1" });
  applyEvent(state, { type: "permission", reqId: "r1", toolCallId: "c1", kind: "execute", sub: "s1" });
  assert.equal(state.waiting, 1);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].sub.messages[0].tool.status, "waiting");
  applyEvent(state, { type: "permission_resolved", reqId: "r1", toolCallId: "c1", decision: "auto", kind: "execute", sub: "s1" });
  assert.equal(state.waiting, 0);
  assert.deepEqual(state.autoApprove, ["all"]);
  const done = subagentEvent({ sessionUpdate: "subagent_finished", subagent_id: "s1", status: "completed", tokens_used: 1200, output: "Plan ready." });
  applyEvent(state, done);
  assert.equal(state.messages[0].sub.status, "completed");
  assert.equal(state.messages[0].sub.tokens, 1200);
  assert.equal(state.messages[0].sub.messages[0].tool.status, "completed");
  const hist = parseUpdates([
    JSON.stringify({ params: { update: { sessionUpdate: "subagent_spawned", subagent_id: "s2", description: "review" } } }),
    JSON.stringify({ params: { update: { sessionUpdate: "subagent_finished", subagent_id: "s2", status: "completed", tokens_used: 5, output: "Ship it." } } }),
  ].join("\n"));
  assert.equal(hist[0].role, "subagent");
  assert.equal(hist[0].sub.summary, "Ship it.");
});

import { buildPacket, cancelDisposition, claimsDone, extractVerdict, issuesPrompt, longRunReviewOutcome, normalizeVerdict, riskSignals, shouldReview } from "../lib/skeptic.js";
import { isCheckCommand, newProof, proofSummary, proofVerdict, trackProof } from "../lib/evidence.js";
import { LONG_RULES, backoffMs, budgetExceeded, checksChanged, checksHash, gateStale, longrunKeyword, parseGoal, parseProgress, ranClean, stuckAction, watchdogShouldResume } from "../lib/longrun.js";
import { reviewerArgs } from "../lib/skeptic.js";
import { canOpenWake, cleanContextWindow, contextWindowFor, fromAcp, noteSubagentTokens, watchPayload } from "../lib/runner.js";
import { clearCookie, readCookie } from "../lib/auth.js";
import { resolveInside } from "../lib/sessions.js";
import { spawnSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";

test("skeptic gate: only risky or larger turns with a completion claim", () => {
  const edited = { edits: 1, files: [] };
  const base = { mode: "auto", stopReason: "end_turn", summary: edited, finalText: "Fixed the bug and all tests pass.", info: { files: ["a.js"], lines: 10, evidenceTone: "ok" } };
  assert.equal(shouldReview(base).run, false);
  assert.equal(shouldReview({ ...base, mode: "off" }).run, false);
  assert.equal(shouldReview({ ...base, mode: "off", manual: true }).run, true);
  assert.equal(shouldReview({ ...base, info: { ...base.info, files: ["a", "b", "c", "d"] } }).run, true);
  assert.equal(shouldReview({ ...base, info: { ...base.info, lines: 200 } }).run, true);
  assert.equal(shouldReview({ ...base, info: { ...base.info, evidenceTone: "warn" } }).run, true);
  assert.equal(shouldReview({ ...base, info: { ...base.info, files: ["lib/auth.js"] } }).run, true);
  assert.equal(shouldReview({ ...base, info: { ...base.info, files: ["README.md"], lines: 5 } }).run, false);
  assert.equal(shouldReview({ ...base, info: { ...base.info, files: ["README.md"], evidenceTone: "warn" } }).run, false);
  assert.equal(shouldReview({ ...base, info: { ...base.info, files: ["README.md"], lines: 300 } }).run, true);
  assert.equal(shouldReview({ ...base, stopReason: "cancelled", info: { ...base.info, lines: 200 } }).run, false);
  assert.equal(shouldReview({ ...base, summary: { edits: 0 }, info: { ...base.info, lines: 200 } }).run, false);
  assert.equal(shouldReview({ ...base, finalText: "Which option do you want?", info: { ...base.info, lines: 200 } }).run, false);
  assert.equal(shouldReview({ ...base, mode: "always", info: { files: ["a.js"], lines: 1 } }).run, true);
  assert.deepEqual(riskSignals({ files: ["x.js"], lines: 1 }), []);
  assert.ok(claimsDone("All done, tests pass") && !claimsDone("") && !claimsDone("I looked around."));
});

test("skeptic verdict parsing demotes issues without evidence", () => {
  const text = 'Thinking {not json} then {"verdict":"issues","summary":"s","issues":[{"severity":"high","title":"A","evidence":"ran x, exit 1 with a stack trace"},{"severity":"high","title":"B","evidence":""},{"severity":"low","title":"C","where":"f:1","evidence":"file f line 1 shows the bug"}],"unverified":["u"],"ran":[{"command":"x","exit":1}]}';
  const clean = normalizeVerdict(extractVerdict(text));
  assert.equal(clean.verdict, "issues");
  assert.deepEqual(clean.issues.map((i) => i.title), ["A", "C"]);
  assert.ok(clean.unverified.some((u) => u.startsWith("B")));
  assert.equal(normalizeVerdict(extractVerdict('{"verdict":"issues","issues":[{"title":"x","evidence":""}]}')).verdict, "pass");
  assert.equal(extractVerdict("no json here"), null);
  assert.ok(issuesPrompt(clean).includes("[high] A"));
  assert.ok(buildPacket({ cwd: "/p", asked: "do x", finalText: "done", files: ["a"], execs: [{ command: "npm test", code: 0 }], evidenceText: "ok", state: { git: true, lines: 3 } }).includes("exit 0: npm test"));
});

test("proof summary tracks edited files and checks after the last edit", () => {
  const proof = newProof();
  trackProof(proof, { sessionUpdate: "tool_call", toolCallId: "1", title: "search_replace", _meta: { "x.ai/tool": { name: "search_replace" } } });
  trackProof(proof, { sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed", content: [{ type: "diff", path: "/p/a.js" }], rawOutput: { type: "SearchReplace" } });
  assert.deepEqual(proofSummary(proof), { edits: 1, files: ["/p/a.js"], commands: 0, checkedAfterEdit: false, lastCheckFailed: false });
  trackProof(proof, { sessionUpdate: "tool_call_update", toolCallId: "2", status: "completed", rawOutput: { type: "Bash", command: "npm test", exit_code: 1 } });
  const s = proofSummary(proof);
  assert.equal(s.checkedAfterEdit, true);
  assert.equal(s.lastCheckFailed, true);
  trackProof(proof, { sessionUpdate: "tool_call_update", toolCallId: "3", status: "completed", rawOutput: { type: "Bash", command: "true", exit_code: 0 } });
  assert.equal(proofVerdict(proof).tone, "warn");
  trackProof(proof, { sessionUpdate: "tool_call_update", toolCallId: "4", status: "completed", rawOutput: { type: "Bash", command: "git status && npm test", exit_code: 0 } });
  assert.equal(proofVerdict(proof).tone, "ok");
});

test("a no-op is not a check and a read-only prefix does not hide one", () => {
  assert.equal(isCheckCommand("true"), false);
  assert.equal(isCheckCommand(":"), false);
  assert.equal(isCheckCommand("exit 0"), false);
  assert.equal(isCheckCommand("git status"), false);
  assert.equal(isCheckCommand("cd /tmp && true"), false);
  assert.equal(isCheckCommand("git status && npm test"), true);
  assert.equal(isCheckCommand("npm test && git status"), true);
  assert.equal(isCheckCommand("npm test"), true);
});

test("ask-mode DONE ignores a passing check that is followed by an edit", () => {
  const turn = { proof: { seq: [
    { edit: true },
    { command: "test -f ok.txt", code: 0 },
    { command: "grep -q yes ok.txt", code: 0 },
    { edit: true },
  ] } };
  assert.equal(ranClean(turn, "test -f ok.txt"), false);
  assert.equal(ranClean({ proof: { seq: [{ edit: true }, { command: "test -f ok.txt", code: 0 }] } }, "test -f ok.txt"), true);
  assert.equal(ranClean({ proof: { seq: [{ command: "cd . && grep -q yes ok.txt", code: 0 }] } }, "grep -q yes ok.txt"), true);
  assert.equal(longrunKeyword("body\nLONGRUN: DONE\ntrailing prose"), "");
  assert.equal(longrunKeyword("LONGRUN: CONTINUE (not DONE yet)"), "CONTINUE");
  assert.equal(longrunKeyword("summary\nLONGRUN: DONE\n"), "DONE");
});

test("the reviewer is dontAsk with a bash allowlist and the watch frame keeps the verdict", () => {
  const args = reviewerArgs({ model: "grok-4.7", effort: "high", packet: "review this" });
  assert.equal(args.includes("bypassPermissions"), false);
  assert.ok(args.includes("dontAsk"));
  assert.ok(args.includes("--json-schema"));
  assert.ok(args.includes("Bash(git status)"));
  assert.ok(args.includes("Bash(git commit)"));
  // The packet goes on stdin to a bare -p (last), never into argv: a "-" first or over 128 KB would break the spawn.
  assert.equal(args.at(-1), "-p");
  assert.equal(args.includes("review this"), false);
  const frame = watchPayload({ id: "s", what: "skeptic", review: { state: "issues", issues: [{ title: "x" }] } });
  assert.equal(frame.what, "skeptic");
  assert.equal(frame.review.state, "issues");
  assert.deepEqual(JSON.parse(JSON.stringify(frame)).review.issues, [{ title: "x" }]);
});

test("logout can mark the cookie Secure, and a public symlink cannot leave its directory", async () => {
  assert.match(clearCookie(true), /Secure/);
  assert.equal(clearCookie(false).includes("Secure"), false);
  const root = await mkdtemp(path.join(tmpdir(), "gm-inside-"));
  const outside = await mkdtemp(path.join(tmpdir(), "gm-out-"));
  await writeFile(path.join(outside, "secret.txt"), "OUTSIDE");
  await writeFile(path.join(root, "ok.txt"), "in");
  await symlink(path.join(outside, "secret.txt"), path.join(root, "leak.txt"));
  assert.equal(await resolveInside(root, path.join(root, "ok.txt")), path.join(root, "ok.txt"));
  await assert.rejects(() => resolveInside(root, path.join(root, "leak.txt")), /outside/);
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

test("subagent tokens and a wake during start are counted and blocked", () => {
  const turn = { id: "s", subTokensUsed: 0, done: true, cancelled: false, acpSessionId: "s" };
  noteSubagentTokens(turn, {}, { status: "completed", tokens: 40 });
  assert.equal(turn.subTokensUsed, 40);
  noteSubagentTokens(turn, { liveTokens: 40 }, { status: "completed", tokens: 40 });
  assert.equal(turn.subTokensUsed, 40);
  const starting = new Set(["s"]);
  assert.equal(canOpenWake(turn, "s", "agent_message_chunk", starting), false);
  assert.equal(canOpenWake(turn, "s", "agent_message_chunk", new Set()), true);
});

test("evidence hook blocks a no-op and allows a real check after the edit", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gm-hook-"));
  const sid = "sid-evidence-1";
  const dir = path.join(home, "sessions", "proj", sid);
  await mkdir(dir, { recursive: true });
  const row = (update) => JSON.stringify({ params: { update } }) + "\n";
  const base = [
    row({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "fix it" } }),
    row({ sessionUpdate: "tool_call", toolCallId: "w1", _meta: { "x.ai/tool": { name: "write" } }, rawInput: { file_path: "a.js" } }),
    row({ sessionUpdate: "tool_call_update", toolCallId: "w1", status: "completed", rawOutput: { type: "Write" } }),
  ];
  const run = async (command) => {
    await writeFile(path.join(dir, "updates.jsonl"), base.concat(row({ sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed", rawOutput: { type: "Bash", command, exit_code: 0 } })).join(""));
    return spawnSync("python3", [`${process.env.HOME}/.grok/hook-scripts/evidence-gate.py`], {
      input: JSON.stringify({ sessionId: sid, reason: "end_turn", lastAssistantMessage: "Done." }),
      encoding: "utf8",
      env: { ...process.env, GROK_HOME: home, HOME: home },
    });
  };
  const noop = await run("true");
  assert.match(noop.stdout, /Evidence check/);
  const hidden = await run("git status && npm test");
  assert.equal(hidden.stdout, "");
  await rm(home, { recursive: true, force: true });
});

test("open todos still block a let-me-know stop, and subagent_stop is a subagent", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gm-hook2-"));
  const sid = "sid-continue-1";
  const dir = path.join(home, "sessions", "proj", sid);
  await mkdir(dir, { recursive: true });
  const row = (update) => JSON.stringify({ params: { update } }) + "\n";
  await writeFile(path.join(dir, "updates.jsonl"), [
    row({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "do the work" } }),
    row({ sessionUpdate: "plan", entries: [{ content: "finish the thing", status: "pending" }] }),
  ].join(""));
  const hook = `${process.env.HOME}/.grok/hook-scripts/continue-until-done.py`;
  const env = { ...process.env, GROK_HOME: home, HOME: home };
  const todo = spawnSync("python3", [hook], {
    input: JSON.stringify({ sessionId: sid, reason: "end_turn", lastAssistantMessage: "let me know if you want edits" }),
    encoding: "utf8",
    env,
  });
  assert.match(todo.stdout, /open items/);
  const sid2 = "sid-continue-2";
  await mkdir(path.join(home, "sessions", "proj", sid2), { recursive: true });
  await writeFile(path.join(home, "sessions", "proj", sid2, "updates.jsonl"), row({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "go" } }));
  const sub = spawnSync("python3", [hook], {
    input: JSON.stringify({ sessionId: sid2, reason: "end_turn", hookEventName: "subagent_stop", lastAssistantMessage: "" }),
    encoding: "utf8",
    env,
  });
  assert.equal(sub.stdout, "");
  await rm(home, { recursive: true, force: true });
});

// ---- Reliability (2026-10-11): notes-only proof line, recovery decisions, ACP timeouts, hook caps ----
import { isNotePath } from "../lib/evidence.js";
import { isStalled, resumeReason } from "../lib/recover.js";
import { startAgent } from "../lib/acp.js";

const editOf = (proof, id, file) => {
  trackProof(proof, { sessionUpdate: "tool_call", toolCallId: id, _meta: { "x.ai/tool": { name: "search_replace" } }, rawInput: { file_path: file } });
  trackProof(proof, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "diff", path: file }], rawOutput: { type: "SearchReplace" } });
};

test("proof line: notes-only turns are not flagged, code edits still are", () => {
  for (const p of ["/h/vm/topics/population.md", "PLAN.md", "PROGRESS", "notes.txt", "/h/.grok/memory/x.json", "a/notes/b"]) assert.ok(isNotePath(p), p);
  for (const p of ["src/app.js", "main.py", "Makefile", "", "PLANNER.js"]) assert.ok(!isNotePath(p), p);
  const notes = newProof();
  editOf(notes, "a", "/p/topics/population.md");
  editOf(notes, "b", "/p/PROGRESS.md");
  assert.equal(proofVerdict(notes), null);
  assert.equal(proofSummary(notes).edits, 0);
  const mixed = newProof();
  editOf(mixed, "a", "/p/app.js");
  editOf(mixed, "b", "/p/NOTES.md");
  assert.equal(proofVerdict(mixed).tone, "warn");
  // An edit whose path is unknown counts as code.
  const unknown = newProof();
  trackProof(unknown, { sessionUpdate: "tool_call_update", toolCallId: "z", status: "completed", rawOutput: { type: "Write" } });
  assert.equal(proofVerdict(unknown).tone, "warn");
});

test("recovery: which finished turns resume, and what counts as a stall", () => {
  assert.equal(resumeReason({ stopReason: "end_turn" }), "");
  assert.equal(resumeReason({ stopReason: "cancelled" }), "");
  assert.equal(resumeReason({ stopReason: "denied" }), "");
  assert.match(resumeReason({ stopReason: "error" }), /exited/);
  assert.match(resumeReason({ stopReason: "max_tokens" }), /max_tokens/);
  assert.match(resumeReason({ stopReason: "error", stall: true }), /quiet/);
  assert.equal(resumeReason({ stopReason: "error", longRun: true }), "", "long runs have their own supervisor");
  assert.equal(resumeReason({ stopReason: "cancelled", shutdown: true }), "", "shutdown is resumed by the restart path");
  const base = { started: true, done: false, pending: new Map(), liveTools: new Set(), lastEventAt: 0 };
  assert.ok(isStalled(base, 10_000, 5_000, 50_000));
  assert.ok(!isStalled({ ...base, lastEventAt: 8_000 }, 10_000, 5_000, 50_000));
  assert.ok(!isStalled({ ...base, pending: new Map([["r", {}]]) }, 10_000, 5_000, 50_000), "waiting on John is not a stall");
  assert.ok(!isStalled({ ...base, liveTools: new Set(["t"]) }, 10_000, 5_000, 50_000), "a long tool gets the longer limit");
  assert.ok(!isStalled({ ...base, longRun: true }, 10_000, 5_000, 50_000));
  assert.ok(!isStalled({ ...base, stallKill: true }, 10_000, 5_000, 50_000), "already being restarted");
});

test("ACP: a request with a timeout rejects instead of hanging forever", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gm-acp-"));
  const bin = path.join(dir, "silent.mjs");
  await writeFile(bin, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o755 });
  const prev = process.env.GROK_BIN;
  process.env.GROK_BIN = bin;
  const agent = startAgent({ cwd: dir });
  try {
    const t = Date.now();
    await assert.rejects(agent.request("initialize", {}, 300), (error) => error.timeout === true && /initialize/.test(error.message));
    assert.ok(Date.now() - t < 2000);
  } finally {
    agent.kill("SIGKILL");
    process.env.GROK_BIN = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

const HOOKS = path.join(process.env.HOME, ".grok", "hook-scripts");
async function hookHome(lines) {
  const home = await mkdtemp(path.join(tmpdir(), "gm-hook-"));
  const dir = path.join(home, "sessions", "cwd", "s1");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "updates.jsonl"), lines.map((u) => JSON.stringify({ method: "session/update", params: { sessionId: "s1", update: u } })).join("\n") + "\n");
  return home;
}
const runHook = (name, home, ev) => spawnSync("python3", [path.join(HOOKS, name)], { input: JSON.stringify({ sessionId: "s1", reason: "end_turn", ...ev }), env: { ...process.env, GROK_HOME: home, GM_LONGRUN: "" }, encoding: "utf8" }).stdout.trim();
const user = (text) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
const edit = (id, file) => [
  { sessionUpdate: "tool_call", toolCallId: id, _meta: { "x.ai/tool": { name: "search_replace" } }, rawInput: { file_path: file } },
  { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "diff", path: file }], rawOutput: { type: "SearchReplace" } },
];

test("evidence-gate hook: notes-only turns pass, code edits are still gated", async () => {
  const notes = await hookHome([user("update notes"), ...edit("a", "/p/topics/population.md"), ...edit("b", "/p/PLAN.md")]);
  assert.equal(runHook("evidence-gate.py", notes, { lastAssistantMessage: "Updated the notes." }), "");
  const code = await hookHome([user("fix it"), ...edit("a", "/p/server.js"), ...edit("b", "/p/NOTES.md")]);
  assert.match(runHook("evidence-gate.py", code, { lastAssistantMessage: "Fixed." }), /"decision": "block"/);
  await rm(notes, { recursive: true, force: true });
  await rm(code, { recursive: true, force: true });
});

test("continue hook: a continue count from an earlier turn does not cap the new turn", async () => {
  const plan = { sessionUpdate: "plan", entries: [{ content: "step two", status: "pending" }] };
  const home = await hookHome([user("old ask"), { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, user("new ask"), plan]);
  await mkdir(path.join(home, "hook-state"), { recursive: true });
  // Old format and an old turn's count both used to make n >= cap straight away.
  for (const stale of ["5", "1:5"]) {
    await writeFile(path.join(home, "hook-state", "s1.count"), stale);
    assert.match(runHook("continue-until-done.py", home, { stopHookActive: true, lastAssistantMessage: "Did step one." }), /open items/, "stale count " + stale);
  }
  // The cap still holds within one turn.
  await writeFile(path.join(home, "hook-state", "s1.count"), "2:5");
  assert.equal(runHook("continue-until-done.py", home, { stopHookActive: true, lastAssistantMessage: "Did step one." }), "");
  await rm(home, { recursive: true, force: true });
});

test("copyText uses clipboard when available and falls back to a textarea", async () => {
  const writes = [];
  const okNav = {
    navigator: { clipboard: { writeText: async (t) => { writes.push(t); } } },
    document: null,
  };
  assert.equal(await copyText("hello **md**", okNav), true);
  assert.deepEqual(writes, ["hello **md**"]);

  let exec = "";
  const kids = [];
  const failNav = {
    navigator: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    document: {
      body: {
        appendChild(el) { kids.push(el); },
      },
      createElement(tag) {
        assert.equal(tag, "textarea");
        return {
          value: "",
          style: { cssText: "" },
          setAttribute() {},
          focus() {},
          select() {},
          remove() { kids.pop(); },
        };
      },
      execCommand(cmd) { exec = cmd; return true; },
    },
  };
  assert.equal(await copyText("raw markdown\n\n- item", failNav), true);
  assert.equal(exec, "copy");
  assert.equal(kids.length, 0);

  const nowhere = { navigator: {}, document: null };
  assert.equal(await copyText("nope", nowhere), false);
});

test("markdown tables scroll in their own box and fences stay code", () => {
  const html = renderMarkdown(
    [
      "Before the table.",
      "",
      "| Name | Value |",
      "| :--- | ---: |",
      "| alpha | beta |",
      "",
      "```",
      "code | still | code",
      "```",
      "",
      "After.",
    ].join("\n"),
  );
  assert.match(html, /<div class="table-wrap"><table>/);
  assert.match(html, /<th style="text-align:right">Value<\/th>/);
  assert.match(html, /<td>alpha<\/td>/);
  assert.match(html, /<td style="text-align:right">beta<\/td>/);
  assert.match(html, /<div class="code">/);
  assert.match(html, /code \| still \| code/);
  assert.match(html, /<p>Before the table\.<\/p>/);
  assert.match(html, /<p>After\.<\/p>/);
  assert.doesNotMatch(html, /<p>[^<]*\| Name/);
  const stored = "/api/media/" + "a".repeat(64) + ".png";
  const img = renderMarkdown("![wide](" + stored + ")");
  assert.match(img, /class="shots md-shot"/);
  assert.match(img, new RegExp('src="' + stored.replaceAll("/", "\\/") + '"'));
  // A local path still in the text means the source was gone when the message arrived: a card, never a broken box.
  const gone = renderMarkdown("![wide](wide.png)");
  assert.match(gone, /class="md-missing"/);
  assert.match(gone, /Image moved or deleted/);
  assert.doesNotMatch(gone, /<img/);
  assert.match(renderMarkdown("![x](https://example.com/a.png)"), /<a href="https:\/\/example\.com\/a\.png"/);
});

test("image references are found and rewritten by position, outside code", () => {
  const text = "a ![x](images/a.png) `![no](b.png)`\n```\n![no2](c.png)\n```\n![y](</tmp/d e.png>) ![z](https://x/y.png)";
  assert.deepEqual(findRefs(text).map((t) => t.target), ["images/a.png", "</tmp/d e.png>", "https://x/y.png"]);
  const out = rewriteRefs(text, new Map([["images/a.png", "/api/media/h.png"]]));
  assert.equal(out, text.replace("images/a.png", "/api/media/h.png"));
});

test("composer action slot: Send / Stop / Send now swap (images count as content)", () => {
  assert.deepEqual(composerAction({}), { label: "Send", mode: "send" });
  assert.deepEqual(composerAction({ running: true, chat: false, hasContent: true }), { label: "Send", mode: "send" });
  assert.deepEqual(composerAction({ running: false, chat: true, hasContent: true }), { label: "Send", mode: "send" });
  assert.deepEqual(composerAction({ running: true, chat: true, hasContent: false }), { label: "Stop", mode: "stop" });
  assert.deepEqual(composerAction({ running: true, chat: true, hasContent: true }), { label: "Send now", mode: "now" });
  assert.equal(hasComposerContent("  ", 0), false);
  assert.equal(hasComposerContent("", 0), false);
  assert.equal(hasComposerContent("hi", 0), true);
  assert.equal(hasComposerContent("  ", 1), true);
  assert.equal(hasComposerContent("", 2), true);
});

test("context window: auto is 500K for Deep mode and Long run, an explicit pick wins", () => {
  assert.equal(contextWindowFor({}), 256000);
  assert.equal(contextWindowFor({ contextWindow: "auto", ultra: true }), 500000);
  assert.equal(contextWindowFor({ contextWindow: "auto", longRun: true }), 500000);
  assert.equal(contextWindowFor({ contextWindow: "256k", ultra: true, longRun: true }), 256000);
  assert.equal(contextWindowFor({ contextWindow: "500k" }), 500000);
  assert.equal(contextWindowFor({ contextWindow: "1m" }), 256000);
  assert.equal(cleanContextWindow("500k"), "500k");
  assert.equal(cleanContextWindow("nope"), "auto");
  assert.equal(cleanContextWindow(undefined, "256k"), "256k");
});

test("composer toolbar: mode priority and deep mode", () => {
  assert.deepEqual(reasoningChoice({ effort: "high", ultra: false }), { id: "high", label: "high", effort: "high", ultra: false });
  assert.deepEqual(reasoningChoice({ effort: "low", ultra: true }), { id: "xhigh", label: "xhigh", effort: "xhigh", ultra: true });
  assert.deepEqual(reasoningChoice({}), { id: "high", label: "high", effort: "high", ultra: false });
  assert.deepEqual(reasoningChoice({ effort: "nope" }), { id: "high", label: "high", effort: "high", ultra: false });
  assert.deepEqual(applyReview(true), { effort: "xhigh", ultra: true });
  assert.deepEqual(applyReview(false), { ultra: false });
  assert.deepEqual(applyReasoning("xhigh", { review: true }), { effort: "xhigh", ultra: true });
  assert.deepEqual(applyReasoning("xhigh"), { effort: "xhigh", ultra: false });
  assert.deepEqual(applyReasoning("low", { review: true }), { effort: "low", ultra: false });
  assert.deepEqual(applyReasoning("medium"), { effort: "medium", ultra: false });
  assert.deepEqual(applyReasoning("nope"), { effort: "high", ultra: false });
  assert.equal(longRunActive({ status: "running" }), true);
  assert.equal(longRunActive({ status: "paused" }), true);
  assert.equal(longRunActive({ status: "done" }), false);
  assert.equal(longRunActive(true), true);
  assert.equal(longRunActive(null), false);
  assert.deepEqual(modeChoice({}), { id: "normal", label: "Normal" });
  assert.deepEqual(modeChoice({ plan: true }), { id: "plan", label: "Plan" });
  assert.deepEqual(modeChoice({ plan: true, longRun: { status: "running" } }), { id: "long", label: "Long run" });
  assert.deepEqual(modeChoice({ plan: true, longRun: { status: "done" }, loops: [{ status: "active" }] }), { id: "plan", label: "Plan" });
  assert.deepEqual(modeChoice({ longRun: { status: "stopped" }, loops: [{ status: "paused" }] }), { id: "normal", label: "Normal" });
  assert.deepEqual(modeChoice({ loops: [{ status: "active" }] }), { id: "loops", label: "Loops" });
  assert.deepEqual(modeChoice({ longRun: true, plan: true }), { id: "long", label: "Long run" });
  assert.match(REVIEW_HELP, /pstack's poteto-mode/);
  assert.match(REVIEW_HELP, /plan, build, review, and unslop/);
  assert.match(REVIEW_HELP, /Forces extra high effort/);
  assert.equal(REVIEW_HELP.includes("\u2014"), false);
  assert.equal(reasoningChipText("high", "grok-4.7"), "Grok 4.7 High");
  assert.equal(reasoningChipText("xhigh", "grok-4.7"), "Grok 4.7 Extra high");
  assert.equal(reasoningChipText("xhigh", "grok-4.7-build-fast"), "Grok 4.7 Fast Extra high");
  assert.equal(reasoningChipText("low", "grok-4.5"), "Grok 4.5 Low");
  assert.equal(reasoningChipText("medium", "grok-4.6"), "Grok 4.6 Medium");
  assert.equal(reasoningChipText("high", ""), "Grok 4.7 High");
  assert.equal(reasoningChipText("nope", "custom-model"), "Custom Model High");
});


test("loop command grammar: interval first or 'every' last, x<N> and until DONE", () => {
  assert.deepEqual(parseLoopCommand("/loop 30m check the build"), { action: "create", minutes: 30, prompt: "check the build", maxRuns: 0, untilDone: false });
  assert.deepEqual(parseLoopCommand("/loop 2h x10 until DONE fix it"), { action: "create", minutes: 120, prompt: "fix it", maxRuns: 10, untilDone: true });
  assert.deepEqual(parseLoopCommand("/loop check deploy every 1d"), { action: "create", minutes: 1440, prompt: "check deploy", maxRuns: 0, untilDone: false });
  assert.equal(parseLoopCommand("/loop 45min tidy").minutes, 45);
  assert.equal(parseLoopCommand("/loop just a prompt").action, "error");
  assert.equal(parseLoopCommand("/loop stop").action, "stop");
  assert.equal(parseLoopCommand("/loops").action, "list");
  assert.equal(parseLoopCommand("/loopy 5m x"), null);
  assert.equal(parseLoopCommand("hello /loop 5m x"), null);
  assert.equal(parseInterval("300s"), 5);
  assert.equal(parseInterval("0m"), null);
  assert.equal(intervalLabel(90), "90m");
  assert.equal(intervalLabel(120), "2h");
});

test("loop limits, run labels and DONE detection", () => {
  assert.match(validateLoop({ minutes: 4, prompt: "x" }), /5 minutes/);
  assert.equal(validateLoop({ minutes: 5, prompt: "x" }), "");
  assert.match(validateLoop({ minutes: 60 * 24 * 8, prompt: "x" }), /7 days/);
  assert.match(validateLoop({ minutes: 5, prompt: " " }), /prompt/);
  assert.match(validateLoop({ minutes: 5, prompt: "x", maxRuns: 0.5 }), /Max runs/);
  assert.equal(runLabel({ minutes: 30, maxRuns: 10 }, 3), "Loop run 3 of 10 · every 30m");
  assert.equal(runLabel({ minutes: 60, maxRuns: 0, untilDone: true }, 1), "Loop run 1 · every 1h · until DONE");
  assert.equal(hasDone("All checks pass. DONE"), true);
  assert.equal(hasDone("not done yet"), false);
  assert.equal(hasDone("UNDONE"), false);
});

test("session list reports token use without reading the transcript", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gm-tokens-"));
  const data = await mkdtemp(path.join(tmpdir(), "gm-tokens-data-"));
  const withUse = "11111111-2222-4333-8444-555555555555";
  const bare = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  try {
    const group = path.join(home, "sessions", "proj");
    await mkdir(path.join(group, withUse), { recursive: true });
    await mkdir(path.join(group, bare), { recursive: true });
    await writeFile(path.join(group, withUse, "summary.json"), JSON.stringify({ generated_title: "Token session", info: { cwd: "/tmp/proj" } }));
    await writeFile(path.join(group, withUse, "usage.json"), JSON.stringify({ session: { totalTokens: 128000 } }));
    await writeFile(path.join(group, withUse, "signals.json"), JSON.stringify({ contextTokensUsed: 12000, contextWindowTokens: 128000 }));
    await writeFile(path.join(group, bare, "summary.json"), JSON.stringify({ generated_title: "Empty session", info: { cwd: "/tmp/proj" } }));
    await writeFile(path.join(group, bare, "usage.json"), "{");
    const mod = new URL("../lib/sessions.js", import.meta.url).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `import { listSessions } from ${JSON.stringify(mod)};\nconst rows = await listSessions();\nprocess.stdout.write(JSON.stringify(rows));`], {
      env: { ...process.env, GROK_HOME: home, DATA_DIR: data },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const rows = JSON.parse(run.stdout);
    const used = rows.find((row) => row.id === withUse);
    const empty = rows.find((row) => row.id === bare);
    assert.equal(used.title, "Token session");
    assert.equal(used.tokens, 128000);
    assert.deepEqual(used.context, { used: 12000, window: 128000 });
    assert.equal(empty.title, "Empty session");
    assert.equal(empty.tokens, 0);
    assert.equal(empty.context, undefined);
    assert.equal(used.snippet, "");
    assert.equal(empty.snippet, "");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  }
});

test("session list snippet is the last message, one line", () => {
  const line = (update) => JSON.stringify({ params: { update } });
  const chunk = (kind, text) => line({ sessionUpdate: kind, content: { type: "text", text } });
  const text = [
    chunk("user_message_chunk", "earlier question"),
    chunk("agent_message_chunk", "Hello "),
    chunk("agent_message_chunk", "there\nfriend"),
    line({ sessionUpdate: "tool_call", title: "run" }),
  ].join("\n");
  assert.equal(lastMessageSnippet(text), "Hello there friend");
  const long = "snippet ".repeat(40);
  assert.equal(lastMessageSnippet(chunk("agent_message_chunk", long)).endsWith("..."), true);
  assert.ok(lastMessageSnippet(chunk("agent_message_chunk", long)).length <= 140);
  assert.equal(lastMessageSnippet("not json\n"), "");
  assert.equal(lastMessageSnippet(""), "");
});

test("plan quota percent comes from billing config, not from session totals", async () => {
  const weekly = parseBilling({
    config: { creditUsagePercent: 42, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } },
    subscription_tier: "Example",
    session: { totalTokens: 128000 },
  });
  assert.deepEqual(weekly, { percent: 42, period: "week" });
  assert.equal(planUsageLabel(weekly), "42% this week");
  assert.deepEqual(accountBody({ config: { creditUsagePercent: 42, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } } }), {
    available: true,
    percent: 42,
    period: "week",
    label: "42% this week",
  });
  const monthly = parseBilling({ config: { creditUsagePercent: 7.2, currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY" } } });
  assert.equal(monthly.period, "month");
  assert.equal(planUsageLabel(monthly), "7% this month");
  const other = parseBilling({ config: { creditUsagePercent: 0, currentPeriod: { type: "CUSTOM" } } });
  assert.deepEqual(other, { percent: 0, period: null });
  assert.equal(planUsageLabel(other), "0% of plan");
  assert.equal(planUsageLabel(parseBilling({ config: { creditUsagePercent: 140.4, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } } })), "140% this week");
  for (const raw of [null, {}, { config: {} }, { config: { creditUsagePercent: "42" } }, { creditUsagePercent: 42 }, { config: { creditUsagePercent: Number.NaN } }, { session: { totalTokens: 128000 } }]) {
    assert.equal(parseBilling(raw), null, JSON.stringify(raw));
    assert.deepEqual(accountBody(raw), { available: false });
  }

  let calls = 0;
  let now = 0;
  const cache = createBillingCache({
    load: async () => {
      calls += 1;
      return { available: true, percent: calls, period: "week", label: calls + "% this week" };
    },
    now: () => now,
    ttlMs: 1000,
    failTtlMs: 50,
  });
  const [a, b] = await Promise.all([cache.get(), cache.get()]);
  assert.equal(calls, 1);
  assert.equal(a.percent, 1);
  assert.deepEqual(b, a);
  now = 999;
  assert.equal((await cache.get()).percent, 1);
  assert.equal(calls, 1);
  cache.invalidate();
  assert.equal((await cache.get()).percent, 2);
  now = 1998;
  assert.equal((await cache.get()).percent, 2);
  now = 1999;
  assert.equal((await cache.get()).percent, 3);

  const pending = [];
  const raced = createBillingCache({
    load: () => new Promise((resolve) => pending.push(resolve)),
    now: () => 0,
    ttlMs: 1000,
    failTtlMs: 50,
  });
  const first = raced.get();
  await Promise.resolve();
  assert.equal(pending.length, 1);
  raced.invalidate();
  const second = raced.get();
  await Promise.resolve();
  assert.equal(pending.length, 2);
  pending[0]({ available: true, percent: 9, period: "week", label: "9% this week" });
  pending[1]({ available: true, percent: 4, period: "week", label: "4% this week" });
  assert.equal((await first).percent, 9);
  assert.equal((await second).percent, 4);
  assert.equal((await raced.get()).percent, 4);
  assert.equal(pending.length, 2);

  let fail = true;
  let fails = 0;
  const down = createBillingCache({
    load: async () => {
      fails += 1;
      if (fail) throw new Error("nope");
      return { available: true, percent: 1, period: "month", label: "1% this month" };
    },
    now: () => now,
    ttlMs: 1000,
    failTtlMs: 50,
  });
  now = 0;
  assert.deepEqual(await down.get(), { available: false });
  now = 49;
  assert.deepEqual(await down.get(), { available: false });
  assert.equal(fails, 1);
  now = 50;
  fail = false;
  assert.equal((await down.get()).label, "1% this month");
  assert.equal(fails, 2);
});

test("media store: any local file a message links to is copied once, survives its source moving, and only files in the folder are taken", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "gm-media-"));
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "gm-work-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "gm-out-"));
  process.env.DATA_DIR = data;
  const media = await import("../lib/media.js?" + Date.now());
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await fs.writeFile(path.join(work, "shot.png"), png);
  await fs.writeFile(path.join(work, "fake.png"), "not an image at all");
  await fs.writeFile(path.join(work, "notes.md"), "# Notes\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
  await fs.writeFile(path.join(work, "report.pdf"), "%PDF-1.4 fake");
  await fs.writeFile(path.join(work, ".secret.txt"), "hidden");
  await fs.writeFile(path.join(outside, "secret.png"), png);
  await fs.writeFile(path.join(outside, "secret.md"), "outside");
  const session = { cwd: work, dir: work };
  const text = [
    "Here: ![shot](shot.png) and ![fake](fake.png) and [out](" + path.join(outside, "secret.md") + ") and ![gone](nope.png)",
    "[the report](report.pdf) and [dot](.secret.txt)",
    path.join(work, "notes.md"),
    "see notes.md in prose",
  ].join("\n");
  const first = await media.internMessages([{ role: "assistant", text }], "s1", session);
  const out = first[0].text;
  assert.match(out, /!\[shot\]\(\/api\/media\/[0-9a-f]{64}\.png\?n=shot\.png\)/);
  assert.match(out, /\[the report\]\(\/api\/media\/[0-9a-f]{64}\.pdf\?n=report\.pdf\)/);
  assert.match(out, /^\[notes\.md\]\(\/api\/media\/[0-9a-f]{64}\.md\?n=notes\.md\)$/m, "a path alone on its line becomes a link to the stored file");
  assert.match(out, /!\[fake\]\(fake\.png\)/); // not an image: left as written
  assert.match(out, /!\[gone\]\(nope\.png\)/); // missing: left as written
  assert.ok(out.includes("](" + path.join(outside, "secret.md") + ")"), "outside the folder is never read");
  assert.ok(out.includes("[dot](.secret.txt)"), "a dot file is never read");
  assert.ok(out.endsWith("see notes.md in prose"), "a path inside prose is not an embed");
  assert.equal((await fs.readdir(data + "/media")).filter((n) => /^[0-9a-f]{64}\./.test(n)).length, 3);
  // The agent moves the files; the same message read back still points at the stored copies.
  await fs.rename(path.join(work, "shot.png"), path.join(work, "moved.png"));
  await fs.rm(path.join(work, "report.pdf"));
  const again = await media.internMessages([{ role: "assistant", text }], "s1", session);
  assert.equal(again[0].text, out);
  const [, name] = /\/api\/media\/([0-9a-f]{64}\.png)/.exec(out);
  assert.deepEqual((await fs.readFile((await media.statMedia(name)).file)), png);
  assert.equal(await media.statMedia("../index.json"), null);
  assert.equal(media.mediaType(name), "image/png");
  assert.equal(media.mediaType("a".repeat(64) + ".md"), "text/plain; charset=utf-8");
  assert.equal(media.mediaType("a".repeat(64) + ".html"), "text/plain; charset=utf-8", "a page never runs from the store");
  assert.equal(media.mediaType("a".repeat(64) + ".zip"), "application/octet-stream");
  // Over the cap: not copied, and the reference says how big it was.
  await fs.writeFile(path.join(work, "big.mp4"), "");
  await fs.truncate(path.join(work, "big.mp4"), media.MAX_FILE + 1); // sparse
  const big = await media.internTarget("big.mp4", session);
  assert.match(big, /^\/api\/media\/limit\?size=\d+&n=big\.mp4$/);
  assert.match(renderMarkdown("[v](" + big + ")"), /File too large to keep/);
});

test("stored files render by type, and documents keep their own text out of the chat's embeds", () => {
  const h = "a".repeat(64);
  const embed = (ext, n) => renderMarkdown("[x](/api/media/" + h + "." + ext + "?n=" + n + ")");
  assert.match(embed("pdf", "r.pdf"), /data-kind="pdf" data-name="r\.pdf"/);
  assert.match(embed("mp4", "v.mp4"), /data-kind="video"/);
  assert.match(embed("mp3", "a.mp3"), /data-kind="audio"/);
  assert.match(embed("md", "n.md"), /data-kind="markdown"/);
  assert.match(embed("py", "a.py"), /data-kind="code"/);
  assert.match(embed("zip", "a.zip"), /data-kind="file"/);
  assert.match(embed("png", "a.png"), /class="shots md-shot"/);
  assert.match(renderMarkdown("[x](/gone/a.zip)"), /File moved or deleted/);
  assert.equal(renderMarkdown("[x](/gone/a.zip)", { embeds: false }), "<p>x</p>");
  assert.equal(parseMedia("/api/media/" + h + ".md?n=n.md").label, "n.md");
});

// A zip with stored entries, enough to stand in for a .docx or .pptx.
function makeZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

test("attachments: files are stored, copied into the working folder, read into the prompt, and read back from history", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "gm-up-data-"));
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "gm-up-work-"));
  process.env.DATA_DIR = data;
  const up = await import("../lib/uploads.js?" + Date.now());
  const media = await import("../lib/media.js");
  const crypto = await import("node:crypto");
  assert.equal(up.cleanFileName("../../etc/pass wd?.md"), "pass wd_.md");
  assert.equal(up.cleanFileName(".hidden"), "hidden");
  const docx = makeZip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Quarterly &amp; plan</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r><w:tab/><w:r><w:t>after tab</w:t></w:r></w:p></w:body></w:document>" });
  const pptx = makeZip({ "ppt/slides/slide2.xml": "<p><a:p><a:t>Two</a:t></a:p></p>", "ppt/slides/slide1.xml": "<p><a:p><a:t>One</a:t></a:p></p>" });
  const uploads = [
    await up.saveUpload(Buffer.from("# Notes\n\nhello from markdown"), "notes.md"),
    await up.saveUpload(Buffer.from("a,b\n1,2\n"), "table.csv"),
    await up.saveUpload(docx, "plan.docx"),
    await up.saveUpload(pptx, "deck.pptx"),
    await up.saveUpload(Buffer.alloc(3000, 1), "bundle.zip"),
    await up.saveUpload(Buffer.from("x".repeat(30000)), "big.txt"),
  ];
  assert.deepEqual(uploads.map((u) => u.kind), ["markdown", "code", "file", "file", "file", "code"]);
  await assert.rejects(up.saveUpload((async function* () { yield Buffer.alloc(1); })(), "huge.bin", up.MAX_UPLOAD + 1), /huge\.bin is 1 GB, over the 1 GB limit/);
  // A stream that turns out bigger than it said is cut off at the cap, and nothing half-written is left in the store.
  const before = await fs.readdir(path.join(data, "media")).catch(() => []);
  await assert.rejects(media.putStream((async function* () { for (let i = 0; i < 5; i += 1) yield Buffer.alloc(10, i); })(), "bin", { limit: 25 }), (e) => e.status === 413);
  assert.deepEqual(await fs.readdir(path.join(data, "media")), before);
  // A big upload streams in chunks to the same hash as the bytes, and reads back whole.
  const chunks = Array.from({ length: 40 }, (_, i) => Buffer.alloc(256 * 1024, i));
  const streamed = await up.saveUpload((async function* () { yield* chunks; })(), "clip.webm");
  assert.equal(streamed.id, crypto.createHash("sha256").update(Buffer.concat(chunks)).digest("hex") + ".webm");
  assert.equal(streamed.size, 40 * 256 * 1024);
  assert.equal(streamed.kind, "video");
  await assert.rejects(up.saveUpload(Buffer.alloc(0), "empty.txt"), /is empty/);
  const { files, block } = await up.attachFiles(uploads.map((u) => ({ id: u.id, name: u.name })), work);
  assert.equal(files.length, 6);
  assert.equal(await fs.readFile(path.join(work, ".grok-deck/uploads/notes.md"), "utf8"), "# Notes\n\nhello from markdown");
  assert.equal(await fs.readFile(path.join(work, ".grok-deck/.gitignore"), "utf8"), "*\n");
  assert.ok(block.includes(path.join(work, ".grok-deck/uploads/notes.md")), "the prompt names the copy");
  assert.match(block, /hello from markdown/);
  assert.match(block, /a,b\n1,2/);
  assert.match(block, /Quarterly & plan\nSecond line\tafter tab/);
  assert.match(block, /Slide 1:\nOne\n\nSlide 2:\nTwo/);
  assert.ok(!/bundle\.zip\)[^]*Text of bundle/.test(block), "a zip carries its path and no text");
  assert.match(block, /Text of big\.txt \(the first part; read the file for the rest\)/);
  assert.ok(block.length < 70000, "the text is bounded: " + block.length);
  // The same name with other content does not overwrite the first.
  const other = await up.saveUpload(Buffer.from("different"), "notes.md");
  const again = await up.attachFiles([{ id: other.id, name: "notes.md" }], work);
  assert.notEqual(path.basename(again.files[0].name), "");
  assert.equal(await fs.readFile(path.join(work, ".grok-deck/uploads/notes.md"), "utf8"), "# Notes\n\nhello from markdown");
  assert.equal((await fs.readdir(path.join(work, ".grok-deck/uploads"))).filter((n) => n.startsWith("notes")).length, 2);
  await assert.rejects(up.attachFiles([{ id: "0".repeat(64) + ".md", name: "gone.md" }], work), /no longer available/);
  assert.throws(() => up.cleanFileRefs([{ id: "../../x", name: "a" }]), /Unknown file/);
  assert.throws(() => up.cleanFileRefs(Array.from({ length: 9 }, () => ({ id: "a".repeat(64) + ".md", name: "a.md" }))), /up to 8 files/);
  // History hands the files back and hides the block.
  const back = up.extractAttachments("Please read these\n\n" + block);
  assert.equal(back.text, "Please read these");
  assert.deepEqual(back.files.map((f) => f.name), ["notes.md", "table.csv", "plan.docx", "deck.pptx", "bundle.zip", "big.txt"]);
  assert.deepEqual(up.extractAttachments("no block here"), { files: [], text: "no block here" });
  const messages = parseUpdates(JSON.stringify({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Look\n\n" + block } }) + "\n");
  assert.equal(messages[0].text, "Look");
  assert.equal(messages[0].files.length, 6);
});

test("media store: files under the home folder are read, secrets and Grok Deck's own data never are", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = await fs.mkdtemp(path.join(os.homedir(), "gm-sc-"));
  try {
    const cwd = path.join(home, "proj");
    const data = path.join(home, "deckdata");
    for (const d of [cwd, data, path.join(home, "notes"), path.join(home, ".ssh"), path.join(home, ".claude", "plans"), path.join(home, ".claude"), path.join(cwd, ".grok-deck", "uploads"), path.join(cwd, ".git")]) await fs.mkdir(d, { recursive: true });
    process.env.DATA_DIR = data;
    const media = await import("../lib/media.js?" + Date.now());
    const put = (p, t = "text\n") => fs.writeFile(p, t);
    await put(path.join(home, "notes", "Classic difficulty backlog.md"));
    await put(path.join(cwd, ".grok-deck", "uploads", "up.md"));
    await put(path.join(home, ".claude", "plans", "plan.md"));
    await put(path.join(home, ".claude", ".credentials.json"));
    await put(path.join(home, ".claude", "settings.md"));
    await put(path.join(home, ".ssh", "a.md"));
    await put(path.join(cwd, ".git", "config.txt"));
    await put(path.join(data, "auth.json"));
    await put(path.join(data, "notes.md"));
    await put(path.join(home, "notes", "key.pem"));
    await put(path.join(home, "notes", ".env"));
    await put(path.join(home, "notes", "secrets.json"));
    const session = { cwd, dir: cwd };
    const ok = async (t) => (await media.internTarget(t, session)).startsWith("/api/media/");
    assert.ok(await ok(path.join(home, "notes", "Classic difficulty backlog.md")), "a sibling folder under home");
    assert.ok(await ok(path.join(home, "notes", "Classic%20difficulty%20backlog.md")), "percent-encoded");
    assert.ok(await ok("~/" + path.relative(os.homedir(), path.join(home, "notes", "Classic difficulty backlog.md"))), "~ expands");
    assert.ok(await ok("../notes/Classic difficulty backlog.md"), "relative to the working folder, up and over");
    assert.ok(await ok(".grok-deck/uploads/up.md"), "an uploaded copy");
    assert.ok(await ok(path.join(home, ".claude", "plans", "plan.md")), "plans are shown");
    for (const no of [[".claude", ".credentials.json"], [".claude", "settings.md"], [".ssh", "a.md"], ["proj", ".git", "config.txt"], ["deckdata", "auth.json"], ["deckdata", "notes.md"], ["notes", "key.pem"], ["notes", ".env"], ["notes", "secrets.json"]]) {
      assert.equal(await media.internTarget(path.join(home, ...no), session), "", "refused: " + no.join("/"));
    }
    assert.equal(await media.internTarget("/etc/hostname.txt", session), "", "outside home and the working folder");
    assert.equal(await media.internTarget(path.join(home, "notes", "nope.md"), session), "", "not there");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("helper sessions: headless and tagged ones are not listed, and only the reviewer's strays are moved to the trash", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "gm-help-data-"));
  const grok = await fs.mkdtemp(path.join(os.tmpdir(), "gm-help-grok-"));
  process.env.DATA_DIR = data;
  process.env.GROK_HOME = grok;
  const sessions = await import("../lib/sessions.js");
  const skeptic = await import("../lib/skeptic.js");
  const cwd = "/work/proj";
  const group = path.join(grok, "sessions", encodeURIComponent(cwd));
  const id = (n) => "0000000" + n + "-aaaa-bbbb-cccc-dddddddddddd";
  const at = Date.now();
  const make = async (n, extra) => {
    const dir = path.join(group, id(n));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "summary.json"), JSON.stringify({ info: { id: id(n), cwd }, created_at: new Date(at - 1000).toISOString(), ...extra }));
  };
  await make(1, {});                                                   // the user's own session
  await make(2, { session_kind: "headless", agent_name: "skeptic" });  // a reviewer run, inside the review window
  await make(3, { session_kind: "headless", agent_name: "someone-else" }); // another headless run: not ours to move
  await make(4, { session_kind: "subagent" });
  await make(5, { session_kind: "headless", agent_name: "skeptic", created_at: new Date(at - 3 * 3600 * 1000).toISOString() }); // long before any review
  await sessions.setSessionPrefs(id(1), { cwd });
  await fs.mkdir(path.join(data, "skeptic"), { recursive: true });
  await fs.writeFile(path.join(data, "skeptic", id(1) + ".json"), JSON.stringify({ history: [{ at, tokens: 1 }] }));
  const listed = async () => (await sessions.listSessions()).map((row) => row.id).sort();
  assert.deepEqual(await listed(), [id(1)], "headless and subagent sessions are never top-level");
  assert.equal(sessions.isHelperSession(id(1), { session_kind: "headless" }, {}), true);
  assert.equal(sessions.isHelperSession(id(1), {}, { helpers: { [id(1)]: { parent: "x" } } }), true, "a tag with a parent hides it too");
  assert.equal(sessions.isHelperSession(id(1), {}, {}), false);
  assert.equal(await skeptic.sweepStrayReviewSessions(), 1);
  const trashed = await fs.readdir(path.join(data, "trash"));
  assert.equal(trashed.length, 1);
  assert.ok(trashed[0].startsWith(id(2)));
  for (const n of [1, 3, 4, 5]) await fs.access(path.join(group, id(n), "summary.json"));
  assert.equal(await skeptic.sweepStrayReviewSessions(), 0, "a second sweep finds nothing");
  // A run that just ended is tagged with the session it served.
  await make(6, { session_kind: "headless", agent_name: "skeptic", created_at: new Date(Date.now() + 2000).toISOString() });
  assert.deepEqual(await sessions.tagHelperSessions({ cwd, since: Date.now() + 1000, parent: id(1), kind: "review" }), [id(6)]);
  assert.equal((await sessions.getMeta()).helpers[id(6)].parent, id(1));
});

test("ask_user_question: the reducer shows one card in place of the tool step, and history rebuilds it with what was answered", async () => {
  const { applyQuestions } = await import("../lib/history.js");
  const questions = [{ question: "Which colour?", multiSelect: false, options: [{ label: "Red", description: "R" }] }];
  const state = { messages: [], n: 0 };
  applyEvent(state, { type: "tool_call", toolCallId: "t1", toolName: "ask_user_question", title: "ask_user_question" });
  applyEvent(state, { type: "question", reqId: "q1", toolCallId: "t1", questions, from: "" });
  assert.deepEqual(state.messages.map((m) => m.role), ["question"], "the tool step is replaced by the card");
  assert.equal(state.waiting, 1);
  applyEvent(state, { type: "tool_call_update", toolCallId: "t1", status: "completed" });
  assert.deepEqual(state.messages.map((m) => m.role), ["question"], "later updates to the tool call are not drawn");
  applyEvent(state, { type: "question_resolved", reqId: "q1", outcome: "accepted", answers: ["Red"], by: "user" });
  assert.deepEqual([state.messages[0].status, state.messages[0].answers, state.waiting], ["answered", ["Red"], 0]);
  const other = { messages: [], n: 0 };
  applyEvent(other, { type: "question", reqId: "q2", toolCallId: "t2", questions });
  applyEvent(other, { type: "end", stopReason: "end_turn" });
  assert.equal(other.messages[0].status, "cancelled", "a question still open when the turn ends is closed");
  const disk = [{ id: "tool:t1", role: "tool", tool: { id: "t1", name: "ask_user_question", status: "completed", input: JSON.stringify({ questions }) } }, { id: "tool:x", role: "tool", tool: { id: "x", name: "bash", status: "completed", input: "{}" } }];
  const rebuilt = applyQuestions(disk, { t1: { status: "answered", answers: ["Red"], by: "user" } });
  assert.deepEqual(rebuilt.map((m) => m.role), ["question", "tool"]);
  assert.deepEqual([rebuilt[0].status, rebuilt[0].answers, rebuilt[0].questions[0].options[0].label], ["answered", ["Red"], "Red"]);
  assert.equal(applyQuestions(disk, {})[0].status, "answered", "no record: the tool finished, so it was answered");
  assert.equal(applyQuestions([{ ...disk[0], tool: { ...disk[0].tool, status: "failed" } }], {})[0].status, "cancelled");
});

// A small pstack-shaped plugin: user-only skills, a sibling reference folder, a link to another skill.
async function fakePstack(dir) {
  const skill = async (name, head, body) => {
    await fsp.mkdir(path.join(dir, "skills", name), { recursive: true });
    await fsp.writeFile(path.join(dir, "skills", name, "SKILL.md"), "---\n" + head + "\n---\n" + body);
  };
  await skill("poteto-mode", "name: Poteto Mode\ndescription: poteto's agent style. Use for /poteto-mode.\ndisable-model-invocation: true\nmode: true", "Read [Fix Root Causes](../principle-fix-root-causes/SKILL.md) and playbooks/bug.md.\n");
  await skill("principle-fix-root-causes", "name: principle-fix-root-causes\ndescription: >\n  Apply when debugging.\n  Trace each symptom to its root.\ndisable-model-invocation: true", "Ask why five times.\n");
  await fsp.mkdir(path.join(dir, "skills", "poteto-mode", "playbooks"), { recursive: true });
  await fsp.writeFile(path.join(dir, "skills", "poteto-mode", "playbooks", "bug.md"), "Reproduce first.\n");
  await fsp.mkdir(path.join(dir, ".cursor-plugin"), { recursive: true });
  await fsp.writeFile(path.join(dir, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "pstack", version: "9.9.9", author: { name: "Lauren Tan" } }));
  await fsp.writeFile(path.join(dir, "README.md"), "pstack readme\n");
}

test("pstack skills become model-invocable Grok skills without touching the vendored copy", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gm-pstack-"));
  try {
    const src = path.join(dir, "pstack");
    await fakePstack(src);
    const before = await fsp.readFile(path.join(src, "skills", "poteto-mode", "SKILL.md"), "utf8");
    const out = await buildSkillPlugin(src, { root: path.join(dir, "plugins") });
    const skill = await fsp.readFile(path.join(out, "skills", "poteto-mode", "SKILL.md"), "utf8");
    assert.doesNotMatch(skill, /disable-model-invocation/);
    assert.equal(frontmatterField(skill, "description"), "poteto's agent style. Use for /poteto-mode.");
    assert.equal(skill.split("\n---\n")[1], before.split("\n---\n")[1], "the body is unchanged");
    assert.match(skill, /mode: true/);
    // Links inside a skill still resolve from the mirror.
    assert.equal(await fsp.readFile(path.join(out, "skills", "poteto-mode", "..", "principle-fix-root-causes", "SKILL.md"), "utf8").then((t) => frontmatterField(t, "description")), "Apply when debugging. Trace each symptom to its root.");
    assert.equal(await fsp.readFile(path.join(out, "skills", "poteto-mode", "playbooks", "bug.md"), "utf8"), "Reproduce first.\n");
    assert.equal(await fsp.readFile(path.join(out, "README.md"), "utf8"), "pstack readme\n");
    assert.equal(JSON.parse(await fsp.readFile(path.join(out, ".grok-plugin", "plugin.json"), "utf8")).name, "pstack");
    assert.equal(await fsp.readFile(path.join(src, "skills", "poteto-mode", "SKILL.md"), "utf8"), before, "vendored file untouched");
    // Same pstack, same folder; a changed pstack gets a new one and the old stays for running processes.
    assert.equal(await buildSkillPlugin(src, { root: path.join(dir, "plugins") }), out);
    await fsp.appendFile(path.join(src, "skills", "principle-fix-root-causes", "SKILL.md"), "More.\n");
    const next = await buildSkillPlugin(src, { root: path.join(dir, "plugins") });
    assert.notEqual(next, out);
    assert.match(await fsp.readFile(path.join(next, "skills", "principle-fix-root-causes", "SKILL.md"), "utf8"), /More\./);
    await fsp.access(path.join(out, "skills", "poteto-mode", "SKILL.md"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the skill picker lists Grok's skills, never its built-in commands", () => {
  const list = skillsFromCommands([
    { name: "always-approve", description: "Toggle always-approve mode", input: { hint: "on|off" } },
    { name: "deep-research", description: "Research", _meta: { workflowSource: "builtin", workflowPath: "/x/deep-research.rhai" } },
    { name: "user:interrogate", description: "Mine", _meta: { scope: "user", path: "/home/j/.grok/skills/interrogate/SKILL.md" } },
    { name: "tdd", description: "Use only when\n the user asks for TDD.", _meta: { scope: "local", path: "/d/plugins/pstack-0123456789ab/skills/tdd/SKILL.md" } },
    { name: "pstack:interrogate", description: "pstack's", _meta: { scope: "local", path: "/d/plugins/pstack-0123456789ab/skills/interrogate/SKILL.md" } },
  ]);
  assert.deepEqual(list.map((s) => [s.name, s.source]), [["pstack:interrogate", "pstack"], ["tdd", "pstack"], ["user:interrogate", "user"]]);
  assert.equal(list[1].description, "Use only when the user asks for TDD.");
  assert.deepEqual(skillsFromCommands(null), []);
});

test("long run panel: GOAL.md checklist and checks, PROGRESS.md now / last / next", () => {
  const goal = parseGoal("# Goal\nship it\n\n- [x] parser\n- [ ] panel\n- plain note\n\n## Checks\n- `npm test`\n- [ ] not a command\n- `npm run test:e2e`\n");
  assert.deepEqual(goal.items, [{ text: "parser", done: true }, { text: "panel", done: false }]);
  assert.deepEqual(goal.checks, ["npm test", "npm run test:e2e"]);
  const progress = parseProgress("# Progress\n## Done\n- set up\n- parser tests\n## In progress\n- panel layout\n## Next\n1. e2e\n2. screenshots\n## Notes\n- ignore me\n");
  assert.deepEqual(progress, { now: "panel layout", last: "parser tests", next: "e2e", doneCount: 2 });
  assert.deepEqual(parseProgress(""), { now: "", last: "", next: "", doneCount: 0 });
  assert.equal(parseProgress("## Next\n- [x] finished early\n- real next\n").next, "real next");
});

test("long run overnight: backoff escalates, budget is a hard stop, stuck nudges precede any pause", () => {
  assert.equal(backoffMs(0, 1000, 60000), 1000);
  assert.equal(backoffMs(1, 1000, 60000), 2000);
  assert.equal(backoffMs(3, 1000, 60000), 8000);
  assert.equal(backoffMs(99, 1000, 60000), 60000, "backoff is capped, never unbounded");
  const run = { startedAt: 0, hours: 12, tokens: 40e6, usedTokens: 0, skepticTokens: 0 };
  assert.equal(budgetExceeded(run, 11 * 3600000), false);
  assert.equal(budgetExceeded(run, 12 * 3600000), true, "time budget stops the run");
  assert.equal(budgetExceeded({ ...run, usedTokens: 40e6 }, 0), true, "token budget stops the run");
  assert.equal(stuckAction(2, 0), "");
  assert.equal(stuckAction(3, 0), "nudge");
  assert.equal(stuckAction(3, 1), "nudge");
  assert.equal(stuckAction(3, 2), "pause", "only after the nudges are exhausted does it pause for John");
  // BLOCKED is parsed as its own status (the other legitimate stop), distinct from CONTINUE.
  assert.equal(longrunKeyword("summary\nLONGRUN: BLOCKED need a key"), "BLOCKED");
});

test("skeptic cancellation: a superseding turn is normal and re-queues; John's own cancel is visible", () => {
  assert.deepEqual(cancelDisposition("superseded"), { superseded: true, cancelKind: "superseded" });
  assert.deepEqual(cancelDisposition("user"), { superseded: false, cancelKind: "user" });
  assert.equal(longRunReviewOutcome({ state: "cancelled", cancelKind: "superseded" }).requeue, true, "unchecked DONE must not pass");
  assert.equal(longRunReviewOutcome({ state: "cancelled", cancelKind: "user" }).ok, true, "John cancelling the review is his call");
  assert.equal(longRunReviewOutcome({ state: "pass" }).ok, true);
  assert.equal(longRunReviewOutcome({ state: "issues", issues: [{ severity: "high" }] }).ok, false);
  // A review that is still running, errored, skipped or stale for the current work never passes DONE.
  for (const state of ["running", "error", "skipped"]) assert.equal(longRunReviewOutcome({ state }).requeue, true, state + " must requeue, never pass");
  assert.equal(longRunReviewOutcome(null).requeue, true, "a missing review must requeue");
  assert.equal(longRunReviewOutcome({ state: "pass", hash: "old" }, "new").requeue, true, "a stale review must requeue");
  assert.equal(longRunReviewOutcome({ state: "pass", hash: "same" }, "same").ok, true);
});

test("long run steering: PAUSE is a status word, and the rules keep approvals and name the change", () => {
  assert.equal(longrunKeyword("ok\nSTEERING: dropped the docs item\nLONGRUN: PAUSE"), "PAUSE");
  assert.equal(longrunKeyword("LONGRUN: PAUSE\nmore text"), "");
  const rules = LONG_RULES.join("\n");
  assert.match(rules, /approves nothing/);
  assert.match(rules, /STEERING:/);
  assert.match(rules, /Never push/);
});

test("malformed session cookie reads as no cookie, never a throw", () => {
  const req = (cookie) => ({ headers: { cookie } });
  assert.equal(readCookie(req("gm_session=%E0%A4%A"), "gm_session"), "");
  assert.equal(readCookie(req("gm_session=%zz"), "gm_session"), "");
  assert.equal(readCookie(req("gm_session=abc%20def"), "gm_session"), "abc def");
  assert.equal(readCookie(req("other=1"), "gm_session"), "");
});

test("failed-send draft restore merges held and newly typed content", () => {
  const imgA = { data: "a" }; const imgB = { data: "b" };
  const merged = mergeDraft(
    { text: "held", images: [imgA], files: [{ id: "f1" }] },
    { text: "typed while sending", images: [imgB, imgA], files: [{ id: "f2" }, { id: "f1" }] },
    (a, b) => a === b || (a?.data && a.data === b?.data) || (a?.id && a.id === b?.id),
  );
  assert.equal(merged.text, "held\ntyped while sending");
  assert.deepEqual(merged.images, [imgB, imgA], "attachments are the union, held ones not dropped");
  assert.deepEqual(merged.files.map((f) => f.id), ["f2", "f1"]);
  assert.deepEqual(mergeDraft({ text: "held", images: [], files: [] }, { text: "", images: [], files: [] }).text, "held");
});

test("a paired Send click is swallowed however long the press was", () => {
  const state = { sendTapPending: true };
  assert.equal(swallowPairedClick(state), true, "the click paired with a >1s pointerdown still must not send again");
  assert.equal(state.sendTapPending, false);
  assert.equal(swallowPairedClick(state), false, "a later unpaired click acts normally");
  const dragged = { sendTapPending: true }; // a press dragged off Send never got its click
  assert.equal(swallowPairedClick(dragged, 0), false, "a keyboard click after it still sends");
  assert.equal(dragged.sendTapPending, false);
});

test("long run gate guards: stale epoch, checks snapshot and watchdog timer", () => {
  assert.equal(gateStale("k1", "k2", false), true);
  assert.equal(gateStale("k1", "k1", false), false);
  assert.equal(gateStale("k1", "k1", true), true, "a running newer turn makes the gate stale");
  const snap = { hash: checksHash(["test -f ok.txt"]) };
  assert.equal(checksChanged(snap, ["test -f ok.txt"]), false);
  assert.equal(checksChanged(snap, ["true"]), true, "a replaced check is a change needing approval");
  assert.equal(checksChanged(null, ["true"]), false, "no snapshot yet is a baseline, not a change");
  assert.equal(watchdogShouldResume({ status: "running", verifying: false, hasTimer: true, hasLiveTurn: false }), false, "a pending next() timer must not be reset by the watchdog");
  assert.equal(watchdogShouldResume({ status: "running", verifying: true, hasTimer: false, hasLiveTurn: false }), false);
  assert.equal(watchdogShouldResume({ status: "running", verifying: false, hasTimer: false, hasLiveTurn: false }), true);
});

test("3D viewer ceilings are enforced on parsed geometry and textures", async () => {
  const viewer = await import("../public/model3d.js");
  const mesh = (tris, w = 0, h = 0) => ({
    isMesh: true,
    geometry: { index: { count: tris * 3 } },
    material: w ? { map: { isTexture: true, image: { width: w, height: h } } } : {},
  });
  const root = (children) => ({ traverse: (fn) => { fn({}); children.forEach(fn); } });
  assert.deepEqual(viewer.modelStats(root([mesh(10)])), { triangles: 10, texturePixels: 0 });
  assert.equal(viewer.exceedsLimits(viewer.modelStats(root([mesh(viewer.MODEL_LIMITS.triangles + 1)]))), true, "over the triangle ceiling");
  assert.equal(viewer.exceedsLimits(viewer.modelStats(root([mesh(1, 9000, 9000)]))), true, "over the texture-pixel ceiling");
  assert.equal(viewer.exceedsLimits(viewer.modelStats(root([mesh(100, 100, 100)]))), false);
  const instanced = { ...mesh(1000), isInstancedMesh: true, count: 5000 };
  assert.equal(viewer.modelStats(root([instanced])).triangles, 5000000, "an instanced mesh counts every instance");
  assert.equal(viewer.exceedsLimits(viewer.modelStats(root([instanced]))), true);
});

test("artifacts: file events decide what counts, one version per turn, unchanged content adds nothing, the store serves only by id", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "gm-art-data-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gm-art-cwd-"));
  process.env.DATA_DIR = data;
  const art = await import("../lib/artifacts.js");
  // Which files count: documents on any edit, code only when the whole file was written, never tooling noise.
  assert.equal(art.artifactKind("/p/site/index.html", false), "html");
  assert.equal(art.artifactKind("/p/notes/plan.md", false), "markdown");
  assert.equal(art.artifactKind("/p/data.tsv", false), "csv");
  assert.equal(art.artifactKind("/p/logo.svg", false), "svg");
  assert.equal(art.artifactKind("/p/src/app.js", false), "", "an edit to existing code is not an artifact");
  assert.equal(art.artifactKind("/p/scripts/report.py", true), "code", "a script written whole is");
  assert.equal(art.artifactKind("/p/node_modules/x/README.md", false), "");
  assert.equal(art.artifactKind("/p/dist/index.html", false), "");
  assert.equal(art.artifactKind("/p/.grok-deck/uploads/brief.md", false), "", "John's own attachments are not artifacts");
  assert.equal(art.artifactKind("/p/app.min.js", true), "");
  assert.equal(art.artifactKind("/p/image.png", true), "", "binary types are not artifacts");
  // Titles: the document's own title, else the file name humanised.
  assert.equal(art.humanTitle("/p/landing-page_v2.html"), "Landing page v2");
  assert.equal(art.humanTitle("/p/README.md"), "README");
  assert.equal(art.ownTitle("html", "<html><head><title>Q3 &amp; Q4</title>"), "Q3 & Q4");
  assert.equal(art.ownTitle("markdown", "intro\n# The *plan*\n## sub"), "The plan");
  // ACP diff items are the signal; an empty oldText (or Grok's write tool) is a whole-file write.
  assert.deepEqual(art.diffTargets({ content: [{ type: "diff", path: "/a.js", oldText: "", newText: "x" }, { type: "content", content: { text: "hi" } }] }, "edit"), [{ path: "/a.js", whole: true }]);
  assert.deepEqual(art.diffTargets({ content: [{ type: "diff", path: "/a.js" }] }, "write"), [{ path: "/a.js", whole: true }]);
  assert.deepEqual(art.diffTargets({ content: [{ type: "diff", path: "/a.js", oldText: "a", newText: "b" }] }, "search_replace"), [{ path: "/a.js", whole: false }]);

  const sid = "11111111-2222-3333-4444-555555555555";
  const page = path.join(cwd, "page.html");
  await fs.writeFile(page, "<title>Demo page</title><h1>one</h1>");
  const first = await art.recordEdit(sid, { file: page, whole: true, cwd, turnKey: "t1", callId: "c1" });
  assert.equal(first.title, "Demo page");
  assert.equal(first.versions.length, 1);
  await fs.writeFile(page, "<title>Demo page</title><h1>one, fixed</h1>");
  const amended = await art.recordEdit(sid, { file: page, whole: false, cwd, turnKey: "t1", callId: "c2" });
  assert.equal(amended.versions.length, 1, "edits in one turn amend that turn's version");
  assert.deepEqual(amended.versions[0].calls, ["c1", "c2"]);
  assert.equal(await art.recordEdit(sid, { file: page, whole: false, cwd, turnKey: "t2", callId: "c3" }), null, "a turn that changes nothing adds no version");
  await fs.writeFile(page, "<title>Renamed later</title><h1>two</h1>");
  const second = await art.recordEdit(sid, { file: page, whole: false, cwd, turnKey: "t3", callId: "c4" });
  assert.deepEqual(second.versions.map((v) => v.v), [1, 2]);
  assert.equal(second.title, "Demo page", "the title stays the same across versions");
  assert.notEqual(second.versions[0].h, second.versions[1].h);
  // Not artifacts: binary content, outside every allowed folder, secrets, an edit to existing code.
  await fs.writeFile(path.join(cwd, "bin.md"), Buffer.from([0x23, 0, 1, 2]));
  assert.equal(await art.recordEdit(sid, { file: path.join(cwd, "bin.md"), whole: true, cwd, turnKey: "t3" }), null);
  await fs.writeFile(path.join(cwd, ".env"), "SECRET=1");
  assert.equal(await art.recordEdit(sid, { file: path.join(cwd, ".env"), whole: true, cwd, turnKey: "t3" }), null);
  await fs.writeFile(path.join(cwd, "app.js"), "let x = 1;");
  assert.equal(await art.recordEdit(sid, { file: path.join(cwd, "app.js"), whole: false, cwd, turnKey: "t3" }), null);
  assert.equal(await art.recordEdit(sid, { file: "/etc/hostname", whole: true, cwd, turnKey: "t3" }), null);

  const list = await art.listArtifacts(sid);
  assert.equal(list.length, 1);
  const v1 = await art.artifactFile(sid, list[0].id, 1);
  assert.equal(await fs.readFile(v1.file, "utf8"), "<title>Demo page</title><h1>one, fixed</h1>");
  assert.equal(await art.artifactFile(sid, list[0].id, 9), null);
  assert.equal(await art.artifactFile(sid, "../../etc/passwd", 1), null);
  assert.equal(await art.artifactFile("../x", list[0].id, 1), null);
  // HTML goes out sandboxed: no same-origin, no network, framed only by Grok Deck.
  const h = art.artifactHeaders(list[0], false);
  assert.match(h["Content-Security-Policy"], /sandbox allow-scripts/);
  assert.doesNotMatch(h["Content-Security-Policy"], /allow-same-origin/);
  assert.match(h["Content-Security-Policy"], /connect-src 'none'/);
  assert.equal(art.artifactHeaders(list[0], true)["Content-Type"], "application/octet-stream");
  // Deleting the session moves its artifacts to the trash.
  assert.equal(await art.trashArtifacts(sid), true);
  assert.deepEqual(await art.listArtifacts(sid), []);
  assert.ok((await fs.readdir(path.join(data, "trash"))).some((name) => name.startsWith(sid + "-artifacts-")));
  await fs.rm(data, { recursive: true, force: true });
  await fs.rm(cwd, { recursive: true, force: true });
});

test("artifacts: 3D models are the one binary kind, versioned like the rest, and found by a bounded scan", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const { bracket } = await import("./glb.js");
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "gm-art3d-data-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gm-art3d-cwd-"));
  process.env.DATA_DIR = data;
  const art = await import("../lib/artifacts.js");
  for (const ext of ["glb", "gltf", "stl", "obj", "GLB"]) assert.equal(art.artifactKind("/p/cad/bracket." + ext, false), "model3d", ext);
  assert.equal(art.artifactKind("/p/node_modules/x/model.glb", false), "");
  assert.equal(art.artifactKind("/p/.grok-deck/uploads/model.stl", false), "");

  const sid = "22222222-3333-4444-5555-666666666666";
  const glb = path.join(cwd, "bracket.glb");
  const v1Bytes = bracket(0.06);
  assert.ok(v1Bytes.includes(0), "a GLB carries NUL bytes");
  await fs.writeFile(glb, v1Bytes);
  const first = await art.recordEdit(sid, { file: glb, whole: true, cwd, turnKey: "t1", callId: "c1" });
  assert.equal(first.kind, "model3d");
  assert.equal(first.title, "Bracket");
  assert.equal(first.versions[0].size, v1Bytes.length);
  // The same bytes in a NUL-carrying text file are still refused: binary is allowed by kind, not by sniffing.
  await fs.writeFile(path.join(cwd, "bracket.md"), v1Bytes);
  assert.equal(await art.recordEdit(sid, { file: path.join(cwd, "bracket.md"), whole: true, cwd, turnKey: "t1" }), null);
  await fs.writeFile(path.join(cwd, "bracket.py"), v1Bytes);
  assert.equal(await art.recordEdit(sid, { file: path.join(cwd, "bracket.py"), whole: true, cwd, turnKey: "t1" }), null);
  // An unchanged model adds no version; a changed one in a new turn is v2.
  assert.equal(await art.recordEdit(sid, { file: glb, whole: true, cwd, turnKey: "t2", callId: "c2" }), null);
  await fs.writeFile(glb, bracket(0.09));
  const second = await art.recordEdit(sid, { file: glb, whole: true, cwd, turnKey: "t3", callId: "c3" });
  assert.deepEqual(second.versions.map((v) => v.v), [1, 2]);
  assert.notEqual(second.versions[0].h, second.versions[1].h);
  const v1 = await art.artifactFile(sid, second.id, 1);
  assert.ok((await fs.readFile(v1.file)).equals(v1Bytes), "v1 is kept byte for byte");
  // The size cap holds for models too.
  const big = path.join(cwd, "huge.stl");
  await fs.writeFile(big, Buffer.alloc(art.MAX_ARTIFACT + 1, 1));
  assert.equal(await art.recordEdit(sid, { file: big, whole: true, cwd, turnKey: "t3" }), null);
  // Headers: the model type inline, octet-stream for a download; no sandbox CSP is needed because nothing renders it.
  const list = await art.listArtifacts(sid);
  const model = list.find((a) => a.kind === "model3d");
  assert.equal(art.artifactHeaders(model, false)["Content-Type"], "model/gltf-binary");
  assert.equal(art.artifactHeaders(model, true)["Content-Type"], "application/octet-stream");
  assert.equal(art.artifactHeaders({ ...model, ext: "gltf" }, false)["Content-Type"], "model/gltf+json");
  assert.equal(art.artifactHeaders({ ...model, ext: "stl" }, false)["Content-Type"], "model/stl");
  assert.equal(art.artifactHeaders({ ...model, ext: "obj" }, false)["Content-Type"], "model/obj");
  assert.equal(art.artifactHeaders({ kind: "code", name: "a.py" }, false)["Content-Type"], "text/plain; charset=utf-8");

  // The scan: model files under the working folder modified since the turn began, nothing else.
  const since = Date.now() - 1;
  await fs.mkdir(path.join(cwd, "cad", "deep"), { recursive: true });
  await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
  await fs.mkdir(path.join(cwd, ".cache"), { recursive: true });
  await fs.writeFile(path.join(cwd, "cad", "deep", "part.stl"), "solid x\nendsolid x\n");
  // Stamped, not left to the clock: Linux takes mtime from a coarse clock that can lag Date.now(), so it failed now and then.
  await fs.utimes(path.join(cwd, "cad", "deep", "part.stl"), new Date(since + 1000), new Date(since + 1000));
  await fs.writeFile(path.join(cwd, "cad", "notes.md"), "# not a model");
  await fs.writeFile(path.join(cwd, "node_modules", "dep.glb"), v1Bytes);
  await fs.writeFile(path.join(cwd, ".cache", "hidden.obj"), "v 0 0 0");
  const old = path.join(cwd, "old.obj");
  await fs.writeFile(old, "v 0 0 0");
  await fs.utimes(old, new Date(since - 60000), new Date(since - 60000));
  const found = (await art.findModels(cwd, since)).map((f) => path.relative(cwd, f.path)).sort();
  assert.deepEqual(found, ["cad/deep/part.stl"].map((p) => p.split("/").join(path.sep)), "only fresh models, outside noise and dot folders, under the size cap");
  assert.deepEqual(await art.findModels(cwd, since, { depth: 1 }), [], "depth is bounded");
  assert.deepEqual(await art.findModels("", since), []);
  // The viewer reads a GLB's own JSON and refuses a glTF that points outside itself.
  const viewer = await import("../public/model3d.js");
  const json = viewer.glbJson(new Uint8Array(v1Bytes).buffer);
  assert.equal(json.asset.version, "2.0");
  assert.equal(viewer.glbJson(new TextEncoder().encode("solid x").buffer), null);
  assert.deepEqual(viewer.externalUris(json), []);
  assert.deepEqual(viewer.externalUris({ buffers: [{ uri: "data:application/octet-stream;base64,AA==" }, { uri: "parts.bin" }], images: [{ uri: "../tex.png" }] }), ["parts.bin", "../tex.png"]);

  await fs.rm(data, { recursive: true, force: true });
  await fs.rm(cwd, { recursive: true, force: true });
});

// ---------- Deep proof run (lib/deep.js) ----------
import { stripDeepBlock } from "../lib/history.js";
import { afterFailure, attemptState, bestPlan, checkSummary, continuePrompt, counts, deepFor, doneNote, escalatePrompt, itemStatus, judgeItem, loadDeepRuns, openIndex, parseItem, parseItems, parsePlanText, planPrompt, proofFromSeq, proofText, retryPrompt, stepPrompt, unfinishedNote } from "../lib/deep.js";

const codeEdit = (note = false) => ({ edit: true, note });
const ranCmd = (command, code = 0) => ({ command, code });
const deepItem = (over = {}) => ({ text: "Wire themes", check: "npm test", noCheck: "", state: "pending", attempts: 0, ...over });

test("deep: a todo ends with its check, its no-check reason, or neither", () => {
  assert.deepEqual(parseItem("Wire themes into cycling — check: npm test"), { text: "Wire themes into cycling", check: "npm test", noCheck: "" });
  assert.deepEqual(parseItem("2. [ ] Add the route — check: `node --test test/route.test.js`"), { text: "Add the route", check: "node --test test/route.test.js", noCheck: "" });
  assert.deepEqual(parseItem("Write the notes — no check: prose only"), { text: "Write the notes", check: "", noCheck: "prose only" });
  assert.deepEqual(parseItem("- Fix a - b handling -- check: pytest -q"), { text: "Fix a - b handling", check: "pytest -q", noCheck: "" });
  assert.deepEqual(parseItem("Decide the file layout"), { text: "Decide the file layout", check: "", noCheck: "" });
  assert.equal(parseItem("   "), null);
  // A check that would have to be cut off is not run at all: half a command is worse than none.
  const huge = "node -e '" + "x".repeat(1100) + "'";
  assert.deepEqual(parseItem("Do it — check: " + huge), { text: "Do it", check: "", noCheck: "" });
  assert.deepEqual(parseItems([{ text: "Edited", check: huge, noCheck: "" }]), [{ text: "Edited", check: "", noCheck: "" }]);
  assert.equal(parseItem(null), null);
  // An em dash inside the item text is not the marker.
  assert.equal(parseItem("Split the module — then wire it — check: npm run build").text, "Split the module — then wire it");
});

test("deep: a plan comes from Grok's todo entries, the submitted plan, or a final message, whichever names the most checks, at most 8 items", () => {
  const entries = [{ content: "One — check: a", status: "pending" }, { content: "Two — no check: docs", status: "pending" }, { content: "", status: "pending" }];
  assert.deepEqual(parseItems(entries).map((i) => [i.text, i.check, i.noCheck]), [["One", "a", ""], ["Two", "", "docs"]]);
  const md = "# Plan\n\nWe will do these:\n\n1. One — check: a\n2. Two — check: b\n   - a detail line that is not an item\n\nNotes:\n- remember the cache\n";
  assert.deepEqual(parsePlanText(md).map((i) => i.check), ["a", "b"]);
  // No item names a check: only numbered or checkbox items count, not every bullet of prose.
  assert.deepEqual(parsePlanText("Intro\n- remember the cache\n1. First thing\n2. Second thing\n").map((i) => i.text), ["First thing", "Second thing"]);
  assert.deepEqual(bestPlan([], parseItems(entries), parsePlanText(md)).map((i) => i.text), ["One", "Two"], "a tie goes to the earlier list");
  assert.deepEqual(bestPlan(parseItems([{ content: "x" }]), parsePlanText(md)).map((i) => i.check), ["a", "b"]);
  assert.deepEqual(bestPlan([], []), []);
  const many = Array.from({ length: 12 }, (_, i) => "Item " + i + " — check: c" + i);
  assert.equal(parseItems(many).length, 8);
  // An item edited on the card keeps its fields as typed.
  assert.deepEqual(parseItems([{ text: "Edited", check: " npm test ", noCheck: "" }]), [{ text: "Edited", check: "npm test", noCheck: "" }]);
});

test("deep: the status line only counts as the last line of the reply", () => {
  assert.deepEqual(itemStatus("Did it.\n\nITEM: DONE"), { kind: "DONE", text: "" });
  assert.deepEqual(itemStatus("Looked.\nitem: done the notes read cleanly"), { kind: "DONE", text: "the notes read cleanly" });
  assert.deepEqual(itemStatus("x\nITEM: BLOCKED needs the API key"), { kind: "BLOCKED", text: "needs the API key" });
  assert.deepEqual(itemStatus("x\n**ITEM: CANCEL** "), { kind: "CANCEL", text: "" });
  assert.equal(itemStatus("ITEM: DONE\nand then I kept talking"), null);
  assert.equal(itemStatus("I will say ITEM: DONE when ready"), null);
  assert.equal(itemStatus(""), null);
});

test("deep: an item is proved only by its named check, run after the last code edit, with exit 0", () => {
  const item = deepItem();
  const done = { kind: "DONE", text: "" };
  assert.equal(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test")], claim: done }).state, "ok");
  assert.deepEqual(judgeItem({ item, seq: [codeEdit(), ranCmd("cd app && npm test")], claim: done }).proof, { command: "npm test", code: 0 });
  // An edit after the check: the check proves the old code.
  const late = judgeItem({ item, seq: [codeEdit(), ranCmd("npm test"), codeEdit()], claim: done });
  assert.equal(late.state, "missing");
  assert.match(late.missing[0], /did not run after your last code edit/);
  // A note edited after the check does not undo it.
  assert.equal(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test"), codeEdit(true)], claim: done }).state, "ok");
  // Failing check, a different command, a tick with nothing run, no status line.
  assert.match(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test", 1)], claim: done }).missing[0], /exited 1 in your run/);
  assert.match(judgeItem({ item, seq: [codeEdit(), ranCmd("npm run lint")], claim: done }).missing[0], /did not run/);
  assert.equal(judgeItem({ item, seq: [codeEdit()], claim: done }).state, "missing");
  assert.match(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test")], claim: null }).missing[0], /ITEM status line/);
  // The last run of the check is the one that counts.
  assert.equal(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test", 1), ranCmd("npm test", 0)], claim: done }).state, "ok");
  assert.equal(judgeItem({ item, seq: [codeEdit(), ranCmd("npm test", 0), ranCmd("npm test", 1)], claim: done }).state, "missing");
  // An item that changed no code is proved by the check alone.
  assert.equal(judgeItem({ item, seq: [ranCmd("npm test")], claim: done }).state, "ok");
  assert.deepEqual(proofFromSeq([codeEdit(), ranCmd("ls"), ranCmd("npm test")], "npm test").named, { command: "npm test", code: 0 });
  assert.equal(proofFromSeq([codeEdit(), ranCmd("ls")], "npm test").any, null, "ls is not a check");
});

test("deep: an item with no check needs a real check after a code edit, or a written reason when it changed no code", () => {
  const item = deepItem({ check: "", noCheck: "prose only" });
  assert.deepEqual(judgeItem({ item, seq: [], claim: { kind: "DONE", text: "the notes read cleanly" } }).proof, { command: "", code: null, reason: "the notes read cleanly" });
  assert.equal(judgeItem({ item, seq: [codeEdit(true)], claim: { kind: "DONE", text: "" } }).proof.reason, "prose only", "the plan's own reason stands in");
  assert.match(judgeItem({ item: deepItem({ check: "", noCheck: "" }), seq: [], claim: { kind: "DONE", text: "" } }).missing[0], /reason/);
  assert.match(judgeItem({ item, seq: [codeEdit()], claim: { kind: "DONE", text: "fine" } }).missing[0], /no check ran after the last edit/);
  assert.equal(judgeItem({ item, seq: [codeEdit(), ranCmd("node app.js")], claim: { kind: "DONE", text: "" } }).proof.command, "node app.js");
  assert.match(judgeItem({ item, seq: [codeEdit(), ranCmd("node app.js", 2)], claim: { kind: "DONE", text: "" } }).missing[0], /exited 2/);
});

test("deep: cancel needs a reason, blocked goes to John at once", () => {
  assert.deepEqual(judgeItem({ item: deepItem(), seq: [], claim: { kind: "CANCEL", text: "nothing.txt never existed" } }), { state: "cancel", reason: "nothing.txt never existed" });
  assert.equal(judgeItem({ item: deepItem(), seq: [], claim: { kind: "CANCEL", text: "" } }).state, "missing");
  assert.deepEqual(judgeItem({ item: deepItem(), seq: [], claim: { kind: "BLOCKED", text: "needs the key" } }), { state: "blocked", reason: "needs the key" });
});

test("deep: attempts go turn, retry, escalation, then John; the gate reads proved and cancelled as closed", () => {
  assert.deepEqual([0, 1, 2].map(attemptState), ["running", "retrying", "escalated"]);
  assert.deepEqual([1, 2, 3].map(afterFailure), ["unproved", "unproved", "blocked"]);
  const run = { items: [deepItem({ state: "proved" }), deepItem({ state: "unproved" }), deepItem({ state: "cancelled" }), deepItem({ state: "blocked" })] };
  assert.equal(openIndex(run), 1);
  assert.deepEqual(counts(run), { total: 4, proved: 1, cancelled: 1 });
  assert.equal(unfinishedNote(run), "Unfinished: items 2 and 4 unproved");
  assert.equal(unfinishedNote({ items: [deepItem({ state: "pending" })] }), "Unfinished: item 1 unproved");
  assert.equal(unfinishedNote({ items: [deepItem({ state: "proved" }), deepItem({ state: "cancelled" })] }), "");
  assert.equal(openIndex({ items: [deepItem({ state: "proved" })] }), -1);
  assert.equal(doneNote({ items: [deepItem({ state: "proved" }), deepItem({ state: "proved" })] }, "review passed"), "2/2 proved, review passed");
  assert.equal(doneNote(run, ""), "1/4 proved, 1 cancelled");
});

test("deep: the proof line shows the command, what it said and its exit code; the test summary comes from the run itself", () => {
  assert.equal(proofText({ command: "npm test", code: 0, summary: "56 passed" }), "npm test → 56 passed · exit 0");
  assert.equal(proofText({ command: "", code: null, reason: "prose only" }), "no check: prose only");
  assert.equal(proofText(null), "");
  assert.equal(checkSummary("ℹ tests 56\nℹ pass 56\nℹ fail 0\n"), "56 passed");
  assert.equal(checkSummary("Tests:       3 skipped, 12 passed, 15 total"), "12 passed");
  assert.equal(checkSummary("===== 7 passed in 0.31s ====="), "7 passed");
  assert.equal(checkSummary("  42 passing (1s)"), "42 passed");
  assert.equal(checkSummary("built in 2s\n\n"), "built in 2s");
  assert.equal(checkSummary("", 0), "exit 0");
});

test("deep: step, retry, escalation and resume prompts name the item, the check, the plan and what is already proved", () => {
  const run = { items: [deepItem({ text: "One", check: "a", state: "proved", proof: { command: "a", code: 0, summary: "3 passed" } }), deepItem({ text: "Two", check: "b" }), deepItem({ text: "Three", check: "", noCheck: "docs" })] };
  const step = stepPrompt(run, 1);
  assert.match(step, /^Deep mode, item 2 of 3: Two\n\n<deck-deep>\nCheck: `b`\n/);
  assert.equal(stripDeepBlock(step), "Deep mode, item 2 of 3: Two", "the chat shows one line");
  assert.match(step, /mark this item in_progress now and completed only after `b` passes after your last edit\. Do not start item 3\. End with ITEM: DONE, ITEM: BLOCKED <reason>, or ITEM: CANCEL <reason>/);
  assert.match(step, /1\. \[proved\] One — check: a\n2\. \[open\] Two — check: b\n3\. \[open\] Three — no check: docs/);
  assert.match(step, /Already proved:\n- 1\. One: a → 3 passed · exit 0/);
  assert.match(stepPrompt(run, 2), /This item has no check command \(docs\)/);
  const why = { missing: ["Grok Deck reran `b` and it exited 1"], output: "FAIL widget\nexpected 2 got 3" };
  const retry = retryPrompt(run, 1, why);
  assert.match(retry, /Missing: - Grok Deck reran `b` and it exited 1/);
  assert.match(retry, /```\nFAIL widget\nexpected 2 got 3\n```/);
  assert.match(retry, /This is the one retry\. Fix the cause, never the check/);
  const escalate = escalatePrompt(run, 1, why);
  assert.match(escalate, /grok-escalate strong "Item: Two\. Check: b\. It failed twice\./);
  assert.match(escalate, /ITEM: BLOCKED <the exact error>/);
  assert.match(continuePrompt(run, 1, "it was stopped"), /interrupted \(it was stopped\)/);
  assert.match(retryPrompt(run, 1, why), /^Deep mode, item 2 of 3: Two \(retry\)\n/);
  assert.match(planPrompt("Add a login page"), /^Add a login page\n\n<deck-deep>\nDeep mode plan turn[\s\S]*3 to 8 todos/);
  assert.equal(stripDeepBlock(planPrompt("Add a login page")), "Add a login page");
  assert.equal(stripDeepBlock("plain message"), "plain message");
});

test("deep: a saved run comes back after a restart: items, proofs and states kept, an item that was running resumes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gm-deep-"));
  const before = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const id = "11111111-2222-4333-8444-555555555555";
    const proof = { command: "npm test", code: 0, summary: "56 passed", at: 1790000000000, rerun: true, output: "ok" };
    const saved = { runs: { [id]: { id, task: "Do it", status: "running", turnKind: "item", turnItem: 1, cwd: dir, items: [{ ...deepItem({ state: "proved" }), proof }, deepItem({ text: "Two", state: "running", attempts: 1 })], startedAt: 1790000000000, hours: 12, tokens: 40e6, usedTokens: 10, note: "" }, junk: null, bad: { items: "no" } } };
    await fsp.writeFile(path.join(dir, "deep.json"), JSON.stringify(saved));
    await loadDeepRuns();
    const view = deepFor(id);
    assert.equal(view.status, "running");
    assert.equal(view.proved, 1);
    assert.equal(view.total, 2);
    assert.equal(view.current, 2);
    assert.deepEqual(view.items[0].proof, proof);
    assert.deepEqual(view.items.map((item) => item.state), ["proved", "running"]);
    assert.equal(view.items[1].attempts, 1);
    assert.equal(view.running, false);
    assert.equal(deepFor("nope"), null);
    assert.equal(deepFor("bad"), null);
  } finally {
    if (before === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test("deep: the card's state reaches other devices through the watch stream", () => {
  const frame = watchPayload({ id: "s", what: "deep", deep: { status: "running", total: 3 } });
  assert.deepEqual(frame, { what: "deep", deep: { status: "running", total: 3 } });
});

test("an MCP tool's image (real Grok 1.0.92: rawOutput MCP OkayOutput with a data URL line) shows live and in history", () => {
  // The exact update real Grok 1.0.92 sent over ACP for an MCP tool that returned a text block and a 16x16 PNG.
  const png = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4IydHEmIY1TCqYfhqAACaMxgQdGu1YAAAAABJRU5ErkJggg==";
  const update = { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", rawOutput: { type: "MCP", tool_name: "red_square", server_name: "img", output: { OkayOutput: "A 16x16 red square.\ndata:image/png;base64," + png } } };
  const ev = fromAcp(update);
  assert.deepEqual(ev.images, [{ mime: "image/png", data: png }]);
  assert.equal(ev.content, "A 16x16 red square.");
  const messages = parseUpdates(
    [
      JSON.stringify({ params: { update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "use_tool", status: "in_progress" } } }),
      JSON.stringify({ params: { update } }),
    ].join("\n")
  );
  const tool = messages.find((message) => message.role === "tool");
  assert.equal(tool.tool.images.length, 1);
  assert.equal(tool.tool.images[0].data, png);
  assert.equal(tool.tool.output, "A 16x16 red square.");
  // Text only: the MCP text, not the JSON. A data URL inside prose is not an image, and other tools are untouched.
  const textOnly = { ...update, rawOutput: { type: "MCP", output: { OkayOutput: "see data:image/png;base64," + png } } };
  assert.equal(fromAcp(textOnly).images, undefined);
  assert.equal(fromAcp(textOnly).content, "see data:image/png;base64," + png);
  assert.deepEqual(extractImages({ type: "Bash", output: "data:image/png;base64," + png }), []);
});
