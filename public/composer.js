// Pure label/mode for the single composer action button.
// Idle → Send. Running + empty → Stop. Running + text/images → Send now.
// "Send next" (queue) is not a button label; it lives on form submit / desktop Enter.
export function composerAction({ running = false, chat = false, hasContent = false } = {}) {
  if (!chat || !running) return { label: "Send", mode: "send" };
  if (!hasContent) return { label: "Stop", mode: "stop" };
  return { label: "Send now", mode: "now" };
}

export function hasComposerContent(text, imageCount = 0) {
  return !!(String(text || "").trim() || imageCount > 0);
}

// Merge a held draft back after a failed send, keeping anything typed while the send was in
// flight: the held text goes first, the newer text after it, and attachments are the union
// (the current ones, then any held ones not already there), de-duplicated by the caller's identity.
export function mergeDraft(held, current, sameItem = (a, b) => a === b) {
  const heldText = String(held?.text || "");
  const currentText = String(current?.text || "");
  const text = !currentText ? heldText : !heldText ? currentText : heldText.replace(/\s+$/, "") + "\n" + currentText;
  const merge = (a, b) => {
    const out = [...(a || [])];
    for (const item of b || []) if (!out.some((x) => sameItem(x, item))) out.push(item);
    return out;
  };
  return { text, images: merge(current?.images, held?.images), files: merge(current?.files, held?.files) };
}
// Whether a click is the paired click for a Send pointerdown that already acted. The paired
// click is swallowed however long the press was; only a click with no pending pointerdown acts.
// A keyboard or programmatic click (detail 0) is never the paired one: a press dragged off Send
// leaves the flag set, and the next Enter or Space on the button must still act.
export function swallowPairedClick(state, detail = 1) {
  if (!state?.sendTapPending) return false;
  state.sendTapPending = false;
  return detail !== 0;
}
