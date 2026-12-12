import MarkdownIt from "markdown-it";
import { strToU8, zipSync } from "fflate";

const markdown = new MarkdownIt({ html: false, xhtmlOut: true });
// Only explicitly embedded pictures may appear in an offline book.
markdown.renderer.rules.link_open = markdown.renderer.rules.link_close = () => "";
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const image = env?.pictures?.get(token.attrGet("src"));
  if (image) {
    const alt = escape(renderer.renderInlineAsText(token.children ?? [], options, env));
    return '<img src="' + image.name + '" alt="' + alt + '" style="max-width:100%;height:auto"/>';
  }
  if (env && typeof env.images === "number") env.images++;
  return markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children ?? [], options, env));
};

const xml = '<?xml version="1.0" encoding="UTF-8"?>';
const encoder = new TextEncoder();
const chapterTarget = 32 * 1024;
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const style =
  "body{line-height:1.5;margin:0}" +
  "h1,h2,h3{line-height:1.25}" +
  ".meta{font-size:.9em;margin:.25em 0 1em;padding-bottom:.6em;border-bottom:1px solid #888}" +
  ".meta p{margin:.15em 0}" +
  ".notice{font-size:.85em;font-style:italic;margin:.5em 0 1em}" +
  "blockquote{margin:.8em 0;padding-left:.8em;border-left:2px solid #666}" +
  "pre,code{font-family:monospace;font-size:.9em;white-space:pre-wrap;word-break:break-word}" +
  "table{border-collapse:collapse;width:100%;margin:.8em 0}" +
  "th,td{border:1px solid #888;padding:.25em .4em;text-align:left}";

function clean(value) {
  return String(value ?? "").toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
}
function escape(value) {
  return markdown.utils.escapeHtml(clean(value));
}
function document(title, body) {
  return xml + '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="und"><head><title>' +
    title + '</title><link rel="stylesheet" type="text/css" href="reader.css"/></head><body>' + body + "</body></html>";
}
export function estimatedMinutes(words) {
  return Number.isFinite(words) && words > 0 ? Math.max(1, Math.round(words / 230)) : 0;
}

export function readingShelf(words) {
  const minutes = estimatedMinutes(words);
  if (!minutes) return "";
  if (minutes <= 5) return "short";
  return minutes <= 15 ? "medium" : "long";
}

function readingMinutes(text) {
  let words = 0;
  const word = /\S+/g;
  while (word.test(text)) words++;
  return Math.max(1, Math.round(words / 230));
}
// Break oversized plain paragraphs at existing ASCII whitespace. Those bytes
// cannot bisect a UTF-8 character or an escaped XML entity.
function splitPlainParagraph(block, encoded) {
  if (!block.startsWith("<p>") || !block.endsWith("</p>\n") || block.indexOf("<", 3) !== block.length - 5) return [];
  const parts = [];
  const end = encoded.length - 5;
  const budget = chapterTarget - 8;
  const isSpace = b => b === 32 || b === 9 || b === 10;
  let start = 3;
  while (end - start > budget) {
    let cut = start + budget - 1;
    while (cut >= start && !isSpace(encoded[cut])) cut--;
    if (cut < start) {
      cut = start + budget;
      while (cut < end && !isSpace(encoded[cut])) cut++;
      if (cut === end) break;
    }
    parts.push("<p>" + decoder.decode(encoded.subarray(start, cut + 1)) + "</p>\n");
    start = cut + 1;
  }
  if (parts.length && start < end) parts.push("<p>" + decoder.decode(encoded.subarray(start, end)) + "</p>\n");
  return parts;
}
export function articleImageURLs(markdownText) {
  const urls = new Set();
  for (const token of markdown.parse(clean(markdownText), {})) {
    for (const child of token.children || []) {
      if (child.type === "image") urls.add(child.attrGet("src"));
    }
  }
  return [...urls];
}

