import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { getDataDir } from "./paths.js";
import { cancelTurn, getTurn, isBusy, killStalled, pushEvent, setDeepHooks, startTurn, turnEvents, viewTurn } from "./runner.js";
import { isCheckCommand, isCodeEdit } from "./evidence.js";
import { backoffMs, budgetExceeded, commandMatches, isLongRun, sh } from "./longrun.js";
import { isStalled } from "./recover.js";
import { DEEP_TAG } from "./history.js";
import { addQueueBusyCheck, addQueueTurnOptions, queueFor } from "./queue.js";
import { getMeta, setSessionPrefs } from "./sessions.js";
import { reviewForLongRun } from "./skeptic.js";

// Deep mode as a proof run. Grok's todo list becomes the plan; Grok Deck sends one turn per item and
// accepts an item only with proof: the item's named check ran in Grok's own run after its last code edit with
// exit 0, and Grok Deck's own rerun of the same command in the working folder passes too. Every state and every
// proof is on one card (public/app.js paintDeep). Long run's budget, backoff and check runner are reused.

export const MAX_ITEMS = 8;
// A check longer than this is not run: a command cut off mid-way is worse than none. The row shows "no check named".
export const MAX_CHECK = 1000;
export const cleanCheck = (value) => {
  const text = String(value || "").trim().replace(/^`+|`+$/g, "").trim();
  return text.length > MAX_CHECK || text.includes("\n") ? "" : text;
};
const MAX_ATTEMPTS = 3; // the turn itself, one retry with the failure pasted in, one grok-escalate strong attempt
const MAX_FAILS = 3; // consecutive Grok crashes or cut-offs on one item before the run asks John
const CHECK_MS = Number(process.env.GM_DEEP_CHECK_MS) || 15 * 60 * 1000;
const WATCHDOG_MS = Number(process.env.GM_WATCHDOG_MS) || 30000;
const ACTIVE = new Set(["planning", "awaiting", "running", "paused", "blocked"]);
const CLOSED = new Set(["proved", "cancelled"]);

const file = () => path.join(getDataDir(), "deep.json");
const runs = new Map();
const timers = new Map();
let shuttingDown = false;
let notifyFn = null;

export function setShuttingDown() {
  shuttingDown = true;
}

const clip = (text, limit = 200) => String(text || "").replace(/\s+/g, " ").trim().slice(0, limit);
const tail = (text, limit = 3000) => String(text || "").slice(-limit);

// ---------- parsing the plan ----------

// "Wire themes into cycling — check: npm test"  ->  { text, check }
// "Write the notes — no check: prose only"       ->  { text, noCheck }
// Anything else is an item with neither; the card flags it and the item then needs a written reason.
export function parseItem(raw) {
  let text = String(raw || "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^\[[ xX>-]\]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  let check = "";
  let noCheck = "";
  const marked = text.match(/^(.*?)\s+(?:—|–|--|-)\s*(no check|check)\s*:\s*(.+)$/i);
  if (marked) {
    const value = marked[3].trim();
    text = marked[1].trim();
    if (/^no check$/i.test(marked[2])) noCheck = clip(value, 300);
    else check = cleanCheck(value);
  }
  text = text.replace(/\*\*|__/g, "").replace(/\s*[—–-]+\s*$/, "").trim();
  if (!text) return null;
  return { text: clip(text, 300), check, noCheck };
}

// One entry of a todo list ({ content, status }), one line of text, or an item edited on the card ({ text, check, noCheck }).
function toItem(entry) {
  if (typeof entry === "string") return parseItem(entry);
  if (!entry || typeof entry !== "object") return null;
  if (entry.content !== undefined && entry.check === undefined) return parseItem(entry.content);
  const text = clip(entry.text, 300);
  if (!text) return null;
  return { text, check: cleanCheck(entry.check), noCheck: clip(entry.noCheck, 300) };
}

export function parseItems(source) {
  const list = Array.isArray(source) ? source : String(source || "").split("\n");
  return list.map(toItem).filter(Boolean).slice(0, MAX_ITEMS);
}

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX>-]\]\s+)?(.+?)\s*$/;
const NUMBERED = /^\s*(?:\d+[.)]|[-*+]\s+\[[ xX>-]\])\s+/;
const hasMark = (item) => !!(item.check || item.noCheck);

// A plan written as markdown (exit_plan_mode's planContent, or a final message): its list items.
export function parsePlanText(text) {
  const lines = String(text || "").split("\n").filter((line) => LIST_LINE.test(line));
  const all = lines.map((line) => ({ line, item: parseItem(line) })).filter((entry) => entry.item);
  const marked = all.filter((entry) => hasMark(entry.item));
  const picked = marked.length ? marked : all.filter((entry) => NUMBERED.test(entry.line));
  return picked.map((entry) => entry.item).slice(0, MAX_ITEMS);
}

