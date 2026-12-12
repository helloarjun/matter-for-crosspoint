import { readerOrigin, syncShelf } from "./sync.mjs";

const field = id => document.getElementById(id);
const submit = field("submit");
const tokenInput = field("token");
const status = field("status");
const results = field("results");
window.addEventListener("pagehide", () => {
  tokenInput.value = "";
  field("cancel").click();
});

function choose(rows, count) {
  const preview = field("preview");
  const stories = field("stories");
  const send = field("send");
  const cleanup = field("cleanup").checked;
  const selected = new Set();
  function update() {
    send.disabled = !selected.size && !cleanup;
    send.textContent = !selected.size && !cleanup ? "Select articles to send" : selected.size ? "Send " + selected.size + " to reader" + (cleanup ? " and clean up" : "") : "Clean up archived books";
  }
  if (!rows.length && !cleanup) return new Set();
  stories.replaceChildren();
  for (const [index, row] of rows.entries()) {
    const label = document.createElement("label");
    label.className = "choice story";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = index < count;
    if (box.checked) selected.add(row.id);
    box.onchange = () => {
      if (box.checked) selected.add(row.id);
      else selected.delete(row.id);
      update();
    };
    label.append(box, row.title || row.site_name || "Untitled article");
    if (row.minutes) {
      const time = document.createElement("small");
      time.textContent = row.minutes + " min";
      label.append(time);
    }
    stories.append(label);
  }
  update();
  status.textContent = rows.length ? "Showing up to 30 new articles." : "No new articles. You can still clean up archived books.";
  preview.hidden = false;
  preview.querySelector("input, button:enabled")?.focus();
  return new Promise(resolve => {
    function finish(value) {
      clearTimeout(timer);
      preview.hidden = true;
      stories.replaceChildren();
      send.onclick = field("cancel").onclick = null;
      resolve(value);
    }
    const timer = setTimeout(() => finish(null), 5 * 60 * 1000);
    field("cancel").onclick = () => finish(null);
    send.onclick = () => finish(selected);
  });
}

field("sync").addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const form = event.currentTarget;
  for (const control of form.elements) control.disabled = true;
  results.replaceChildren();
  const token = tokenInput.value.trim();
  tokenInput.value = "";
  try {
    const address = readerOrigin(field("address").value);
    if (!/^mat_\S+$/.test(token)) throw new Error("Enter the API token from your Matter settings.");
    // Keep the permission request inside the user's click. Only this reader origin is requested.
    const allowed = await chrome.permissions.request({ origins: [address + "/*"] });
    if (!allowed) throw new Error("Allow access to the reader address, then enter your token and try again.");
    status.textContent = "Checking the reader and your Matter shelf…";
    let canceled = false;
    let moved = 0;
    const { saved, existing, skipped } = await syncShelf({
      address, token, shelf: field("shelf").value, count: Number(field("count").value),
      unread: field("unread").checked, cleanup: field("cleanup").checked, images: field("images").checked,
      async choose(rows, count) {
        const selected = await choose(rows, count);
        canceled = !selected;
        if (!canceled) status.textContent = "Syncing. Keep File Transfer open.";
        return selected;
      },
      onProgress({ phase, title, position, total }) {
        status.textContent = `${position} of ${total} · ${phase} “${title}”`;
      },
      onItem(outcome, title) {
        if (outcome === "Moved to Archived") moved++;
        const item = document.createElement("li");
        item.textContent = title + " — " + outcome;
        results.append(item);
      }
    });
    if (canceled) {
      status.textContent = "Preview closed. Enter your token to start again.";
      return;
    }
    const summary = saved + " saved, " + existing + " already on the reader, " + skipped + " skipped.";
    const result = moved ? summary + " " + moved + " archived." :
      saved + existing + skipped ? summary : "No new articles matched your selection.";
    status.textContent = result + (saved || existing
      ? " Exit File Transfer, then open Browse Files → Matter."
      : " Exit File Transfer when you’re done.");
  } catch (error) {
    status.textContent = error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException
      ? "Sync stopped. Check your internet connection and the reader address, then reopen File Transfer and retry."
      : error.message;
  } finally {
    for (const control of form.elements) control.disabled = false;
  }
});
