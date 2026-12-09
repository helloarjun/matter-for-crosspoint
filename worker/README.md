# Matter on Cloudflare

Fetch articles on your X3 anywhere it has trusted Wi-Fi. After setup you can close your Mac. Each reader owner deploys a Worker in their own Cloudflare account and uses their own Matter Pro token.

## Set up once

1. Unzip the **cloudflare** download. Use a computer with Python 3.9 or newer and a current Node.js LTS installation. Setup uses the Cloudflare CLI and downloads the pinned version through npx if needed.
2. On Mac, double-click **Set Up Cloudflare.command**. On Windows, run `py -3 setup.py` from the extracted folder. On Linux use `python3 setup.py`. Choose **Set Up Cloudflare** and sign in to your own Cloudflare account when prompted. Choose Workers Free for personal use.
3. Paste your existing Matter API token at the hidden terminal prompt. Setup finds the production address after deployment. If it asks for the address, copy it from your Worker’s **Settings → Domains & Routes**. Setup verifies that the Worker can read your Matter account before preparing the reader. Rerunning setup for the same Matter account recovers the same pairing key on this computer. [Matter settings](https://web.getmatter.com/settings)
4. **Pair over Wi-Fi.** Wait until setup asks for the reader address. On trusted home Wi-Fi, open **Home → File Transfer → Join Network** on the X3. Type the address shown by the reader into setup. It installs or updates the plugin, switches the reader to your Worker, and verifies the saved files. Exit File Transfer as soon as setup says **Paired over Wi-Fi**. Restart the reader if the new plugin does not appear.
5. **Pair by SD card.** For this option, press Return at the reader-address prompt. Copy the prepared **Card Setup/matter** folder into `/plugins` on the card, eject it, reinsert it, and restart the reader. This keeps the pairing code out of the reader’s HTTP File Transfer page.
6. Enable **Settings → Connectivity → Plugins**. Close your Mac. On the X3, select **Home → Plugins → Matter → Starred**. Pick an article and choose **Fetch**. Once it finishes, press Back all the way to **Home** and open the article in your library.

If your first deployment stops, check whether your account has a workers.dev subdomain in Workers & Pages and register one if needed. Keep the reader out of File Transfer while you fix the setup. If Cloudflare shows several accounts, select the one you intend to host the Worker in. An HTTPS 401 or 403 from Matter means you should check your token and Pro access. If your Worker address fails verification, copy the production address for the Worker name printed by setup and run it again.

## Cost and storage

Workers Free includes 100,000 requests per day per account and 10 ms of CPU per invocation. A single reader browsing and downloading a few articles is unlikely to approach the request allowance. Long or complex articles can exceed the CPU limit. The local companion is available for those articles. This Worker uses no paid bindings, databases, scheduled jobs, or permanent article storage. Your existing Matter Pro subscription is separate. [Cloudflare pricing](https://developers.cloudflare.com/workers/platform/pricing/)

Cloudflare stores the Matter token and a separate random read-only reader key as Worker secrets. Article text is processed in your Worker. Short-lived in-memory copies of recent pages and EPUBs reduce repeat work. If the Worker restarts during a transfer it rebuilds the article and checks its digest before serving more bytes. The firmware accepts HTTPS without checking the server’s certificate, so use trusted Wi-Fi. Anyone who gets the pairing code can read your Matter library through the Worker. Keep your prepared Card Setup folder private. The original download ZIP contains no keys.

## Switch hosts or remove the Worker

To return to local hosting, start the Mac companion and pair its code. To switch back, use your Worker pairing code or copy its prepared folder. Both modes use the same plugin and download directory. New downloads appear under Browse Files → Matter with the article title first and a code at the end. To update older filenames, open **Home → File Transfer → Join Network** on a CrossPoint 2.0.0 X3. Open **Rename Matter Articles** in the extracted download, or choose **Rename Existing Matter Articles** in setup. Linux users can run `./rename-matter-articles`. Setup reads the title from each existing EPUB and preserves its saved page, bookmarks, and clippings. Exit File Transfer when it finishes. If Wi-Fi drops, reopen File Transfer and rerun the tool on the same computer. It keeps any page you saved in the meantime. If two saved positions conflict, it keeps both. You can do this with either host, without a token or a redeployment.

To take hosted access offline, delete your **matter-x3-…** Worker in **Cloudflare → Workers & Pages**. To replace a lost reader key, set a new READER_KEY in your Worker's secret settings to revoke the old one immediately. To use the automatic setup again after a loss, delete the old Worker and move the **Worker** setup directory shown in the Card Setup path aside, then rerun setup and pair again.

## Build from source

Use a current Node.js LTS. In `worker/`, run `npm ci`, `npm run build`, and `npm test`. Use `python3 setup.py deploy --dry-run` for a build-only check. For updates, use `python3 setup.py deploy` or `python3 setup.py upload-version`. On Windows you can use `py -3` in place of `python3`. The installer and these commands discard Cloudflare’s deployment output on success and failure because it can include old credential values. From a built source tree, `python3 setup.py` runs the same personal installer. Setup generates a unique Worker name and stores a private 32-byte reader key on your computer, separately from the local companion. It transmits the Matter token using a temporary, permission-restricted JSON secrets file and removes that file after deployment.