// The best of the candidate lists: the one with the most items that name a check, earliest on a tie.
export function bestPlan(...candidates) {
  let best = [];
  let score = -1;
  for (const list of candidates) {
    const marks = list.filter(hasMark).length;
    if (list.length && marks > score) {
      best = list;
      score = marks;
    }
  }
  return best;
}

export function itemStatus(text) {
  const last = String(text || "").split("\n").map((line) => line.trim()).filter(Boolean).pop() || "";
  const match = last.match(/^(?:\*\*|`)*ITEM:\s*(DONE|BLOCKED|CANCEL)\b[\s:–—-]*(.*?)(?:\*\*|`)*$/i);
  return match ? { kind: match[1].toUpperCase(), text: clip(match[2], 300) } : null;
}

// ---------- proof ----------

// What the turn's commands show for one item. `seq` is lib/evidence.js's trackProof output for the item's turn.
export function proofFromSeq(seq, check) {
  const steps = Array.isArray(seq) ? seq : [];
  const lastEdit = steps.map(isCodeEdit).lastIndexOf(true);
  const after = steps.slice(lastEdit + 1).filter((step) => step.command);
  const last = (list) => (list.length ? list[list.length - 1] : null);
  return {
    edited: lastEdit >= 0,
    named: check ? last(after.filter((step) => commandMatches(step.command, check))) : null,
    any: last(after.filter((step) => isCheckCommand(step.command))),
  };
}

// Pure verdict on one item turn, before Grok Deck's own rerun.
// -> { state: "ok" | "cancel" | "blocked" | "missing", missing?, reason?, proof? }
export function judgeItem({ item, seq, claim }) {
  if (claim?.kind === "CANCEL") return claim.text ? { state: "cancel", reason: claim.text } : { state: "missing", missing: ["a reason after ITEM: CANCEL (a cancelled item needs one)"] };
  if (claim?.kind === "BLOCKED") return { state: "blocked", reason: claim.text || "Needs John" };
  if (claim?.kind !== "DONE") return { state: "missing", missing: ["the ITEM status line as the last line of your reply (ITEM: DONE, ITEM: BLOCKED <reason> or ITEM: CANCEL <reason>)"] };
  const found = proofFromSeq(seq, item.check);
  if (item.check) {
    if (!found.named) return { state: "missing", missing: ["`" + item.check + "` did not run after your last code edit. Run it exactly as written, as its own terminal command, after your last edit"] };
    if (found.named.code !== 0) return { state: "missing", missing: ["`" + item.check + "` exited " + found.named.code + " in your run"] };
    return { state: "ok", proof: { command: item.check, code: 0 } };
  }
  if (found.edited) {
    if (!found.any) return { state: "missing", missing: ["code changed but no check ran after the last edit. Run a real check (tests, build, the program) and report it"] };
    if (found.any.code !== 0) return { state: "missing", missing: ["`" + clip(found.any.command, 120) + "` exited " + found.any.code + " after your last edit"] };
    return { state: "ok", proof: { command: found.any.command.split("\n")[0].slice(0, 200), code: 0, own: true } };
  }
  const reason = claim.text || item.noCheck;
  if (!reason) return { state: "missing", missing: ["a one-line reason after ITEM: DONE saying what you verified and how (this item has no check command)"] };
  return { state: "ok", proof: { command: "", code: null, reason } };
}

// "56 passed" from the tail of a test run, or its last line.
export function checkSummary(out, code = 0) {
  const text = String(out || "");
  const found = text.match(/(?:^|\n)\s*ℹ pass (\d+)/) || text.match(/\bTests:\s+(?:\d+ \w+, )*?(\d+) passed/) || text.match(/\b(\d+) (?:tests? )?(?:passed|passing|pass)\b/i);
  if (found) return found[1] + " passed";
  const last = text.split("\n").map((line) => line.trim()).filter(Boolean).pop() || "";
  return last ? clip(last, 60) : code === 0 ? "exit 0" : "exit " + code;
}

// ---------- prompts ----------

// One visible line, which the chat shows, and a block for the agent (history.js hides the block).
function wrap(visible, lines) {
  return visible + "\n\n<" + DEEP_TAG + ">\n" + lines.join("\n") + "\n</" + DEEP_TAG + ">";
}

export function planPrompt(task) {
  return wrap(String(task || "").trim(), [
    "Deep mode plan turn (you are in plan mode: read-only, edit nothing).",
    "",
    "Plan John's task above as 3 to 8 todos in working order, each ending with ` — check: <one shell command that exits 0 only when that item works>` (or ` — no check: <why>` where an item has no natural check). Grok Deck runs each check itself, in the working folder, and so do you, exactly as written. So keep it short and plain: a command that exists (`npm test`, `node --test math.test.js`, `python -m pytest -q`) or a test the item itself creates and then runs. No long inline scripts, no pipes or redirects, never `true`. Put the same list in your todo list and submit the plan with exit_plan_mode. John approves or edits it before any item starts.",
  ]);
}

