// M22: a raw "native messaging host not found" error is replaced with the
// friendly desktop-missing message, like the popup and background page.
const DESKTOP_NOT_FOUND = 'ST Download Manager desktop app was not found. Open ST Download Manager → Browser Integration → Refresh browsers, then reload this extension and the page.';
globalThis.awesomeMenuResult = (response, { accepted, rejected }) => {
  if (response?.ok) {
    accepted();
    return true;
  }
  const error = response?.error || 'The desktop app did not accept this download.';
  rejected(/native messaging host not found/i.test(error) ? DESKTOP_NOT_FOUND : error);
  return false;
};
