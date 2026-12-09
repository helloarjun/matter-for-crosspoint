// The Matter API token stays on the chosen host. Only its read-only pairing key goes on the SD card.
CrossPoint.registerPlugin((container, api) => {
  const title = document.createElement("h2");
  title.textContent = "Matter";
  const current = document.createElement("p");
  current.textContent = "";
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
  status.textContent = "Paste the pairing code from your Mac companion or Worker setup.";
  form.append(label, submit);
  container.append(title, current, form, status);

  const dir = api.dir.replace(/\/$/, "");
  const configPath = dir + "/config.json";
  const serverPath = dir + "/server.json";
  function showServer(server) {
    if (typeof server === "string" && server.startsWith("https://")) {
      current.textContent = "Paired with " + server;
    }
  }
  // Read only non-secret server.json so reader_key in config.json is never fetched over HTTP.
  if (typeof fetch === "function") {
    fetch("/download?path=" + encodeURIComponent(serverPath))
      .then(r => (r && r.ok ? r.json() : null))
      .then(info => info && showServer(info.server))
      .catch(() => {});
  }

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
    submit.disabled = true;
    status.textContent = "Checking the connection.";
    try {
      const reply = await api.relay("GET", server + "/pair", {Authorization: "Bearer " + key}, "");
      if (reply.status !== 200 || JSON.parse(reply.body).service !== "matter-crosspoint") {
        throw new Error("pair");
      }
    } catch {
      status.textContent = match[2] ? "Could not pair. Open the companion on the same Wi-Fi and copy its current code." : "Could not pair. Check the Worker address and secrets, then copy its pairing code again.";
      submit.disabled = false;
      return;
    }
    try {
      const config = JSON.stringify({server, reader_key: key});
      await api.writeFile(configPath, btoa(config));
      try {
        await api.writeFile(serverPath, btoa(JSON.stringify({server})));
      } catch {}
      input.value = "";
      showServer(server);
      status.textContent = "Paired. Exit File Transfer and open Home → Plugins → Matter on the reader.";
    } catch {
      status.textContent = "Could not save pairing. Check the reader’s SD card, then try again.";
    } finally {
      submit.disabled = false;
    }
  });
});