function planLines(run) {
  return run.items.map((item, i) => (i + 1) + ". [" + (item.state === "proved" ? "proved" : item.state === "cancelled" ? "cancelled" : "open") + "] " + item.text + (item.check ? " — check: " + item.check : item.noCheck ? " — no check: " + item.noCheck : "")).join("\n");
}

function provedLines(run) {
  return run.items.flatMap((item, i) => (item.state === "proved" ? ["- " + (i + 1) + ". " + item.text + ": " + proofText(item.proof)] : []));
}

export function proofText(proof) {
  if (!proof) return "";
  if (!proof.command) return "no check: " + (proof.reason || "");
  return proof.command + " → " + (proof.summary || "exit " + proof.code) + " · exit " + proof.code;
}

function title(run, index, suffix = "") {
  return "Deep mode, item " + (index + 1) + " of " + run.items.length + ": " + run.items[index].text + suffix;
}

function checkLine(item) {
  return item.check ? "Check: `" + item.check + "`" : "This item has no check command" + (item.noCheck ? " (" + item.noCheck + ")" : "") + ". Prove it with something that really ran, or end with `ITEM: DONE <what you verified and how>`.";
}

function contextLines(run) {
  const proved = provedLines(run);
  return ["", "The plan:", planLines(run), ...(proved.length ? ["", "Already proved:", ...proved] : [])];
}

export function stepPrompt(run, index) {
  const item = run.items[index];
  const check = item.check ? "`" + item.check + "`" : "its proof";
  return wrap(title(run, index), [
    checkLine(item),
    "Do only this item. Keep your todo list in sync: mark this item in_progress now and completed only after " + check + " passes after your last edit. Do not start item " + (index + 2) + ". End with ITEM: DONE, ITEM: BLOCKED <reason>, or ITEM: CANCEL <reason> as the last line.",
    ...contextLines(run),
  ]);
}

export function retryPrompt(run, index, why) {
  const item = run.items[index];
  return wrap(title(run, index, " (retry)"), [
    checkLine(item),
    "Grok Deck did not accept your last attempt at this item.",
    "Missing: " + why.missing.map((line) => "- " + line).join("\n"),
    ...(why.output ? ["", "The exact output of Grok Deck's own run:", "```", tail(why.output, 2500).trim(), "```"] : []),
    "",
    "This is the one retry. Fix the cause, never the check. Run " + (item.check ? "`" + item.check + "`" : "a real check") + " as its own terminal command after your last edit, keep your todo list in sync, and end with the ITEM status line.",
    ...contextLines(run),
  ]);
}

export function escalatePrompt(run, index, why) {
  const item = run.items[index];
  const task = "Item: " + item.text + ". Check: " + (item.check || "none") + ". It failed twice. Last failure: " + clip(why.missing.join("; ") + " " + (why.output || ""), 800);
  return wrap(title(run, index, " (escalation)"), [
    checkLine(item),
    "Two attempts at this item were not accepted. Last failure: " + why.missing.join("; "),
    ...(why.output ? ["", "```", tail(why.output, 2000).trim(), "```"] : []),
    "",
    "Escalate once: run `~/.grok/bin/grok-escalate strong " + JSON.stringify(task) + "` as a terminal command, apply what it finds, then run " + (item.check ? "`" + item.check + "`" : "a real check") + " yourself after your last edit. If it still fails, end with `ITEM: BLOCKED <the exact error>`; otherwise the usual ITEM status line.",
    ...contextLines(run),
  ]);
}

export function continuePrompt(run, index, why) {
  return wrap(title(run, index, " (resuming)"), [
    checkLine(run.items[index]),
    "Your previous turn was interrupted (" + why + "). Check what is already done (git status, the files, your todo list), finish this item, run the check after your last edit, and end with the ITEM status line.",
    ...contextLines(run),
  ]);
}

// ---------- the run ----------

// The state an item is in while its nth attempt runs: the turn itself, the one retry, the one escalation.
export function attemptState(attempts) {
  return attempts === 0 ? "running" : attempts === 1 ? "retrying" : "escalated";
}
// After a failed attempt: send it back, or ask John.
export function afterFailure(attempts) {
  return attempts >= MAX_ATTEMPTS ? "blocked" : "unproved";
}

function freshItem(parsed) {
  return { text: parsed.text, check: parsed.check || "", noCheck: parsed.noCheck || "", state: "pending", attempts: 0, reason: "", tokens: 0, proof: null, todo: "" };
}

export function openIndex(run) {
  return (run.items || []).findIndex((item) => !CLOSED.has(item.state));
}

export function counts(run) {
  const items = run.items || [];
  return { total: items.length, proved: items.filter((item) => item.state === "proved").length, cancelled: items.filter((item) => item.state === "cancelled").length };
}

