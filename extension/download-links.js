(function (root) {
  // IDM-style direct interception decision logic, shared by the click
  // content script and the unit tests. A link is intercepted BEFORE the
  // browser starts downloading only when the click itself proves it is a
  // file download: a `download` attribute, a known file extension in the
  // URL path, or an unambiguous filename in the query string. Everything
  // else (normal navigation, opaque attachment URLs, POST-generated
  // files, blob:/data:) is left to the browser and the existing
  // downloads.onCreated pause→handoff→cancel fallback, so no download is
  // ever lost.
  //
  // Deliberately NOT in the list: images (jpg/png/… — clicking an image
  // link usually means "view it"; a `download` attribute still catches
  // the explicit case), web pages/scripts/styles (html/js/css/json/txt),
  // streaming fragments (ts/m4s) and DASH manifests (mpd, unsupported).
  const DOWNLOAD_EXTENSIONS = new Set([
    // archives / disk images
    'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab',
    'iso', 'img', 'dmg', 'vhd', 'vhdx', 'vmdk', 'ova', 'ovf',
    // installers / packages
    'exe', 'msi', 'msix', 'appx', 'apk', 'xapk', 'ipa', 'deb', 'rpm',
    'pkg', 'appimage', 'snap', 'flatpak', 'bin', 'run',
    // video
    'mp4', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'm4v', 'mpg',
    'mpeg', '3gp', '3gpp', 'ogv', 'm2ts', 'vob', 'rmvb', 'asf', 'f4v',
    'm3u8',
    // audio
    'mp3', 'flac', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'opus', 'wma',
    'aiff', 'ape', 'mid', 'midi',
    // documents / ebooks
    'pdf', 'epub', 'mobi', 'azw', 'azw3', 'chm', 'djvu',
    'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
    'rtf', 'csv', 'tsv',
    // other file payloads people save rather than view
    'torrent', 'srt', 'vtt', 'ass', 'psd', 'ai', 'sketch', 'fig',
    'blend', 'stl', 'obj', 'fbx', 'dwg', 'dxf', 'sqlite', 'db', 'bak',
    'woff', 'woff2', 'ttf', 'otf'
  ]);

  function extensionOf(name) {
    const match = /\.([a-z0-9]{1,10})$/i.exec(String(name || '').trim());
    return match ? match[1].toLowerCase() : '';
  }

  function safeFilename(value) {
    if (typeof value !== 'string') return '';
    let name = value.trim();
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return name.length > 255 ? name.slice(0, 255) : name;
  }

  // Filename carried unambiguously in the query string, e.g.
  // /download?filename=movie.mkv or ?file=setup.exe&token=…
  function queryFilename(url) {
    for (const key of ['filename', 'file', 'name', 'download']) {
      const value = url.searchParams.get(key);
      if (!value) continue;
      const name = safeFilename(value);
      if (name && DOWNLOAD_EXTENSIONS.has(extensionOf(name))) return name;
    }
    return '';
  }

  // Returns {url, filename} when this anchor click is a direct file
  // download that must go straight to ST Download Manager, else null.
  // `anchor` needs: href (absolute or relative), download (attribute
  // value, or null when the attribute is absent), pageUrl.
  function classifyDownloadLink(anchor) {
    if (!anchor || typeof anchor.href !== 'string' || !anchor.href) return null;
    let url;
    try { url = new URL(anchor.href, anchor.pageUrl || undefined); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (url.username || url.password) return null;
    // Extension packages are installs the browser must finish itself.
    if (/\.crx$/i.test(url.pathname)) return null;

    // Google Drive direct-download addresses are file downloads
    // even though the path carries no extension: the usercontent
    // endpoint and the uc?export=download form. The Drive viewer
    // (/file/d/<id>/view) is deliberately not intercepted — clicking
    // it usually means "open it", and the engine resolves pasted
    // viewer links itself. Filename comes from Drive's
    // Content-Disposition on the desktop side.
    const host = url.hostname.toLowerCase();
    const driveId = url.searchParams.get('id');
    if (driveId && /^[\w-]{10,128}$/.test(driveId) &&
        ((host === 'drive.usercontent.google.com' && url.pathname === '/download') ||
         ((host === 'drive.google.com' || host === 'docs.google.com') &&
          url.pathname === '/uc' && url.searchParams.get('export') === 'download'))) {
      return { url: url.href, filename: undefined };
    }

    const downloadName = anchor.download === null || anchor.download === undefined
      ? null
      : safeFilename(String(anchor.download));
    const pathName = safeFilename(url.pathname.split('/').pop() || '');
    const fromQuery = queryFilename(url);

    if (downloadName !== null) {
      // Explicit `download` attribute: the page itself says "save this".
      // A named value wins; an empty one falls back to the URL's name.
      return { url: url.href, filename: downloadName || fromQuery || pathName || undefined };
    }
    if (pathName && DOWNLOAD_EXTENSIONS.has(extensionOf(pathName))) {
      return { url: url.href, filename: fromQuery || pathName };
    }
    if (fromQuery) return { url: url.href, filename: fromQuery };
    return null;
  }

  root.stDownloadLinks = { classifyDownloadLink, DOWNLOAD_EXTENSIONS, extensionOf, safeFilename };
  if (typeof module !== 'undefined') module.exports = root.stDownloadLinks;
})(globalThis);
