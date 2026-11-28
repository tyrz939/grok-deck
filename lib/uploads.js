// Files the user attaches to a message. Each upload goes into the content-addressed media store (so the chat can
// show it as an embed card for good) and, when the message is sent, a copy goes into the session's working folder
// under .grok-deck/uploads/ so the agent can open it. The prompt names the copy and carries the file's text where
// that is sensible: text and code as they are, PDF through pdftotext, Office files through a small extractor.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { embedKind, LIMIT_BYTES, MEDIA_PREFIX } from "../public/markdown.js";
import { putStream, statMedia } from "./media.js";
import { zipEntries, zipRead } from "./zip.js";

export const MAX_UPLOAD = LIMIT_BYTES; // 1 GB
export const MAX_FILES = 8;
const TEXT_PER_FILE = 20000; // characters of one file's text in the prompt
const TEXT_TOTAL = 60000; // characters of all attached text in one prompt
export const TAG = "deck-attachments";

function bad(status, message) {
  return Object.assign(new Error(message), { status });
}

export function sizeLabel(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 * 1024 ? 0 : 1).replace(/\.0$/, "") + " GB";
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1) + " MB";
  if (n >= 1024) return Math.round(n / 1024) + " KB";
  return n + " B";
}

export function cleanFileName(raw) {
  const base = String(raw || "").split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, "_").replace(/^\.+/, "").trim();
  return (base || "file").slice(-120);
}

const extOf = (name) => ((/\.([A-Za-z0-9]{1,8})$/.exec(name) || [])[1] || "bin").toLowerCase();

// Called with the body of an upload: a Buffer, or a stream (the request itself) that goes to disk as it arrives.
export async function saveUpload(body, rawName, declared = 0) {
  const name = cleanFileName(rawName);
  const over = (size) => bad(413, name + " is " + (size > MAX_UPLOAD ? sizeLabel(size) + ", over" : "over") + " the " + sizeLabel(MAX_UPLOAD) + " limit.");
  const source = Buffer.isBuffer(body) ? [body] : body;
  const size = Buffer.isBuffer(body) ? body.length : declared;
  if (size > MAX_UPLOAD) throw over(size);
  if (Buffer.isBuffer(body) && !body.length) throw bad(400, name + " is empty.");
  const ext = extOf(name);
  let stored;
  try {
    stored = await putStream(source, ext, { size, limit: MAX_UPLOAD });
  } catch (error) {
    if (error.status === 413) throw over(Buffer.isBuffer(body) ? body.length : 0);
    throw error;
  }
  if (!stored.size) throw bad(400, name + " is empty.");
  if (!stored.name) throw bad(507, "The media store is full.");
  return { id: stored.name, name, size: stored.size, kind: embedKind(ext), url: MEDIA_PREFIX + stored.name + "?n=" + encodeURIComponent(name) };
}

// --- text out of a file -------------------------------------------------------------------------------------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function xmlText(xml) {
  return xml
    .replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>|<\/w:p>|<\/a:p>|<\/si>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function officeText(buffer, ext) {
  const entries = zipEntries(buffer);
  const read = (entry) => zipRead(buffer, entry)?.toString("utf8") || "";
  if (ext === "docx") {
    const doc = entries.find((e) => e.name === "word/document.xml");
    return doc ? xmlText(read(doc)) : "";
  }
  if (ext === "pptx") {
    const slides = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name)).sort((a, b) => parseInt(a.name.replace(/\D/g, ""), 10) - parseInt(b.name.replace(/\D/g, ""), 10));
    return slides.map((e, i) => "Slide " + (i + 1) + ":\n" + xmlText(read(e))).join("\n\n");
  }
  if (ext === "xlsx") {
    const strings = entries.find((e) => e.name === "xl/sharedStrings.xml");
    return strings ? xmlText(read(strings)) : "";
  }
  return "";
}