// "Unfinished: items 2 and 4 unproved"
export function unfinishedNote(run) {
  const open = (run.items || []).flatMap((item, i) => (CLOSED.has(item.state) ? [] : [i + 1]));
  if (!open.length) return "";
  const list = open.length === 1 ? "item " + open[0] : "items " + open.slice(0, -1).join(", ") + " and " + open[open.length - 1];
  return "Unfinished: " + list + " unproved";
}

export function doneNote(run, reviewText) {
  const { total, proved, cancelled } = counts(run);
  return proved + "/" + total + " proved" + (cancelled ? ", " + cancelled + " cancelled" : "") + (reviewText ? ", " + reviewText : "");
}

function persist() {
  const snapshot = JSON.stringify({ runs: Object.fromEntries([...runs].map(([id, run]) => [id, slimRun(run)])) });
  writing = writing
    .then(async () => {
      await fs.mkdir(getDataDir(), { recursive: true, mode: 0o700 });
      const tmp = file() + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, file());
    })
    .catch((error) => console.error("deep save failed", error?.code || "error"));
  return writing;
}
let writing = Promise.resolve();

function slimRun(run) {
  const { verifying, ...rest } = run;
  return rest;
}

async function save(run) {
  await persist();
  turnEvents.emit("changed", { id: run.id, what: "deep", deep: view(run) });
  pushEvent(run.id, { type: "deep", run: view(run) });
}

export function view(run) {
  if (!run) return null;
  const turn = getTurn(run.id);
  const live = !!(turn && !turn.done);
  const { total, proved, cancelled } = counts(run);
  const current = openIndex(run);
  return {
    status: run.status,
    task: clip(run.task, 300),
    items: (run.items || []).map((item, i) => ({
      n: i + 1,
      text: item.text,
      check: item.check,
      noCheck: item.noCheck,
      state: item.state,
      attempts: item.attempts,
      reason: item.reason,
      tokens: item.tokens,
      proof: item.proof,
      output: item.output || "",
      todo: item.todo,
    })),
    current: current < 0 ? null : current + 1,
    total,
    proved,
    cancelled,
    startedAt: run.startedAt,
    hours: run.hours,
    tokens: run.tokens,
    usedTokens: (run.usedTokens || 0) + (run.skepticTokens || 0),
    note: run.note || "",
    review: run.review || null,
    running: live,
    waitingOnJohn: !!(live && turn.pending && turn.pending.size > 0),
    steering: run.steering || null,
    resumes: run.resumes || 0,
    lastActivity: Math.max(run.lastActivity || 0, (live && turn.lastEventAt) || 0),
  };
}

export function deepFor(id) {
  return view(runs.get(id));
}
export function isDeepRun(id) {
  const run = runs.get(id);
  return !!run && ACTIVE.has(run.status);
}
export function isDeepVerifying(id) {
  return !!runs.get(id)?.verifying;
}

function turnTokens(id) {
  const turn = getTurn(id);
  return (Number(turn?.tokensUsed || 0) || 0) + (Number(turn?.subTokensUsed || 0) || 0);
}
// A turn's tokens count once, on the run and on the item it worked on.
function countTokens(run, item) {
  const turn = getTurn(run.id);
  if (!turn || turn.deepCounted) return;
  turn.deepCounted = true;
  const used = turnTokens(run.id);
  run.usedTokens = (run.usedTokens || 0) + used;
  if (item) item.tokens = (item.tokens || 0) + used;
}

function lastAssistant(id) {
  const turn = getTurn(id);
  if (!turn) return "";
  try {
    const msgs = viewTurn(turn).messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "assistant") return String(msgs[i].text || "");
  } catch {
    // fall through
  }
  return "";
}

