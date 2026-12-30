const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyDownloadLink } = require('./download-links.js');

const page = 'https://example.com/watch/movie.html';
const link = (href, download = null) => classifyDownloadLink({ href, download, pageUrl: page });

test('direct file links are intercepted before the browser starts', () => {
  assert.deepEqual(link('https://cdn.example.com/files/movie.mkv'),
    { url: 'https://cdn.example.com/files/movie.mkv', filename: 'movie.mkv' });
  assert.equal(link('https://example.com/setup.exe').filename, 'setup.exe');
  assert.equal(link('/files/archive.zip').url, 'https://example.com/files/archive.zip');
  assert.equal(link('https://example.com/doc.PDF?token=abc').filename, 'doc.PDF');
  assert.equal(link('https://example.com/a/b.iso#frag').filename, 'b.iso');
  assert.equal(link('https://example.com/My%20Movie%202026.mp4').filename, 'My Movie 2026.mp4');
});

test('download attribute is intercepted even without a file extension', () => {
  assert.deepEqual(link('https://example.com/get/12345', 'report.pdf'),
    { url: 'https://example.com/get/12345', filename: 'report.pdf' });
  assert.equal(link('https://example.com/get/12345', '').filename, '12345');
  assert.equal(link('https://example.com/photo.jpg', 'photo.jpg').filename, 'photo.jpg');
});

test('unambiguous filename in the query string is intercepted', () => {
  assert.deepEqual(link('https://example.com/download?id=9&filename=movie.mkv&token=x'),
    { url: 'https://example.com/download?id=9&filename=movie.mkv&token=x', filename: 'movie.mkv' });
  assert.equal(link('https://example.com/dl?file=setup.exe').filename, 'setup.exe');
  // A query value that is not a known file type proves nothing.
  assert.equal(link('https://example.com/page?name=about'), null);
  assert.equal(link('https://example.com/page?file=readme'), null);
});

test('normal navigation and non-download schemes are never hijacked', () => {
  for (const href of [
    'https://example.com/about',
    'https://example.com/article.html',
    'https://example.com/app.js',
    'https://example.com/style.css',
    'https://example.com/data.json',
    'https://example.com/photo.jpg',
    'https://example.com/image.png',
    'mailto:someone@example.com',
    'tel:+8801000000000',
    'javascript:void(0)',
    'blob:https://example.com/1234',
    'data:text/plain,hello',
    'ftp://example.com/file.zip',
    'https://user:pass@example.com/file.zip',
    'https://example.com/extension.crx',
    'https://example.com/stream/segment.ts',
    'https://example.com/manifest.mpd'
  ]) assert.equal(link(href), null, href);
  assert.equal(link(''), null);
  assert.equal(classifyDownloadLink(null), null);
  assert.equal(classifyDownloadLink({}), null);
});

test('google drive direct-download links are intercepted, viewer links are not', () => {
  const id = '1dfvZFyZ3W8-2tUkSH4Vuak2erJEta2RE';
  assert.deepEqual(
    link(`https://drive.usercontent.google.com/download?id=${id}&export=download&authuser=0`),
    { url: `https://drive.usercontent.google.com/download?id=${id}&export=download&authuser=0`, filename: undefined });
  assert.ok(link(`https://drive.google.com/uc?id=${id}&export=download`));
  assert.ok(link(`https://docs.google.com/uc?id=${id}&export=download`));
  // The viewer page is navigation ("open it"), never hijacked.
  assert.equal(link(`https://drive.google.com/file/d/${id}/view?usp=drivesdk`), null);
  assert.equal(link('https://drive.usercontent.google.com/download?id=short'), null);
  assert.equal(link(`https://drive.usercontent.google.com.evil.example/download?id=${id}`), null);
});