function pdfText(file) {
  return new Promise((resolve) => {
    execFile("pdftotext", ["-layout", "-nopgbrk", "-q", file, "-"], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
}

const OFFICE_MAX = 64 * 1024 * 1024; // an Office file is unzipped in memory, so a bigger one gives no text

// The text of a file as far as it can be read: "" when there is none to give (a picture, a zip, a PDF with no text).
// Only as much of the file as the text needs is read, so a video of a gigabyte costs nothing here.
export async function textOfFile(file, ext, size) {
  const kind = embedKind(ext);
  if (kind === "code" || kind === "markdown") {
    const handle = await fs.open(file, "r");
    try {
      const head = Buffer.alloc(Math.min(size, TEXT_PER_FILE * 4));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const text = head.subarray(0, bytesRead);
      return text.includes(0) ? "" : text.toString("utf8");
    } finally {
      await handle.close();
    }
  }
  if (kind === "pdf") return pdfText(file);
  if (["docx", "pptx", "xlsx"].includes(ext) && size <= OFFICE_MAX) return officeText(await fs.readFile(file), ext);
  return "";
}

async function sha256Of(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fsSync.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// --- into the working folder, and into the prompt -------------------------------------------------------------

const KIND_LABEL = { image: "image", video: "video", audio: "audio", pdf: "PDF", markdown: "Markdown", code: "text", file: "file" };

// The files of a request, checked for shape only: [{ id, name }] as the upload endpoint gave them.
export function cleanFileRefs(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw bad(400, "Files must be a list");
  if (input.length > MAX_FILES) throw bad(400, "Attach up to " + MAX_FILES + " files.");
  return input.map((f) => {
    const id = String(f?.id || "");
    if (!/^[0-9a-f]{64}\.[a-z0-9]{1,8}$/.test(id)) throw bad(400, "Unknown file");
    return { id, name: cleanFileName(f?.name) };
  });
}

// files: [{ id, name }] as the upload endpoint gave them. Returns what was saved and the block for the prompt.
export async function attachFiles(files, cwd) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return { files: [], block: "" };
  if (list.length > MAX_FILES) throw bad(400, "Attach up to " + MAX_FILES + " files.");
  const folder = path.join(cwd, ".grok-deck", "uploads");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(cwd, ".grok-deck", ".gitignore"), "*\n").catch(() => {}); // uploads never end up in the project's git
  const saved = [];
  const parts = [];
  let budget = TEXT_TOTAL;
  for (const item of list) {
    const id = String(item?.id || "");
    const stored = await statMedia(id);
    if (!stored) throw bad(400, cleanFileName(item?.name) + " is no longer available. Attach it again.");
    const name = cleanFileName(item.name);
    const ext = extOf(name);
    // The store name is the file's sha256, so a copy already in the folder is the same file when its hash matches.
    const sha = id.slice(0, 64);
    const same = async (file) => {
      const stat = await fs.stat(file).catch(() => null);
      return stat ? stat.size === stored.size && (await sha256Of(file)) === sha : null;
    };
    let target = path.join(folder, name);
    let match = await same(target);
    if (match === false) {
      target = path.join(folder, name.replace(/(\.[A-Za-z0-9]{1,8})?$/, (m) => "-" + sha.slice(0, 8) + m));
      match = await same(target);
    }
    if (!match) await fs.copyFile(stored.file, target, fsSync.constants.COPYFILE_FICLONE);
    saved.push({ name, id, size: stored.size, path: target });
    const kind = embedKind(ext);
    let line = "- " + target + " (" + (KIND_LABEL[kind] || "file") + ", " + sizeLabel(stored.size) + ")";
    let text = budget > 0 ? (await textOfFile(target, ext, stored.size)).replace(new RegExp("</" + TAG + ">", "gi"), "").trim() : "";
    if (text) {
      const cut = text.length > Math.min(TEXT_PER_FILE, budget);
      text = text.slice(0, Math.min(TEXT_PER_FILE, budget));
      budget -= text.length;
      line += "\nText of " + name + (cut ? " (the first part; read the file for the rest)" : "") + ":\n" + text;
    }
    parts.push(line);
  }
  const header = JSON.stringify(saved.map(({ name, id, size }) => ({ name, id, size })));
  const block = "<" + TAG + ">\n" + header + "\nAttached files, saved in the working folder:\n" + parts.join("\n\n") + "\n</" + TAG + ">";
  return { files: saved.map(({ name, id, size }) => ({ name, id, size })), block };
}

// A user message as it comes back from the session's history: the block is machinery, and the files in it become
// the message's attachments. Found by the tag, never by wording.
export function extractAttachments(text) {
  const raw = String(text || "");
  const open = raw.indexOf("<" + TAG + ">\n");
  if (open < 0) return { files: [], text: raw };
  const close = raw.indexOf("</" + TAG + ">", open);
  const inner = raw.slice(open + TAG.length + 3, close < 0 ? raw.length : close);
  let files = [];
  try {
    const parsed = JSON.parse(inner.split("\n", 1)[0]);
    if (Array.isArray(parsed)) files = parsed.filter((f) => f && typeof f.id === "string" && typeof f.name === "string").map((f) => ({ id: f.id, name: f.name, size: Number(f.size) || 0 }));
  } catch { /* a block we did not write: leave the text alone */ return { files: [], text: raw }; }
  const rest = (raw.slice(0, open) + (close < 0 ? "" : raw.slice(close + TAG.length + 3))).trim();
  return { files, text: rest };
}
