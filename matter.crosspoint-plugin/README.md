# Matter for CrossPoint

Read saved Matter articles and newsletters on a CrossPoint e-reader. This independent community plugin is not made or endorsed by Matter or CrossPoint.

## Setup options

1. **Browser Sync:** Load the **browser-sync** extension package in desktop Chrome. Open **Home → File Transfer → Join Network** on the X3 and **Matter Browser Sync for CrossPoint** from Chrome’s Extensions menu. Enter the reader address and your Matter token in the extension tab, pick a shelf, select **Preview articles**, then send your selection. Use trusted Wi-Fi for the EPUBs. The token goes directly to Matter over HTTPS.
2. **Cloudflare Worker (browse on the reader anywhere):** Run the Cloudflare setup package on your computer, then pair by SD card (`Card Setup/matter`) or trusted home Wi-Fi.
3. **Local Companion (browse on the reader on home Wi-Fi):** Run the companion app on your computer while browsing or fetching, then pair by SD card or the **Matter** web settings card.

If you installed Matter through Plugin Hub, use the Matter card in the reader’s web interface to pair or disconnect. For SD setup, update the existing folder. The usual Hub location is /.crosspoint/plugins/matter.

## Reading

Enable **Settings → Connectivity → Plugins**, then open **Home → Plugins → Matter**. Choose a shelf or tag, select an article, and choose **Fetch**. For several articles in one EPUB, open **Queue Digest**, **Starred Digest**, or **Newsletters Digest**.

After fetching, press **Back** all the way to **Home**. Stock firmware keeps Wi-Fi active in the plugin picker. Exit File Transfer as soon as pairing or Browser Sync finishes. Read offline from your library or **Browse Files → Matter**. Progress and highlights stay on the reader.

## License

MIT License

Copyright (c) 2026 Matter for CrossPoint contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