function cancelTimer(id) {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

function push(run, head, body, urgent = true) {
  Promise.resolve(notifyFn?.(run, head, body, urgent)).catch(() => {});
}

// ---------- hooks from lib/runner.js ----------

// Every update of the Deep turn's own session: Grok's todo list is kept for the plan and for the card's "todo" hint.
function track(turn, update) {
  const run = runs.get(turn.id);
  if (!run || update?.sessionUpdate !== "plan" || !Array.isArray(update.entries)) return;
  run.entries = update.entries.slice(0, 40).map((entry) => ({ content: clip(typeof entry === "string" ? entry : entry?.content || entry?.title, 400), status: entry?.status || "pending" }));
  const item = run.turnKind === "item" ? run.items[run.turnItem] : null;
  if (item) {
    const mine = run.entries.find((entry) => entry.content && entry.content.toLowerCase().includes(item.text.slice(0, 40).toLowerCase())) || run.entries[run.turnItem];
    if (mine) item.todo = mine.status;
  }
}

// exit_plan_mode in a plan turn: the plan goes into the run; John answers on the Deep card, not on a plan card.
function planReady(turn, plan) {
  const run = runs.get(turn.id);
  if (!run || run.status !== "planning" || run.turnKind !== "plan") return false;
  run.planText = String(plan || "").slice(0, 20000);
  return true;
}
setDeepHooks({ track, planReady });

// ---------- starting, approving, steering ----------

const PLAN_OPTIONS = { deep: "plan", plan: true, ultra: true };

// A message with Deep mode on, and no Deep run going: start one. The first turn only plans.
export async function startDeepRun({ sessionId, cwd, prompt, images, files, title, model, effort, permissionMode, contextWindow, hours, tokens }) {
  const task = String(prompt || "").trim();
  const result = await startTurn({
    sessionId,
    cwd,
    prompt: planPrompt(task || "(see the attached files)"),
    images,
    files,
    title,
    model,
    effort,
    permissionMode,
    contextWindow,
    deep: "plan",
    plan: true,
    ultra: true,
  });
  const turn = getTurn(result.sessionId);
  const run = {
    id: result.sessionId,
    task: task.slice(0, 20000),
    status: "planning",
    turnKind: "plan",
    cwd: turn?.cwd || cwd || "",
    items: [],
    startedAt: Date.now(),
    lastActivity: Date.now(),
    hours: Math.min(Math.max(Number(hours) || 12, 0.1), 48),
    tokens: Math.min(Math.max(Number(tokens) || 40e6, 1e5), 500e6),
    usedTokens: 0,
    skepticTokens: 0,
    resumes: 0,
    fails: 0,
    note: "Planning: read-only until you approve the plan",
  };
  runs.set(run.id, run);
  await save(run);
  return result;
}

// Steering and plan feedback share one path: the message becomes a turn under the run's rules.
// Called as the turn is about to start (POST /api/turns, or the queue draining "Send next").
export function steerOptions(id, prompt) {
  const run = runs.get(id);
  if (!run || !ACTIVE.has(run.status)) return null;
  if (run.status === "awaiting" || run.status === "planning") {
    // Feedback on the plan: another plan turn, read-only, which ends in a new plan for the card.
    run.status = "planning";
    run.turnKind = "plan";
    run.items = [];
    run.planText = "";
    run.note = "Planning again with your message";
    save(run).catch(() => {});
    return { ...PLAN_OPTIONS };
  }
  run.steering = { at: Date.now(), text: clip(prompt || "(files)", 120), state: "replying" };
  run.turnKind = "steer";
  run.note = "Steering with your message, then back to the plan";
  save(run).catch(() => {});
  return { deep: "steer", plan: false, ultra: true };
}

// A message that waited in "Send next" while a plain turn ran, sent with Deep on: it starts the run too, as its plan turn.
function queueOptions(id, item) {
  const run = runs.get(id);
  if (run && ACTIVE.has(run.status)) return steerOptions(id, item.prompt);
  if (!item.opts?.ultra || item.loopId || isLongRun(id)) return null;
  const fresh = {
    id,
    task: String(item.prompt || "").slice(0, 20000),
    status: "planning",
    turnKind: "plan",
    cwd: getTurn(id)?.cwd || "",
    items: [],
    startedAt: Date.now(),
    lastActivity: Date.now(),
    hours: 12,
    tokens: 40e6,
    usedTokens: 0,
    skepticTokens: 0,
    resumes: 0,
    fails: 0,
    note: "Planning: read-only until you approve the plan",
  };
  runs.set(id, fresh);
  save(fresh).catch(() => {});
  return { ...PLAN_OPTIONS };
}

export async function approveDeep(id, edited) {
  const run = runs.get(id);
  if (!run || run.status !== "awaiting") throw Object.assign(new Error("No plan is waiting for approval"), { status: 409 });
  const items = edited !== undefined && edited !== null ? parseItems(edited).map(freshItem) : run.items;
  if (!items.length) throw Object.assign(new Error("The plan has no items"), { status: 400 });
  run.items = items;
  run.status = "running";
  run.startedAt = Date.now();
  run.note = "";
  run.fails = 0;
  run.lastActivity = Date.now();
  await setSessionPrefs(id, { plan: false });
  turnEvents.emit("changed", { id, what: "prefs" });
  await save(run);
  next(run);
  return view(run);
}

export async function pauseDeep(id) {
  const run = runs.get(id);
  if (!run || run.status !== "running") return null;
  run.status = "paused";
  run.note = "Paused by John: the current item finishes, then the run waits";
  await save(run);
  return view(run);
}

export async function resumeDeep(id) {
  const run = runs.get(id);
  if (!run || !["paused", "blocked", "budget"].includes(run.status)) return null;
  const blocked = run.items.find((item) => item.state === "blocked");
  if (blocked) {
    // John has dealt with whatever blocked it: the item gets a fresh set of attempts.
    blocked.state = "pending";
    blocked.attempts = 0;
    blocked.reason = "";
  }
  if (run.status === "budget") {
    run.startedAt = Date.now();
    run.usedTokens = 0;
    run.skepticTokens = 0;
  }
  run.status = "running";
  run.fails = 0;
  run.note = "Resumed by John";
  run.lastActivity = Date.now();
  await save(run);
  next(run);
  return view(run);
}

export async function stopDeep(id, why = "Stopped by John") {
  const run = runs.get(id);
  if (!run || !ACTIVE.has(run.status)) return run ? view(run) : null;
  cancelTimer(id);
  const live = ["plan", "item", "steer"].includes(run.turnKind);
  run.status = "stopped";
  run.note = [why, unfinishedNote(run)].filter(Boolean).join(". ");
  for (const item of run.items) if (["running", "retrying", "escalated"].includes(item.state)) item.state = "unproved";
  run.verifying = false;
  await save(run);
  if (live) cancelTurn(id);
  return view(run);
}

// ---------- the loop ----------

function next(run) {
  if (timers.has(run.id)) return;
  timers.set(
    run.id,
    setTimeout(() => {
      timers.delete(run.id);
      fire(run).catch((error) => {
        console.error("deep", run.id, "step failed", error?.message || "error");
        run.verifying = false;
        if (run.status === "running") next(run);
      });
    }, backoffMs(run.fails)),
  );
}

async function fire(run) {
  if (shuttingDown) return;
  if (run.status !== "running" && run.status !== "planning") return;
  if (budgetExceeded(run)) {
    run.status = "budget";
    run.note = [(Date.now() - run.startedAt) / 3600000 >= run.hours ? "Time budget reached" : "Token budget reached", unfinishedNote(run)].filter(Boolean).join(". ");
    await save(run);
    return push(run, "Deep run stopped at budget", run.note);
  }
  if (isBusy(run.id) || run.verifying || queueFor(run.id).length) return next(run); // a live turn, the final gate or John's queued message goes first
  if (run.turnKind === "steer") run.turnKind = ""; // its start failed; nothing is replying
  if (run.steering?.state === "replying") run.steering.state = "done";
  if (run.status === "planning") {
    run.turnKind = "plan";
    await startTurn({ sessionId: run.id, prompt: planPrompt(run.task), ...PLAN_OPTIONS });
    return save(run);
  }
  const index = openIndex(run);
  if (index < 0) return finishRun(run);
  const item = run.items[index];
  const why = run.resumeWhy;
  const fail = run.lastFail || { missing: [], output: "" };
  let prompt;
  if (why) prompt = continuePrompt(run, index, why);
  else if (item.attempts === 0) prompt = stepPrompt(run, index);
  else if (item.attempts === 1) prompt = retryPrompt(run, index, fail);
  else prompt = escalatePrompt(run, index, fail);
  item.state = attemptState(item.attempts);
  run.turnKind = "item";
  run.turnItem = index;
  try {
    await startTurn({ sessionId: run.id, prompt, deep: "item", plan: false, ultra: true });
  } catch (error) {
    run.turnKind = "";
    run.fails = (run.fails || 0) + 1;
    run.note = "Couldn't start item " + (index + 1) + " (attempt " + run.fails + "): " + (error?.message || "error") + ". Retrying shortly";
    await save(run);
    if (run.status === "running") next(run);
    return;
  }
  run.resumeWhy = "";
  run.lastActivity = Date.now();
  run.note = "";
  await save(run);
}

export function startDeepSupervisor(notify) {
  notifyFn = notify;
  addQueueTurnOptions(queueOptions);
  addQueueBusyCheck((id) => isDeepVerifying(id));
  turnEvents.on("finished", async (event) => {
    const run = runs.get(event.id);
    try {
      await onFinished(event);
    } catch (error) {
      console.error("deep", event.id, "finished handler failed", error?.message || "error");
      if (run) {
        run.verifying = false;
        if (run.status === "running") next(run);
      }
    }
  });
  startWatchdog();
}

async function onFinished({ id, stopReason, deep }) {
  const run = runs.get(id);
  if (!run || shuttingDown || !deep) return;
  const kind = run.turnKind;
  if (!["plan", "item", "steer"].includes(kind)) return;
  run.turnKind = "";
  run.lastActivity = Date.now();
  if (kind === "steer") {
    countTokens(run, null);
    if (run.steering?.state === "replying") run.steering.state = "done";
    run.note = run.status === "running" ? "Steering done; back to the plan" : run.note;
    await save(run);
    if (run.status === "running") next(run);
    return;
  }
  if (kind === "plan") return planFinished(run, stopReason);
  return itemFinished(run, stopReason);
}

async function planFinished(run, stopReason) {
  countTokens(run, null);
  if (run.status === "stopped") return save(run);
  const text = lastAssistant(run.id);
  const items = bestPlan(parseItems(run.entries || []), parsePlanText(run.planText), parsePlanText(text));
  run.items = items.map(freshItem);
  run.status = "awaiting";
  const marked = items.filter(hasMark).length;
  if (!items.length) {
    run.note = stopReason === "error" ? "Grok stopped before it returned a plan. Send a message to ask again, or stop." : "Grok did not return a todo list. Send a message to ask for one, or stop.";
    push(run, "Deep plan needs you", run.note);
  } else {
    run.note = items.length + " item" + (items.length === 1 ? "" : "s") + (marked < items.length ? ", " + (items.length - marked) + " without a check" : "") + ". Approve the plan to start; Grok Deck then runs each check itself";
    push(run, "Deep plan ready", run.note);
  }
  run.entries = [];
  await save(run);
}

async function itemFinished(run, stopReason) {
  const index = run.turnItem;
  const item = run.items[index];
  countTokens(run, item);
  if (!item || run.status === "stopped") return save(run);
  const turn = getTurn(run.id);
  const steerNext = stopReason === "cancelled" && queueFor(run.id).some((entry) => entry.now);
  // Interrupted, not judged: a crash, a cut-off, a stall restart, or Send now. The same item resumes, attempt uncounted.
  if (stopReason !== "end_turn") {
    if (steerNext) {
      run.resumeWhy = "John sent a message that stopped it";
      run.note = "Stopped the current item for your message";
      await save(run);
      return;
    }
    if (stopReason === "cancelled") {
      // Stop in the composer: John wants it to stop, so the run waits for him instead of starting the item again.
      run.status = "paused";
      run.resumeWhy = "you stopped it";
      run.note = "You stopped the current item. Resume continues it";
      await save(run);
      return;
    }
    run.fails = (run.fails || 0) + 1;
    run.resumes = (run.resumes || 0) + 1;
    const reason = stopReason === "cancelled" ? "it was stopped" : stopReason === "error" ? "Grok exited with an error" : "it stopped with " + stopReason;
    if (run.fails >= MAX_FAILS) return block(run, item, "Grok was interrupted " + run.fails + " times in a row on this item (" + reason + ")");
    run.resumeWhy = reason;
    run.note = "Item " + (index + 1) + " was interrupted (" + reason + "); resuming it";
    await save(run);
    if (run.status === "running") next(run);
    return;
  }
  run.fails = 0;
  if (!run.cwd) run.cwd = (await getMeta()).sessions?.[run.id]?.cwd || "";
  if (!run.cwd) return block(run, item, "Grok Deck does not know this session's working folder, so it cannot run the check");
  const claim = itemStatus(lastAssistant(run.id));
  const verdict = judgeItem({ item, seq: turn?.proof?.seq, claim });
  let missing = verdict.missing || [];
  let output = "";
  // Grok's own run of the check failed: Grok Deck runs it too, so the retry carries the exact output.
  if (verdict.state === "missing" && item.check) {
    const own = proofFromSeq(turn?.proof?.seq, item.check).named;
    if (own && own.code !== 0) output = (await sh(item.check, run.cwd, CHECK_MS)).out;
  }
  if (verdict.state === "cancel") {
    item.state = "cancelled";
    item.reason = verdict.reason;
  } else if (verdict.state === "blocked") {
    return block(run, item, verdict.reason);
  } else if (verdict.state === "ok") {
    const proof = { ...verdict.proof, at: Date.now() };
    if (item.check) {
      // Both runs have to pass: Grok's own (judged above) and Grok Deck's, here, in the working folder.
      const rerun = await sh(item.check, run.cwd, CHECK_MS);
      proof.output = tail(rerun.out);
      proof.summary = checkSummary(rerun.out, rerun.code);
      proof.rerun = true;
      if (rerun.code !== 0) {
        missing = ["Grok Deck reran `" + item.check + "` and it exited " + rerun.code + (rerun.code === 124 ? " (timed out)" : "")];
        output = rerun.out;
      } else {
        item.state = "proved";
        item.proof = proof;
        item.reason = "";
        item.output = "";
      }
    } else {
      proof.summary = proof.reason || "ran after the last edit";
      item.state = "proved";
      item.proof = proof;
      item.reason = "";
    }
  }
  if (item.state !== "proved" && item.state !== "cancelled") {
    item.attempts += 1;
    item.state = "unproved";
    item.reason = clip(missing.join("; "), 400);
    item.output = tail(output, 3000);
    run.lastFail = { missing, output: tail(output, 2500) };
    if (afterFailure(item.attempts) === "blocked") {
      const exact = missing.join("; ") + (output ? "\n" + tail(output, 600) : "");
      item.attempts = MAX_ATTEMPTS;
      return block(run, item, exact);
    }
    run.note = "Item " + (index + 1) + " is not proved yet: " + clip(missing.join("; "), 160) + ". " + (item.attempts === 1 ? "Sending it back once" : "Escalating once");
  } else {
    run.lastFail = null;
    run.note = "";
  }
  await save(run);
  if (run.status === "running") next(run);
}

async function block(run, item, reason) {
  item.state = "blocked";
  item.reason = clip(reason, 1200);
  run.status = "blocked";
  run.note = "Blocked on item " + (run.items.indexOf(item) + 1) + ": " + clip(reason, 200);
  await save(run);
  push(run, "Deep run needs you", run.note);
}

// Every item is proved or cancelled: rerun every proved check once more (a later item may have broken an earlier one),
// then the skeptical review over the whole diff, then the verdict.
async function finishRun(run) {
  run.verifying = true;
  run.note = "Every item is proved; rerunning each check once more";
  await save(run);
  let review = null;
  try {
    const regressed = [];
    const seen = new Map();
    for (const [i, item] of run.items.entries()) {
      if (item.state !== "proved" || !item.check) continue;
      if (!seen.has(item.check)) seen.set(item.check, await sh(item.check, run.cwd, CHECK_MS));
      const again = seen.get(item.check);
      if (again.code !== 0) regressed.push({ i, out: again.out, code: again.code });
    }
    if (regressed.length) {
      if (run.reopened) {
        for (const r of regressed) {
          const item = run.items[r.i];
          item.state = "blocked";
          item.reason = clip("Broke again after later work: exit " + r.code + " " + tail(r.out, 300), 600);
        }
        run.status = "blocked";
        run.note = "Blocked: " + regressed.map((r) => "item " + (r.i + 1)).join(" and ") + " broke after later work and still fails";
        run.verifying = false;
        await save(run);
        return push(run, "Deep run needs you", run.note);
      }
      run.reopened = true;
      for (const r of regressed) {
        const item = run.items[r.i];
        item.state = "unproved";
        item.attempts = 1;
        item.proof = null;
        item.output = tail(r.out, 3000);
        item.reason = "Broke after later work: exit " + r.code;
        run.lastFail = { missing: ["`" + item.check + "` passed when you proved this item but fails now, after later items. Find what broke it"], output: tail(r.out, 2500) };
      }
      run.note = regressed.map((r) => "item " + (r.i + 1)).join(" and ") + " broke after later work; sending back once";
      run.verifying = false;
      await save(run);
      return next(run);
    }
    run.note = "Every check passes again; the skeptic is reviewing the diff";
    run.review = { state: "running", note: "" };
    await save(run);
    const goal = "Deep run task: " + run.task + "\n\nItems, each proved by its check:\n" + run.items.map((item, i) => (i + 1) + ". " + item.text + " [" + item.state + "]" + (item.check ? " check: " + item.check : "") + (item.reason ? " (" + item.reason + ")" : "")).join("\n");
    try {
      review = await reviewForLongRun({ id: run.id, skepticRounds: 0 }, goal, run.cwd);
    } catch (error) {
      review = { ok: false, requeue: true, summary: "review unavailable: " + (error?.message || "error"), tokens: 0 };
    }
  } finally {
    run.verifying = false;
  }
  if (run.status === "stopped") return save(run);
  run.skepticTokens = (run.skepticTokens || 0) + (review.tokens || 0);
  run.lastActivity = Date.now();
  if (review.skip) {
    run.review = { state: "off", note: "" };
    run.status = "done";
    run.note = doneNote(run, "review off");
  } else if (review.requeue) {
    run.review = { state: "unavailable", note: clip(review.summary, 300) };
    run.status = "done";
    run.note = doneNote(run, "review did not finish: " + clip(review.summary, 120));
  } else if (review.ok) {
    run.review = { state: "passed", note: clip(review.summary, 300) };
    run.status = "done";
    run.note = doneNote(run, "review passed");
  } else {
    run.review = { state: "issues", note: clip(review.summary, 500) };
    run.status = "unfinished";
    run.note = "Unfinished: the review found issues. " + clip(review.summary, 300);
  }
  await save(run);
  push(run, run.status === "done" ? "Deep run done" : "Deep run needs you", run.note, run.status !== "done");
}

function startWatchdog() {
  // Resume runs that have no live turn (a service restart), and restart a stalled turn.
  setInterval(async () => {
    if (shuttingDown) return;
    for (const run of runs.values()) {
      if (run.status !== "running" && run.status !== "planning") continue;
      const turn = getTurn(run.id);
      const live = !!(turn && !turn.done);
      if (live) {
        if (isStalled({ ...turn, longRun: false, deep: "" })) killStalled(run.id);
        continue;
      }
      if (isBusy(run.id) || run.verifying || timers.has(run.id)) continue;
      run.resumes = (run.resumes || 0) + 1;
      run.note = "Watchdog resumed the run";
      save(run).catch(() => {});
      next(run);
    }
  }, WATCHDOG_MS).unref();
}

export async function loadDeepRuns() {
  try {
    const saved = JSON.parse(await fs.readFile(file(), "utf8"));
    for (const [id, run] of Object.entries(saved.runs || {})) {
      if (!run || typeof run !== "object" || !Array.isArray(run.items)) continue;
      run.id = id;
      run.turnKind = ""; // a turn from the previous process is gone; the watchdog resumes the open item
      for (const item of run.items) if (["running", "retrying", "escalated"].includes(item.state)) run.resumeWhy = "the Grok Deck service restarted";
      runs.set(id, run);
    }
  } catch {
    // none yet, or a torn file
  }
}

export async function flushDeepRuns() {
  await writing;
  await persist();
}
