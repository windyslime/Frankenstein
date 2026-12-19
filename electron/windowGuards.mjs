export function parseDaemonPort(rawPort, fallback = 8787) {
  if (rawPort === undefined || rawPort === null || String(rawPort).trim() === '') {
    return fallback;
  }
  const text = String(rawPort).trim();
  if (!/^\d+$/.test(text)) {
    throw new RangeError(`Invalid FRANKENSTEIN_PORT: ${text}`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`FRANKENSTEIN_PORT out of range (1-65535): ${text}`);
  }
  return port;
}

export function validateHttpUrl(rawUrl, label = 'URL') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new TypeError(`Invalid ${label}: ${String(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Unsupported ${label} protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function resolveTargetUrl({ isPackaged = false, env = {} } = {}) {
  if (isPackaged || env.NODE_ENV === 'production') {
    const port = parseDaemonPort(env.FRANKENSTEIN_PORT, 8787);
    return `http://127.0.0.1:${port}`;
  }
  const devUrl = env.VITE_DEV_SERVER_URL ? validateHttpUrl(env.VITE_DEV_SERVER_URL, 'VITE_DEV_SERVER_URL') : 'http://127.0.0.1:5173';
  return devUrl;
}

export function getAllowedOrigin(targetUrl) {
  return new URL(validateHttpUrl(targetUrl, 'TARGET_URL')).origin;
}

export function isAllowedAppUrl(rawUrl, allowedOrigin) {
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.origin === allowedOrigin;
  } catch {
    return false;
  }
}

export function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function createWindowOpenHandler(_allowedOrigin, openExternal) {
  return ({ url }) => {
    if (isSafeExternalUrl(url)) {
      Promise.resolve(openExternal(url)).catch(() => {});
    }
    return { action: 'deny' };
  };
}

export function createNavigationGuard(allowedOrigin) {
  return (event, url) => {
    if (!isAllowedAppUrl(url, allowedOrigin)) {
      event.preventDefault();
    }
  };
}

export function assertTrustedIpcSender(event, allowedOrigin) {
  const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isAllowedAppUrl(senderUrl, allowedOrigin)) {
    throw new Error('Rejected IPC request from untrusted origin');
  }
}

export function clampBoundsToWorkArea(desired, workArea) {
  const waWidth = Math.max(1, Math.floor(workArea.width));
  const waHeight = Math.max(1, Math.floor(workArea.height));
  const width = Math.min(Math.max(1, Math.floor(desired.width)), waWidth);
  const height = Math.min(Math.max(1, Math.floor(desired.height)), waHeight);
  const minWidth = Math.min(Math.max(1, Math.floor(desired.minWidth)), width, waWidth);
  const minHeight = Math.min(Math.max(1, Math.floor(desired.minHeight)), height, waHeight);
  return { width, height, minWidth, minHeight };
}

function isFiniteRect(rect) {
  return Boolean(
    rect &&
    typeof rect === 'object' &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0,
  );
}

export function validateWindowBounds(saved, displays, defaults) {
  const primaryWorkArea = displays?.[0]?.workArea ?? { x: 0, y: 0, width: defaults.width, height: defaults.height };
  const clampedDefaults = clampBoundsToWorkArea(defaults, primaryWorkArea);
  if (!isFiniteRect(saved) || !Array.isArray(displays) || displays.length === 0) {
    return clampedDefaults;
  }

  let bestDisplay = null;
  let bestArea = 0;
  for (const display of displays) {
    const wa = display?.workArea;
    if (!isFiniteRect(wa)) continue;
    const overlapW = Math.min(saved.x + saved.width, wa.x + wa.width) - Math.max(saved.x, wa.x);
    const overlapH = Math.min(saved.y + saved.height, wa.y + wa.height) - Math.max(saved.y, wa.y);
    if (overlapW >= Math.min(100, wa.width) && overlapH >= Math.min(80, wa.height)) {
      const area = overlapW * overlapH;
      if (area > bestArea) {
        bestArea = area;
        bestDisplay = wa;
      }
    }
  }

  if (!bestDisplay) {
    return clampedDefaults;
  }

  const size = clampBoundsToWorkArea(
    {
      width: saved.width,
      height: saved.height,
      minWidth: defaults.minWidth,
      minHeight: defaults.minHeight,
    },
    bestDisplay,
  );
  const x = Math.min(Math.max(Math.floor(saved.x), bestDisplay.x), bestDisplay.x + bestDisplay.width - size.width);
  const y = Math.min(Math.max(Math.floor(saved.y), bestDisplay.y), bestDisplay.y + bestDisplay.height - size.height);
  return { x, y, ...size };
}
