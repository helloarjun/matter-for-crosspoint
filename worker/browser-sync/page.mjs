import { readerOrigin, syncShelf } from "./sync.mjs";

const field = id => document.getElementById(id);
const submit = field("submit");
const tokenInput = field("token");
const status = field("status");
const results = field("results");
window.addEventListener("pagehide", () => { tokenInput.value = ""; });

field("sync").addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  results.replaceChildren();
  const token = tokenInput.value.trim();
  tokenInput.value = "";
  try {
    const address = readerOrigin(field("address").value);
    if (!/^mat_\S+$/.test(token)) throw new Error("Enter the API token from your Matter settings.");
    // Keep the permission request inside the user's click. Only this reader origin is requested.
    const allowed = await chrome.permissions.request({ origins: [address + "/*"] });
    if (!allowed) throw new Error("Allow access to the reader address, then enter your token and try again.");
    status.textContent = "Syncing. Keep this tab and File Transfer open.";
    const { saved, existing, skipped } = await syncShelf({
      address, token, shelf: field("shelf").value, count: Number(field("count").value),
      onProgress({ phase, title, position, total }) {
        status.textContent = `${position} of ${total} · ${phase} “${title}”`;
      },
      onItem(outcome, title) {
        const item = document.createElement("li");
        item.textContent = title + " — " + outcome;
        results.append(item);
      }
    });
    const summary = saved + " saved, " + existing + " already on the reader, " + skipped + " skipped.";
    const result = saved + existing + skipped ? summary : "This shelf is empty.";
    status.textContent = result + (saved || existing
      ? " Exit File Transfer, then open Browse Files → Matter."
      : " Exit File Transfer when you’re done.");
  } catch (error) {
    status.textContent = error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException
      ? "Sync stopped. Check your internet connection and the reader address, then reopen File Transfer and retry."
      : error.message;
  } finally {
    submit.disabled = false;
  }
});
