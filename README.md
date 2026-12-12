# ![Matter for CrossPoint](docs/brand/matter-for-crosspoint.webp)

Read saved Matter articles and newsletters on a CrossPoint e-reader. This independent community plugin is not made or endorsed by Matter or CrossPoint.

## Requirements

- CrossPoint firmware 2.0.0 or newer (enable **Settings → Connectivity → Plugins** for on-reader browsing).
- A Matter Pro account and personal API token from [Matter settings](https://web.getmatter.com/settings).

## Start here

Use **Browser Sync** to send articles from Chrome without installing a plugin. To browse on the reader, install **Matter** from Plugin Hub → Community Plugins and choose a host below. Update the host and reader plugin together for the new shelves. Each host needs its own setup.

## Choose a setup option

Matter returns articles as Markdown, and CrossPoint reads EPUB files. Choose how to convert and transfer your articles:

| Option | Needs a server or app? | How you fetch articles | Best for |
| --- | --- | --- | --- |
| **1. Browser Sync** | Desktop Chrome extension | Pick a shelf on your computer and send EPUBs over Wi-Fi. | Occasional transfers without a server or cloud account. |
| **2. Cloudflare Worker** | Free Cloudflare account | Browse and fetch directly on the reader over Wi-Fi. | Reading away from your computer. |
| **3. Local Companion** | Mac, Windows, or Linux app | Browse and fetch directly on the reader over home Wi-Fi. | Direct on-reader browsing with no cloud account. |

You can switch between options at any time. None of the options write your Matter API token to the reader SD card.

---

## Option 1: Browser Sync with desktop Chrome

1. Unzip the **browser-sync** package. In desktop Chrome, open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the extracted folder containing `manifest.json`. From source, run `cd worker && npm ci && npm run build:browser` and select `dist/browser-sync` at the repository root.
2. On the X3, open **Home → File Transfer → Join Network**. Connect your computer to the same trusted Wi-Fi.
3. In Chrome’s Extensions menu, open **Matter Browser Sync for CrossPoint**. Enter the reader address and paste the token from Matter settings into the extension tab.
4. Select **Preview articles** and allow Chrome to connect to the reader if prompted. The default selects the next 10 unstarted Queue articles missing from the reader. Uncheck the unread filter to include partially read articles. Reading progress here comes from Matter.
5. Review up to 30 new articles, change the selection and choose **Send**. The preview closes after five minutes.
6. After the transfer, exit File Transfer and open **Browse Files → Matter**. Repeat syncs keep existing downloads and reading progress. If Wi-Fi drops, reopen File Transfer and run the same sync to resume. If the Library view needs updating, choose **Settings → Library → Refresh Library**.

<details>
<summary>See the setup and article picker</summary>

![Browser Sync setup with Queue and ten articles selected](docs/setup/browser-sync.png)

![Article picker showing reading times and three selected articles](docs/setup/choose-articles.png)

</details>

**Images and cleanup** contains two optional settings.

- **Grayscale images** loads up to six JPEG, PNG or WebP images per article from HTTPS sites that allow browser access. Those sites can see your IP address. The extension omits credentials. Missing or blocked pictures fall back to text. Existing books keep their original layout.
- **Archive cleanup** checks downloaded articles against Matter and moves verified archived EPUBs into `/Matter/Archived` after confirmation. It skips digests, unknown books and files over 8 MiB. Moving a book can reset its reading position and affect bookmarks. You can move books back in File Transfer.

Browser Sync works with the X3’s stock File Transfer screen. Only the finished EPUBs go to the reader. The extension requests Matter data directly over HTTPS, clears the token field when you submit, and keeps shelf data in memory. The on-reader settings card is for pairing a Worker or companion.

---

## Option 2: Cloudflare Worker (browse on the reader anywhere)

Use a personal Cloudflare Worker to browse your Matter shelves and fetch articles directly on the reader with your computer closed. The free Cloudflare plan is sufficient.

1. Download the **cloudflare** ZIP from [GitHub Releases](https://github.com/helloarjun/matter-for-crosspoint/releases), or build `worker/` from source.
2. Open **Set Up Cloudflare.command** on Mac (or run `python3 worker/setup.py` in a terminal).
3. Sign in to Cloudflare and paste your Matter API token when prompted. Input is hidden.
4. Pair your reader using the prepared `Card Setup/matter` folder on the SD card, or type `y` when setup finds `crosspoint.local` on trusted home Wi-Fi.
5. Exit File Transfer, then open **Home → Plugins → Matter** on the reader.

To update later, run `python3 worker/setup.py upgrade` to redeploy the Worker and push updated plugin files in one step. To revoke a leaked reader key, run `python3 worker/setup.py rotate-key`. See [worker/README.md](worker/README.md) for details.

---

## Option 3: Local Companion (browse on the reader on home Wi-Fi)

Use the local companion to browse and fetch directly on the reader without a Cloudflare account. Keep your computer awake while browsing and downloading, then close the app to read offline.

1. Download the companion ZIP for Mac, Windows, or Linux from [GitHub Releases](https://github.com/helloarjun/matter-for-crosspoint/releases), unzip it, and start **Start Matter.command** (Mac), **Matter Companion.exe** (Windows), or `./matter-companion` (Linux).
2. Paste your Matter API token at the prompt. Input is hidden.
3. In File Transfer, open the reader’s web interface and choose **Plugins → Matter**. Paste the pairing code from your computer. For a fresh manual install, copy the prepared **matter** folder into **/plugins** on the SD card and restart the reader.
4. Connect the reader to the same Wi-Fi network as your computer, open **Home → Plugins → Matter**, choose an article, and select **Fetch**.

To pair again, select **Replace pairing** after pasting the new code. **Disconnect reader** removes the saved key from this installation. Run the companion with `-pair` (or open **Pair Reader.command** on Mac) to show the pairing code again.

---

## Reading and battery use

Both on-reader hosts provide these shelves:

- **Queue**, **Starred**, **Articles**, **Newsletters**, **Inbox**, and **Archive**.
- **Short reads**, **Medium reads** and **Long reads** filter your queue by estimated reading time (up to 5, 6–15 and 16+ minutes). Estimates use 230 words per minute. Items with no word count stay in their original shelves.
- **Queue Digest**, **Starred Digest**, and **Newsletters Digest** each prepare one dated EPUB with up to 5 articles and 180 KiB of Markdown. Choose **Fetch** to save it. The first page links to each article and lists its estimated reading time. If the digest changes later that day, the new edition gets its own file and your bookmarks stay with the original.
- **Tags:** Up to 64 Matter tags appear as `Tag · name` shelves after the fixed lists.

To save reader battery:

- Fetch only the articles or digests you want. The plugin fetches text on demand. Optional image downloads run on your computer in Browser Sync.
- Press **Back** all the way to **Home** after fetching. Stock CrossPoint keeps Wi-Fi active while the plugin picker is open.
- Exit File Transfer as soon as pairing or Browser Sync finishes.

All three options create EPUBs with uncompressed ZIP entries so CrossPoint can read them directly from the SD card. This trades larger transfers for less work when opening a book. Long articles are divided into chapters targeting 32 KiB of UTF-8 text and markup. Formatted blocks such as tables stay together. Each EPUB includes article metadata, estimated reading time, and a notice when images were removed for offline reading. Reading progress, highlights, and read status stay on the reader.

When an upgrade or a switch between the Worker and local companion changes the chapter layout, fetching an article on the reader saves a separate copy. Open the original copy to use its existing bookmarks. Browser Sync skips articles already on the reader.

---

## Privacy and security

Your Matter API token grants full account access, even though this plugin sends only `GET` requests. In Cloudflare and Local Companion modes, the token stays on your host and never touches the SD card. In Browser Sync mode, the token stays in browser memory for one sync and is never written to the SD card.

Paired readers store only the host address and a random read-only `reader_key` in `config.json` inside the active plugin folder. The web settings card reads only the non-secret `server.json` file to display the paired host.

The on-reader catalog downloads from a paired host over HTTPS (TLS 1.2 or newer). Browser Sync sends EPUBs over local HTTP, so their contents are visible on that network. CrossPoint File Transfer uses unencrypted HTTP on your local network, so use SD card pairing on untrusted networks. There is no shared server, account system, or analytics. Requests go only between your reader, your host, and Matter.

---

## Troubleshooting

Plugin Hub usually installs to `/.crosspoint/plugins/matter`. Wi-Fi setup detects the active installation. When copying by SD card, update the existing folder so a second copy cannot hide your pairing.

If Matter does not appear under Plugins, enable **Settings → Connectivity → Plugins**, confirm the Matter folder contains `manifest.json` on the SD card, and restart the reader.

If an article shows `[Processing]` or has no text, Matter is still extracting text or the item has no readable Markdown (such as a PDF or audio item). Wait and try again, or open the item in Matter.

If the local companion cannot connect, put both devices on the same private Wi-Fi network, allow the app through your local firewall, and pass `-ip <wifi-ipv4>` if a VPN or second interface is active.

To uninstall, remove Matter in Plugin Hub or delete the active Matter plugin folder from the SD card and delete the companion or Cloudflare Worker. Downloaded books remain in `/Matter`. Local pairing keys live in your OS user configuration directory under `Matter for CrossPoint`.

## Remove a finished article

On the X3, open **Home → Browse Files → Matter**, highlight the title, hold **Confirm**, choose **Delete**, and confirm. Your Matter library keeps its own copy. In Matter, archive a finished article to clear your queue or choose **⋯ → Delete** to remove it. Unstar it if you also want it off the Starred shelf.

## Rename older articles

On a CrossPoint 2.0.0 X3, open File Transfer and launch **Rename Matter Articles** from the **upgrade** ZIP, or run `python3 worker/setup.py rename` from source. The tool requires Python 3.9 or newer.

The tool reads each old EPUB in `/Matter` to verify its Matter ID and title. It keeps saved pages, bookmarks, and clippings and uses the same names as new downloads. Both hosting modes work offline from Matter. Files with conflicting names are skipped. If Wi-Fi drops, reopen File Transfer and run the tool again on the same computer. If you read in the meantime, it keeps your updated position. If you saved two different positions through different folder spellings, it keeps both and asks you to choose. Exit File Transfer when the count appears, then open **Browse Files → Matter**. Opening a renamed article updates its entry in Recent.

---

## Development and publishing

Requirements: Go 1.26+, Node.js 22.18+ (24 recommended), and Python 3.9+.

Run all checks locally (mirrors GitHub CI):

```sh
./scripts/check.sh
```

Build release packages and SHA-256 checksums:

```sh
cd worker && npm ci && npm run build && npm test && cd ..
python3 tools/package.py
```

### Publishing to CrossPoint Plugin Hub

The plugin payload in `matter.crosspoint-plugin/` follows the [Plugin Hub contract](https://github.com/crosspoint-reader/crosspoint-plugin-hub/blob/main/PLUGIN_HUB_CONTRACT.md):

1. Make the repository public and add the GitHub topic `crosspoint-plugin`.
2. Update `"version"` in `matter.crosspoint-plugin/manifest.json`.
3. Create and push a git tag `v<version>` with a GitHub Release. Plugin Hub refreshes its catalog automatically.

## License

MIT License. See [matter.crosspoint-plugin/README.md](matter.crosspoint-plugin/README.md).