function renderArticleChapters(item, pictures) {
  const title = escape(item.title?.trim() || item.site_name || "Untitled article");
  const author = escape(item.author?.name);
  const site = escape(item.site_name);
  const source = clean(item.markdown);
  const minutes = readingMinutes(source);
  const modified = new Date(item.updated_at);
  const day = Number.isFinite(modified.getTime()) ? modified.toISOString().slice(0, 10) : "";
  const bylineParts = [author, site && site !== author ? site : ""].filter(Boolean);
  const detailParts = [day, minutes + " min read"].filter(Boolean);

  // Split only between top-level blocks so a list or a table remains valid XHTML.
  const tokens = markdown.parse(source, {});
  const env = { images: 0, pictures };
  const chunks = [];
  let start = 0;
  let body = "";
  let bodyBytes = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].level !== 0 || tokens[i].nesting === 1) continue;
    const block = markdown.renderer.render(tokens.slice(start, i + 1), markdown.options, env);
    start = i + 1;
    const encoded = encoder.encode(block);
    const size = encoded.length;
    if (body && bodyBytes + size > chapterTarget) {
      chunks.push(body);
      body = "";
      bodyBytes = 0;
    }
    if (size > chapterTarget) {
      const parts = splitPlainParagraph(block, encoded);
      if (parts.length) {
        body = parts.pop();
        chunks.push(...parts);
        bodyBytes = encoder.encode(body).length;
        continue;
      }
    }
    body += block;
    bodyBytes += size;
  }
  chunks.push(body);

  let header = "<h1>" + title + '</h1><div class="meta">';
  if (bylineParts.length) header += "<p>" + bylineParts.join(" · ") + "</p>";
  if (detailParts.length) header += "<p>" + detailParts.join(" · ") + "</p>";
  header += "</div>";
  if (env.images > 0) {
    header += '<p class="notice">' + env.images + (env.images === 1 ? " image omitted" : " images omitted") + " for offline reading.</p>";
  }
  chunks[0] = header + chunks[0];
  return chunks.map((chunk, index) => ({
    label: chunks.length === 1 ? title : title + " (" + (index + 1) + "/" + chunks.length + ")",
    body: chunk
  }));
}
function packEPUB({ id, title, author, url, modified, sections, pictures }) {
  const uid = "urn:matter:" + escape(id);
  const date = Number.isFinite(modified.getTime()) ? modified.toISOString().slice(0, 19) + "Z" : "2000-01-01T00:00:00Z";
  const files = { mimetype: [strToU8("application/epub+zip"), { level: 0 }] };
  const add = (name, value) => { files[name] = strToU8(value); };
  add("META-INF/container.xml", xml + '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');

  add("EPUB/reader.css", style);
  let manifest = '<item id="css" href="reader.css" media-type="text/css"/>', spine = "", nav = "", ncx = "";
  for (const { name, data } of pictures?.values() || []) {
    files["EPUB/" + name] = data;
    manifest += '<item id="' + name + '" href="' + name + '" media-type="image/jpeg"/>';
  }
  sections.forEach((section, index) => {
    const n = index + 1, name = "part-" + n + ".xhtml";
    add("EPUB/" + name, document(section.label, section.body));
    manifest += '<item id="p' + n + '" href="' + name + '" media-type="application/xhtml+xml"/>';
    spine += '<itemref idref="p' + n + '"/>';
    nav += '<li><a href="' + name + '">' + section.label + '</a></li>';
    ncx += '<navPoint id="n' + n + '" playOrder="' + n + '"><navLabel><text>' + section.label + '</text></navLabel><content src="' + name + '"/></navPoint>';
  });
  const meta = '<dc:identifier id="uid">' + uid + '</dc:identifier><dc:title>' + title + '</dc:title><dc:language>und</dc:language>' +
    (author ? '<dc:creator>' + author + '</dc:creator>' : "") +
    (url ? '<dc:source>' + escape(url) + '</dc:source>' : "") +
    '<meta property="dcterms:modified">' + date + '</meta>';
  add("EPUB/package.opf", xml + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' + meta +
    '</metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
    manifest + '</manifest><spine toc="ncx">' + spine + '</spine></package>');
  add("EPUB/nav.xhtml", document("Contents", '<nav epub:type="toc"><h1>Contents</h1><ol>' + nav + '</ol></nav>'));
  add("EPUB/toc.ncx", xml + '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="' + uid +
    '"/></head><docTitle><text>' + title + '</text></docTitle><navMap>' + ncx + '</navMap></ncx>');
  // Store uncompressed (level 0) to stay under Cloudflare Free's 10 ms CPU cap and save reader decompression energy.
  return zipSync(files, { level: 0, mtime: new Date(2000, 0, 1) });
}

export function makeEPUB(item, pictures) {
  const title = escape(item.title?.trim() || item.site_name || "Untitled article");
  const author = escape(item.author?.name);
  return packEPUB({
    id: item.id,
    title,
    author,
    url: item.url,
    modified: new Date(item.updated_at),
    sections: renderArticleChapters(item, pictures), pictures
  });
}

export function makeDigestEPUB(id, title, items) {
  const sections = [{ label: "Contents", body: "" }];
  const links = [];
  let latest = new Date(0);
  for (const item of items) {
    const headline = escape(item.title?.trim() || item.site_name || "Untitled article");
    const minutes = readingMinutes(item.markdown);
    links.push('<li><a href="part-' + (sections.length + 1) + '.xhtml">' + headline + '</a> · ' + minutes + ' min</li>');
    sections.push(...renderArticleChapters(item));
    const ts = new Date(item.updated_at);
    if (Number.isFinite(ts.getTime()) && ts > latest) latest = ts;
  }
  sections[0].body = "<h1>" + escape(title) + "</h1><h2>In this edition</h2><ol>" + links.join("") + "</ol>";
  return packEPUB({
    id,
    title: escape(title),
    author: "Matter Digest",
    url: "",
    modified: latest.getTime() > 0 ? latest : new Date("2000-01-01T00:00:00Z"),
    sections
  });
}
