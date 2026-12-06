const path = require("path");

const trimTrailingSlash = (value) => String(value || "").replace(/\/+$/, "");
const trimSlashes = (value) => String(value || "").replace(/^\/+|\/+$/g, "");
const normalizeBasePath = (value) => {
  const trimmed = trimSlashes(value);
  return trimmed ? `/${trimmed}` : "";
};

const joinURL = (baseURL, pathname) => {
  const normalizedPath = `/${trimSlashes(pathname)}`;
  const base = trimTrailingSlash(baseURL);
  return base ? `${base}${normalizedPath}` : normalizedPath;
};

const baseDir = process.env.UPLOAD_DIR || path.join(process.cwd(), "uploads");

const storage = {
  baseDir,
  photosDir: process.env.UPLOAD_PHOTOS_DIR || path.join(baseDir, "photos"),
  filesDir: process.env.UPLOAD_FILES_DIR || path.join(baseDir, "files"),
  chunksDir: process.env.UPLOAD_CHUNKS_DIR || path.join(baseDir, "chunks"),
  momentsDir: process.env.UPLOAD_MOMENTS_DIR || path.join(baseDir, "moments"),
  thumbnailDir: process.env.THUMBNAIL_DIR || path.join(baseDir, "thumbnails"),
  webpDir: process.env.UPLOAD_WEBP_DIR || path.join(baseDir, "photos-webp"),
};

const basePublicPath = normalizeBasePath(process.env.UPLOAD_BASE_URL || "/uploads");

const publicPaths = {
  base: basePublicPath,
  photos: normalizeBasePath(process.env.UPLOAD_PHOTOS_BASE_URL || `${basePublicPath}/photos`),
  files: normalizeBasePath(process.env.UPLOAD_FILES_BASE_URL || `${basePublicPath}/files`),
  moments: normalizeBasePath(process.env.UPLOAD_MOMENTS_BASE_URL || `${basePublicPath}/moments`),
  thumbnails: normalizeBasePath(process.env.UPLOAD_THUMBNAIL_BASE_URL || `${basePublicPath}/thumbnails`),
  webp: normalizeBasePath(process.env.UPLOAD_WEBP_BASE_URL || `${basePublicPath}/photos-webp`),
};

const publicURLHost = trimTrailingSlash(
  process.env.UPLOAD_BASE_URL_SERVER ||
    (process.env.NODE_ENV === "production" ? "https://serve.giovan.cn" : ""),
);

const publicUrl = (kind, fileName = "") => {
  const basePath = publicPaths[kind] || publicPaths.base;
  return joinURL(publicURLHost, `${basePath}/${fileName}`);
};

module.exports = {
  storage,
  publicPaths,
  publicURLHost,
  publicUrl,
};
