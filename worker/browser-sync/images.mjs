import { articleImageURLs } from "../epub.mjs";

// Only request public HTTPS images that the publisher permits browsers to read.
// Use ordinary CORS, with no additional extension host permissions.
function imageURL(src) {
  const url = new URL(src);
  const host = url.hostname;
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) || /\.(local|internal|localhost|home|lan|test|invalid)$/i.test(host)) {
    throw new Error("Unsupported image source");
  }
  return url;
}

async function grayscale(response) {
  if (!response.ok || !/^image\/(jpeg|png|webp)(;|$)/i.test(response.headers.get("content-type"))) return;
  const stream = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const {value, done} = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > 3 * 1024 * 1024) {
      await stream.cancel();
      return;
    }
    chunks.push(value);
  }
  const bitmap = await createImageBitmap(new Blob(chunks));
  try {
    if (bitmap.width < 32 || bitmap.height < 32) return;
    const scale = Math.min(1, 600 / bitmap.width, 800 / bitmap.height);
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.filter = "grayscale(100%)";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await canvas.convertToBlob({type: "image/jpeg", quality: 0.75});
    if (jpeg.type === "image/jpeg") return new Uint8Array(await jpeg.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

export async function loadPictures(markdown, fetcher = fetch) {
  const pictures = new Map();
  const deadline = AbortSignal.timeout(15000);
  for (const src of articleImageURLs(markdown).slice(0, 6)) {
    if (deadline.aborted) break;
    try {
      const response = await fetcher(imageURL(src).href, {
        mode: "cors", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        cache: "no-store", signal: deadline
      });
      const data = await grayscale(response);
      if (data) pictures.set(src, {name: "image-" + pictures.size + ".jpg", data});
    } catch {
      // Keep the text alternative when a publisher blocks or times out an image.
    }
  }
  return pictures;
}
