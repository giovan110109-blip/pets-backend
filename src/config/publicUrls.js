const trimTrailingSlash = (value) => String(value || '').replace(/\/+$/, '');
const normalizePath = (path) => (String(path || '').startsWith('/') ? path : `/${path}`);
const DEFAULT_PUBLIC_SITE_URL = 'https://www.giovan.cn';

const joinURL = (baseURL, path) => {
  const normalizedPath = normalizePath(path);
  if (!baseURL) return normalizedPath;
  return `${trimTrailingSlash(baseURL)}${normalizedPath}`;
};

const getPublicSiteURL = (path = '') =>
  joinURL(process.env.PUBLIC_SITE_URL || DEFAULT_PUBLIC_SITE_URL, path);

const getPublicAssetBaseURL = () =>
  trimTrailingSlash(
    process.env.PUBLIC_ASSET_BASE_URL ||
      process.env.UPLOAD_BASE_URL_SERVER ||
      process.env.PUBLIC_SITE_URL ||
      '',
  );

const getPublicAssetURL = (path = '') => joinURL(getPublicAssetBaseURL(), path);

const getEmailLogoURL = () =>
  process.env.EMAIL_LOGO_URL ||
  getPublicSiteURL('/img/brand/logo-compact.png');

const getEmoteBaseURL = () =>
  trimTrailingSlash(process.env.EMOTE_BASE_URL || getPublicAssetURL('/uploads/emote'));

const parseCSV = (value) =>
  String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

module.exports = {
  getPublicSiteURL,
  getPublicAssetBaseURL,
  getPublicAssetURL,
  getEmailLogoURL,
  getEmoteBaseURL,
  parseCSV,
};
