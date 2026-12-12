// The Matter API token stays on the chosen host. Only its read-only pairing key goes on the SD card.
CrossPoint.registerPlugin((container, api) => {
  const title = document.createElement("h2");
  title.textContent = "Matter";
  const current = document.createElement("p");
  current.textContent = "";
  const guide = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Choose a connection";
  guide.appendChild(summary);
  for (const help of [
    "Home Wi-Fi · Start Local Companion on your computer and paste its pairing code below.",
    "Away from home · Run Cloudflare Worker setup and use its pairing code.",
    "Occasional transfers · Open Browser Sync in Chrome to send articles without pairing."
  ]) {
    const option = document.createElement("div");
    option.textContent = help;
    guide.appendChild(option);
  }
  guide.open = true;
  const disconnect = document.createElement("button");
  disconnect.type = "button";
  disconnect.textContent = "Disconnect reader";
  disconnect.hidden = true;
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.textContent = "Pairing Code ";
  const input = document.createElement("input");
  input.type = "password";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.required = true;
  label.appendChild(input);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = "Pair Reader";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = "Use the full code from your companion or Worker. Keep your Matter token on your computer.";
  form.append(label, submit);
  container.append(title, current, guide, form, status, disconnect);

  const dir = api.dir.replace(/\/$/, "");
  const configPath = dir + "/config.json";
  const serverPath = dir + "/server.json";
  let changed = false;
  function showServer(server) {
    if (typeof server === "string" && server.startsWith("https://")) {
      current.textContent = "Paired with " + server;
      disconnect.hidden = false;
      guide.open = false;
      submit.textContent = "Replace pairing";
    }
  }
  // Read only non-secret server.json so reader_key in config.json is never fetched over HTTP.
  if (typeof fetch === "function") {
    fetch("/download?path=" + encodeURIComponent(serverPath))
      .then(r => (r && r.ok ? r.json() : null))
      .then(info => !changed && info && showServer(info.server))
      .catch(() => {});
  }

  disconnect.addEventListener("click", async () => {
    if (submit.disabled || !confirm("Disconnect Matter on this reader? You’ll need a pairing code to reconnect. Downloaded books stay on the reader.")) return;
    submit.disabled = disconnect.disabled = true;
    try {
      // Clear the private credential first. Never request it over File Transfer.
      await api.writeFile(configPath, btoa("{}"));
      changed = true;
      input.value = "";
      current.textContent = "";
      guide.open = true;
      submit.textContent = "Pair Reader";
      disconnect.hidden = true;
      status.textContent = "Disconnected.";
      try {
        await api.writeFile(serverPath, btoa("{}"));
      } catch {
        status.textContent = "Disconnected. The previous address may still appear until you pair again.";
      }
    } catch {
      status.textContent = "Could not disconnect. Check the SD card and try again.";
    } finally {
      submit.disabled = disconnect.disabled = false;
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const code = input.value.trim();
    const match = /^(https:\/\/(?:([0-9.]+):8484|([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63})))#([A-Za-z0-9_-]{43})$/.exec(code);
    function privateAddress(host) {
      const octets = host.split(".").map(Number);
      return octets.length === 4 && octets.join(".") === host && octets.every(o => o <= 255) &&
        (octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
         (octets[0] === 192 && octets[1] === 168));
    }
    const invalidDomain = match && match[3] && match[3].includes(".workers.dev.");
    if (!match || (match[2] && !privateAddress(match[2])) || invalidDomain) {
      status.textContent = "Copy the full pairing code from your setup, including the part after #.";
      return;
    }
    const server = match[1];
    const key = match[4];
    submit.disabled = disconnect.disabled = true;
    status.textContent = "Checking the connection.";
    try {
      const reply = await api.relay("GET", server + "/pair", {Authorization: "Bearer " + key}, "");
      const problems = {
        401: "Could not pair. Copy a fresh pairing code from your companion or Worker.",
        403: "Check your Matter Pro subscription and update the API token on your host.",
        429: "Matter is busy. Wait a minute and retry.",
        502: "Your host could not reach Matter. Check its internet connection and retry.",
        503: "Finish adding the Matter token and reader key in your Worker settings."
      };
      if (problems[reply.status]) {
        status.textContent = problems[reply.status];
        submit.disabled = disconnect.disabled = false;
        return;
      }
      if (reply.status !== 200 || JSON.parse(reply.body).service !== "matter-crosspoint") {
        throw new Error("pair");
      }
    } catch {
      status.textContent = match[2] ? "Could not pair. Open the companion on the same Wi-Fi and copy its current code." : "Could not reach your Worker. Check Wi-Fi and the Worker address, then retry.";
      submit.disabled = disconnect.disabled = false;
      return;
    }
    try {
      const config = JSON.stringify({server, reader_key: key});
      await api.writeFile(configPath, btoa(config));
      try {
        await api.writeFile(serverPath, btoa(JSON.stringify({server})));
      } catch {}
      input.value = "";
      changed = true;
      showServer(server);
      status.textContent = "Paired. Exit File Transfer and open Home → Plugins → Matter on the reader.";
    } catch {
      status.textContent = "Could not save pairing. Check the reader’s SD card, then try again.";
    } finally {
      submit.disabled = disconnect.disabled = false;
    }
  });
});
