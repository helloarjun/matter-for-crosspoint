// The installed reader uses one ID for both its filename and the /books/ URL.
// A reversible lowercase code distinguishes case-sensitive Matter IDs on FAT.
const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const separator = " - ";
// Keep this renderer's chapter layout distinct on FAT. Older Browser Sync
// versions still recognize the Matter key after the final separator.
export const layoutSeparator = "~j2" + separator;
const maxStem = 100 - ".epub".length;
const utf8 = new TextEncoder();
const allowed = /^[\p{L}\p{M}\p{N}'_(),&+!@“”‘’–—-]$/u;

export function downloadStem(title, id) {
  if (!/^itm_[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid item ID");
  let value = 1n;
  for (const ch of id.slice(4)) {
    const idx = digits.indexOf(ch);
    if (idx < 0) throw new Error("Invalid item ID");
    value = (value << 6n) | BigInt(idx);
  }
  const suffix = layoutSeparator + value.toString(36);
  let label = "", used = 0, space = false;
  for (const ch of title) {
    if (!allowed.test(ch)) { space = label.length > 0; continue; }
    const size = utf8.encode(ch).length + Number(space);
    if (used + size > maxStem - suffix.length) break;
    label += (space ? " " : "") + ch;
    used += size;
    space = false;
  }
  return (label || "Article") + suffix;
}

export function resolveBookID(key) {
  if (/^itm_[A-Za-z0-9_-]{1,64}$/.test(key)) return key;
  const at = key.lastIndexOf(separator);
  if (at < 1 || utf8.encode(key).length > maxStem || /[\/\\]/.test(key)) return "";
  const code = key.slice(at + separator.length);
  if (!/^[1-9a-z][0-9a-z]*$/.test(code)) return "";
  let value = 0n;
  for (const ch of code) value = value * 36n + BigInt(parseInt(ch, 36));
  let id = "";
  while (value > 1n && id.length < 64) {
    id = digits[Number(value & 63n)] + id;
    value >>= 6n;
  }
  return value === 1n && id ? "itm_" + id : "";
}
