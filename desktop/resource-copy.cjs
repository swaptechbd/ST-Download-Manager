const fs = require('node:fs/promises');
async function copyIfChanged(source, destination) {
  if (!(await fs.stat(source)).isFile()) return true;
  try {
    const [before, after] = await Promise.all([fs.readFile(source), fs.readFile(destination)]);
    return !before.equals(after);
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}
// The extension folder Chrome loaded from (userData/BrowserIntegration/
// extension) is updated in place on every app start: new desktop version ->
// new extension files in the same folder, so the installed extension can
// reload into the new version without being loaded again manually.
async function updateExtensionFolder(source, destination) {
  await fs.mkdir(destination, { recursive: true });
  await fs.cp(source, destination, { recursive: true, force: true });
}
module.exports = { copyIfChanged, updateExtensionFolder };
