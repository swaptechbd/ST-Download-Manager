
// --- Themed message / confirm dialog -------------------------------------
// One reusable in-app dialog replaces every native popup (the browser's
// confirm box and the main process's message/error boxes). It reuses the
// existing dialog markup/classes/theme variables, so it matches the rest
// of the software UI in dark and light themes. Options mirror the native
// contract: { type, title, message, detail, buttons, defaultId, cancelId }
// and the promise resolves to the chosen button index. Esc and the close
// button resolve to cancelId; Enter activates the focused (default) button.
let messageDialogChain = Promise.resolve();
function showMessageDialog(options = {}) {
  const run = () => new Promise(resolve => {
    const buttons = Array.isArray(options.buttons) && options.buttons.length ? options.buttons.map(String) : ['OK'];
    const clampId = (value, fallback) => Number.isInteger(value) && value >= 0 && value < buttons.length ? value : fallback;
    const defaultId = clampId(options.defaultId, 0);
    const cancelId = clampId(options.cancelId, buttons.length - 1);
    const dialog = document.getElementById('message-dialog');
    if (!dialog) { resolve(cancelId); return; }
    const previouslyFocused = document.activeElement;
    const type = ['error', 'warning', 'question', 'info'].includes(options.type) ? options.type : 'info';
    document.getElementById('message-dialog-title').textContent = options.title || 'ST Download Manager';
    const icon = document.getElementById('message-dialog-icon');
    icon.dataset.type = type;
    icon.textContent = type === 'error' || type === 'warning' ? '!' : type === 'question' ? '?' : 'i';
    document.getElementById('message-dialog-message').textContent = options.message || '';
    const detail = document.getElementById('message-dialog-detail');
    detail.textContent = options.detail || '';
    detail.hidden = !options.detail;
    const footer = document.getElementById('message-dialog-footer');
    footer.replaceChildren();
    let settled = false;
    const settle = response => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('keydown', onKeydown);
      if (dialog.open) dialog.close();
      if (previouslyFocused && previouslyFocused.isConnected && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
      resolve(response);
    };
    const onCancel = event => { event.preventDefault(); settle(cancelId); };
    const onKeydown = event => {
      if (event.key === 'Enter' && !(event.target instanceof HTMLElement && event.target.closest('button'))) {
        event.preventDefault();
        settle(defaultId);
      }
    };
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('keydown', onKeydown);
    document.getElementById('message-dialog-close').onclick = () => settle(cancelId);
    const buttonElements = buttons.map((label, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = index === defaultId ? 'button primary' : 'button';
      button.textContent = label;
      button.addEventListener('click', () => settle(index));
      footer.append(button);
      return button;
    });
    try { dialog.showModal(); } catch { settle(cancelId); return; }
    buttonElements[defaultId].focus();
  });
  // Serialize: a second message waits for the first instead of stacking
  // or clobbering it (startup errors, updater prompt, close choice).
  const result = messageDialogChain.then(run, run);
  messageDialogChain = result.then(() => {}, () => {});
  return result;
}
window.showMessageDialog = showMessageDialog;
// Async replacement for the native confirm box: OK = true, Cancel/Esc = false.
window.confirmDialog = async options => {
  const normalized = typeof options === 'string' ? { message: options } : (options || {});
  const response = await showMessageDialog({ type: 'question', buttons: ['OK', 'Cancel'], defaultId: 0, cancelId: 1, ...normalized });
  return response === 0;
};
// Main-process popups arrive over IPC and are shown in this window (the
// main window, or the progress window for its close choice). Register the
// handler first, then tell the main process this renderer is ready so it
// can flush any queued startup messages.
if (window.downloader && typeof window.downloader.onMessageDialog === 'function') {
  window.downloader.onMessageDialog(options => showMessageDialog(options));
  window.downloader.messageDialogReady?.();
}

document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close], #st-pl-close, #st-pl-cancel');
  if (closeBtn) {
    const dlg = closeBtn.closest('dialog');
    if (dlg) {
      dlg.close();
      dlg.removeAttribute('open');
    }
  }
});


function createContextMenu() {
  let menu = document.getElementById("idm-context-menu");
  if (!menu) {
    menu = document.createElement("div");
    menu.id = "idm-context-menu";
    menu.className = "download-context-menu";
    document.body.appendChild(menu);
    document.addEventListener("click", () => { menu.style.display = "none"; });
  }
  return menu;
}

function showDownloadContextMenu(x, y, d) {
  const menu = createContextMenu();
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Download actions');
  const status = statusOf(d);
  const items = [
    { label: "Open", disabled: status !== "completed", action: () => call("openFile", d.path || d.targetPath || (d.saveDirectory && d.filename ? (d.saveDirectory + "/" + d.filename) : "")) },
    { label: "Open folder", disabled: !(d.path || d.targetPath || d.saveDirectory), action: () => call("revealFile", d.path || d.targetPath || (d.saveDirectory && d.filename ? (d.saveDirectory + "/" + d.filename) : "")) },
    { type: "separator" },
    { label: "Resume", disabled: !canResume(d), action: () => performAction(d, "resume") },
    { label: "Stop", disabled: !canPause(d), action: () => performAction(d, "pause") },
    { label: "Redownload", action: () => performAction(d, "redownload") },
    { type: "separator" },
    { label: "Delete from list", action: () => performAction(d, "remove") },
    { label: "Delete completion file", disabled: status !== "completed", action: async () => {
      if (await window.confirmDialog({ title: "Delete file from disk?", message: `Are you sure you want to delete "${d.filename}" from disk?` })) performAction(d, "deleteFile");
    }},
    { type: "separator" },
    { label: "Properties", action: () => showDetails(d.id) }
  ];

  menu.replaceChildren();
  const focusable = [];
  items.forEach(item => {
    if (item.type === "separator") {
      const sep = document.createElement("div");
      sep.setAttribute('role', 'separator');
      sep.className = "context-menu-separator";
      menu.appendChild(sep);
      return;
    }
    const row = document.createElement("div");
    row.setAttribute('role', 'menuitem');
    row.tabIndex = item.disabled ? -1 : 0;
    row.setAttribute('aria-disabled', String(Boolean(item.disabled)));
    row.textContent = item.label;
    row.className = "context-menu-item";
    if (!item.disabled) {
      focusable.push(row);
      row.addEventListener("mouseenter", () => { row.focus(); });
      row.addEventListener("click", () => { menu.style.display = "none"; item.action(); });
      row.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); menu.style.display = "none"; item.action(); }
      });
    }
    menu.appendChild(row);
  });
  // Arrow keys move between items; Escape closes the menu.
  menu.onkeydown = event => {
    if (event.key === "Escape") { menu.style.display = "none"; return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!focusable.length) return;
    const idx = focusable.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? (idx + 1) % focusable.length : (idx <= 0 ? focusable.length - 1 : idx - 1);
    focusable[next].focus();
  };

  menu.style.left = `${Math.min(x, window.innerWidth - 190)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 260)}px`;
  menu.style.display = "block";
  focusable[0]?.focus();
}


function expandWildcards(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const result = [];
  const pattern = /\[(\d+)-(\d+)\]/;
  for (const line of lines) {
    const match = line.match(pattern);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = parseInt(match[2], 10);
      const pad = match[1].length;
      const step = start <= end ? 1 : -1;
      for (let i = start, count = 0; count < 100 && (step > 0 ? i <= end : i >= end); i += step, count++) {
        result.push(line.replace(pattern, String(i).padStart(pad, "0")));
      }
    } else {
      result.push(line);
    }
  }
  return result;
}


// Updates go through the main process (downloader:checkForUpdates) only,
// so the renderer never hardcodes a repo or a version (H6/H7).


// --- Storage & Media Grabber Enhancements ---
(function() {
  // ক্যাটাগরি পরিবর্তনের সাথে সাথে স্বয়ংক্রিয় সাব-ফোল্ডার পাথ সেট করা
  window.updateCategoryFolder = function(category) {
    const dirInput = document.getElementById('add-directory');
    if (!dirInput) return;
    const map = {
      'Video': 'Video',
      'Audio': 'Audio',
      'Archives': 'Compressed',
      'Documents': 'Documents',
      'Programs': 'Programs'
    };
    if (!category || !map[category]) return;
    // A remembered folder for this category wins over the automatic one.
    try {
      if (state?.settings?.categoryDirectories?.[category]) return;
    } catch (e) { /* state not initialised yet */ }
    const baseDir = (localStorage.getItem('st-base-download-dir') || dirInput.value || '').replace(/[\\/]+$/, '');
    if (!baseDir) return;
    const sep = baseDir.includes('\\') ? '\\' : '/';
    const lastSegment = baseDir.split(/[\\/]/).pop();
    const knownFolders = new Set(Object.values(map));
    const cleanBase = knownFolders.has(lastSegment)
      ? baseDir.slice(0, baseDir.length - lastSegment.length).replace(/[\\/]+$/, '')
      : baseDir;
    dirInput.value = `${cleanBase}${sep}${map[category]}`;
    localStorage.setItem('st-base-download-dir', cleanBase);
  };

  // সোশ্যাল মিডিয়া লিংক ডিটেকশন (Facebook, Instagram, TikTok)
  window.isSocialMediaUrl = function(url) {
    if (!url) return false;
    return /facebook\.com|fb\.watch|instagram\.com|tiktok\.com/i.test(url);
  };

  // ডুপ্লিকেট চেকার (M8): the live download list, by URL first, then filename.
  // The browser-intercepted item being reviewed is already in the list with
  // the same URL; it must not count as a duplicate of itself, or every
  // intercepted download asks "Add it again anyway?" before it can start.
  window.checkDuplicateDownload = function(url, filename) {
    const norm = String(url || '').trim();
    if (!norm) return false;
    const others = (state?.downloads || []).filter(d => d.id !== pendingReviewId);
    if (others.some(d => d.url === norm)) return true;
    if (filename) return others.some(d => d.filename === filename);
    return false;
  };

  // M10: file-name validation — illegal chars, reserved names, trailing
  // dot/space, length, and the Windows MAX_PATH limit for the full save path.
  window.validateFilename = function(name, directory) {
    if (!name) return null;
    if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return 'The file name cannot contain < > : " / \\ | ? * or control characters.';
    if (/[. ]$/.test(name)) return 'The file name cannot end with a dot or a space.';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return `"${name}" is a reserved Windows file name.`;
    if (name.length > 180) return 'The file name is too long (maximum 180 characters).';
    if (directory) {
      const full = String(directory).replace(/[\\/]+$/, '') + '/' + name;
      if (full.length > 260) return 'The full save path would exceed the Windows 260-character limit. Choose a shorter name or folder.';
    }
    return null;
  };

  window.addEventListener('DOMContentLoaded', () => {
    const catSelect = document.getElementById('download-category');
    if (catSelect) {
      catSelect.addEventListener('change', (e) => {
        window.updateCategoryFolder(e.target.value);
      });
    }

    const urlTextarea = document.getElementById('download-urls');
    if (urlTextarea) {
      urlTextarea.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        if (window.isSocialMediaUrl(val)) {
          if (catSelect) {
            catSelect.value = 'Video';
            window.updateCategoryFolder('Video');
          }
        }
      });
    }
  });
})();


// --- ST Download Manager Audio & Power Handler ---
(function() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let audioCtx = null;

  function getAudioContext() {
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  // প্রফেশনাল স্মুথ বেল/টিংক সাউন্ড (Success Chime)
  window.playSuccessChime = function() {
    if (localStorage.getItem('st-opt-sound') === 'false') return;
    try {
      const ctx = getAudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15); // A5
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.6);
    } catch(e) {}
  };

  // সফট এরর অ্যালার্ট সাউন্ড (Error Tone)
  window.playErrorAlert = function() {
    if (localStorage.getItem('st-opt-error-sound') === 'false') return;
    try {
      const ctx = getAudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(320, ctx.currentTime);
      osc.frequency.setValueAtTime(220, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.25, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.4);
    } catch(e) {}
  };

  // সেটিংস ডায়ালগ ওপেন হলে ভ্যালু লোড করা
  window.loadExtendedSettings = function() {
    // H8: only settings that are actually wired survive here. Auto-shutdown,
    // auto-cleanup and verify-integrity had no engine path, so their controls
    // were removed from Options instead of pretending to work.
    const map = {
      'setting-prevent-sleep': 'st-opt-sleep',
      'setting-notify-sound': 'st-opt-sound',
      'setting-error-sound': 'st-opt-error-sound'
    };
    for (const [id, key] of Object.entries(map)) {
      const el = document.getElementById(id);
      if (el) {
        const val = localStorage.getItem(key);
        if (val !== null) el.checked = (val === 'true');
      }
    }
  };

  // সেটিংস ডায়ালগ সেভ হলে ভ্যালু সংরক্ষণ করা
  window.saveExtendedSettings = function() {
    const ids = [
      ['setting-prevent-sleep', 'st-opt-sleep'],
      ['setting-notify-sound', 'st-opt-sound'],
      ['setting-error-sound', 'st-opt-error-sound']
    ];
    ids.forEach(([id, key]) => {
      const el = document.getElementById(id);
      if (el) localStorage.setItem(key, el.checked ? 'true' : 'false');
    });
    window.applyPreventSleep();
  };

  // H8: prevent-sleep is wired through preload -> IPC -> powerSaveBlocker.
  window.applyPreventSleep = async function() {
    if (!window.downloader || typeof window.downloader.powerManagement !== 'function') return;
    const enabled = localStorage.getItem('st-opt-sleep') !== 'false';
    try { await window.downloader.powerManagement({ preventSleep: enabled }); } catch (e) {}
  };

  window.addEventListener('DOMContentLoaded', () => {
    const sForm = document.getElementById('settings-form');
    if (sForm) {
      sForm.addEventListener('submit', () => window.saveExtendedSettings());
    }
    const optBtn = document.querySelector('[data-action="options"]') || document.querySelector('.tool[data-icon="options"]');
    if (optBtn) {
      optBtn.addEventListener('click', () => setTimeout(window.loadExtendedSettings, 50));
    }
  });
})();


// --- Theme Manager Controller ---
(function() {
  const currentTheme = localStorage.getItem('st-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', currentTheme);

  window.toggleAppTheme = function() {
    const now = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = now === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('st-theme', next);
    const btn = document.getElementById('st-theme-toggle');
    if (btn) btn.textContent = next === 'dark' ? '🌙 Dark' : '☀️ Light';
  };

  function mountButton() {
    if (document.getElementById('st-theme-toggle')) return;
    const btn = document.createElement('button');
    btn.id = 'st-theme-toggle';
    btn.type = 'button';
    btn.textContent = currentTheme === 'dark' ? '🌙 Dark' : '☀️ Light';
    btn.onclick = window.toggleAppTheme;
    document.body.appendChild(btn);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountButton);
  } else {
    mountButton();
  }
})();


// --- Playlist Selector Modal ---
(function initPlaylistModal() {
  if (document.getElementById('st-playlist-dlg')) return;
  const dlg = document.createElement('dialog');
  dlg.id = 'st-playlist-dlg';
  dlg.style.cssText = `
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    padding: 0;
    background: var(--bg-window);
    color: var(--text-main);
    width: 620px;
    max-width: 94vw;
    box-shadow: 0 20px 40px rgba(0, 0, 0, 0.25);
    font-family: inherit;
    outline: none;
    z-index: 100001;
    overflow: hidden;
  `;
  dlg.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 18px;border-bottom:1px solid var(--border-subtle);background:var(--bg-sidebar);">
      <span style="font-weight:600;font-size:13.5px;color:var(--text-main);">Playlist Video Selector</span>
      <span id="st-pl-count" style="font-size:11.5px;color:var(--text-muted);font-weight:500;"></span>
    </div>
    <div style="padding:16px 18px;display:flex;flex-direction:column;gap:12px;">
      <div>
        <div id="st-pl-title" style="font-size:12px;font-weight:600;color:var(--primary);background:var(--bg-hover);border:1px solid var(--border-strong);padding:8px 12px;border-radius:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Loading playlist...</div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
        <button id="st-pl-toggle-all" type="button" class="small-button" style="height:26px;font-size:11.5px;">Select / Deselect All</button>
        <span style="color:var(--text-muted);font-size:11.5px;">Check videos to download</span>
      </div>
      <div id="st-pl-list" style="height:260px;max-height:260px;overflow-y:auto;background:var(--bg-window);border:1px solid var(--border-strong);border-radius:6px;padding:8px;font-size:12px;margin-bottom:10px;">
        <div style="padding:20px;text-align:center;color:var(--text-muted);">Scanning playlist items...</div>
      </div>
      <div style="background:var(--bg-sidebar);padding:10px 14px;border-radius:8px;border:1px solid var(--border-subtle);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <label style="font-size:12px;font-weight:600;color:var(--text-secondary);">Available Formats (Live from video):</label>
          <span id="st-pl-q-status" style="font-size:11px;color:var(--text-muted);">Fetching formats...</span>
        </div>
        <select id="st-pl-quality" style="width:100%;height:32px;background:var(--bg-window);border:1px solid var(--border-strong);border-radius:6px;font-size:12px;color:var(--text-main);outline:none;padding:0 8px;">
          <option>Loading original video qualities...</option>
        </select>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;background:var(--bg-sidebar);border-top:1px solid var(--border-subtle);">
      <button id="st-pl-cancel" type="button" class="button" style="min-width:80px;">Cancel</button>
      <button id="st-pl-download" type="button" class="button primary" style="min-width:140px;">Download Selected</button>
    </div>
  `;
  document.body.appendChild(dlg);
})();

// H9: build <option> elements with textContent — never innerHTML from data.
function setPlaylistOptions(select, options) {
  select.replaceChildren();
  for (const opt of options) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (opt.isAudio) el.dataset.isAudio = 'true';
    select.append(el);
  }
}
function defaultFormatOptions() {
  return [
    { value: '', label: 'Best Available Video' },
    { value: 'audio', label: 'Audio Only (MP3)', isAudio: true }
  ];
}

window.promptPlaylistVideos = async function(playlistUrl) {
  const dlg = document.getElementById('st-playlist-dlg');
  const title = document.getElementById('st-pl-title');
  const countSpan = document.getElementById('st-pl-count');
  const list = document.getElementById('st-pl-list');
  const qSelect = document.getElementById('st-pl-quality');
  const qStatus = document.getElementById('st-pl-q-status');
  const btnToggle = document.getElementById('st-pl-toggle-all');
  const btnDl = document.getElementById('st-pl-download');
  const btnCancel = document.getElementById('st-pl-cancel');

  title.textContent = 'Fetching playlist details...';
  countSpan.textContent = '';
  list.replaceChildren();
  { const scanning = document.createElement('div'); scanning.style.cssText = 'padding:10px;text-align:center;color:var(--text-muted);font-size:12px;'; scanning.textContent = 'Scanning playlist items...'; list.append(scanning); }
  qStatus.textContent = 'Waiting for playlist...';
  setPlaylistOptions(qSelect, [{ value: '', label: 'Please wait...' }]);
  btnDl.disabled = true;
  dlg.showModal();

  async function loadFormatsForUrl(targetUrl) {
    qStatus.textContent = 'Inspecting video formats...';
    setPlaylistOptions(qSelect, [{ value: '', label: 'Loading video qualities...' }]);
    try {
      const qRes = await call('fetchResolutions', targetUrl);
      if (qRes && qRes.ok && qRes.formats && qRes.formats.length > 0) {
        setPlaylistOptions(qSelect, qRes.formats.map(f => ({ value: f.id, label: f.label, isAudio: f.isAudio })));
        qStatus.textContent = 'Formats loaded';
      } else {
        setPlaylistOptions(qSelect, defaultFormatOptions());
        qStatus.textContent = 'Default formats';
      }
    } catch (e) {
      setPlaylistOptions(qSelect, defaultFormatOptions());
      qStatus.textContent = 'Default formats';
    }
  }

  return new Promise(async (resolve) => {
    let settled = false;
    const settle = value => { if (!settled) { settled = true; resolve(value); } };
    dlg.addEventListener('close', () => settle(null), { once: true });
    btnCancel.onclick = () => { dlg.close(); settle(null); };

    try {
      const res = await call('fetchPlaylist', playlistUrl);
      if (res && res.ok && res.items && res.items.length > 0) {
        title.textContent = res.title || 'Playlist Items';
        countSpan.textContent = res.items.length + ' videos found';
        list.replaceChildren();

        res.items.forEach((item, idx) => {
          const row = document.createElement('label');
          row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 6px;border-bottom:1px solid var(--border-subtle);color:var(--text-main);cursor:pointer;font-size:12px;';
          const chk = document.createElement('input');
          chk.type = 'checkbox'; chk.className = 'st-pl-chk'; chk.value = item.url; chk.checked = true; chk.style.cssText = 'cursor:pointer;';
          const num = document.createElement('span');
          num.style.cssText = 'color:var(--text-secondary);font-weight:600;width:24px;'; num.textContent = `#${item.index}`;
          const titleSpan = document.createElement('span');
          titleSpan.style.cssText = 'flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
          titleSpan.title = item.title; titleSpan.textContent = item.title;
          row.append(chk, num, titleSpan);
          row.addEventListener('click', (ev) => {
            if (ev.target.tagName !== 'INPUT') {
              loadFormatsForUrl(item.url);
            }
          });
          list.appendChild(row);
        });

        // তালিকার প্রথম ভিডিওর আসল কোয়ালিটি ফেচ করা
        await loadFormatsForUrl(res.items[0].url);

        btnDl.disabled = false;
        let allChecked = true;
        btnToggle.onclick = () => {
          allChecked = !allChecked;
          list.querySelectorAll('.st-pl-chk').forEach(cb => cb.checked = allChecked);
        };

        btnDl.onclick = () => {
          const selected = [];
          list.querySelectorAll('.st-pl-chk:checked').forEach(cb => selected.push(cb.value));
          const opt = qSelect.selectedOptions[0];
          const isAudio = opt ? opt.dataset.isAudio === 'true' : false;
          const formatVal = qSelect.value;
          dlg.close();
          settle(selected.length > 0 ? { urls: selected, format: formatVal, isAudio: isAudio } : null);
        };
      } else {
        dlg.close();
        settle({ urls: [playlistUrl] });
      }
    } catch(e) {
      dlg.close();
      settle({ urls: [playlistUrl] });
    }
  });
};
window.promptVideoQuality = async function(url) {
  const dlg = document.getElementById('st-quality-dlg');
  const title = document.getElementById('st-q-title');
  const select = document.getElementById('st-q-select');
  const btnDl = document.getElementById('st-q-download');
  const btnCancel = document.getElementById('st-q-cancel');

  title.textContent = 'Fetching video formats...';
  setPlaylistOptions(select, [{ value: '', label: 'Loading formats...' }]);
  btnDl.disabled = true;
  dlg.showModal();

  return new Promise(async (resolve) => {
    let settled = false;
    const settle = value => { if (!settled) { settled = true; resolve(value); } };
    dlg.addEventListener('close', () => settle(null), { once: true });
    btnCancel.onclick = () => { dlg.close(); settle(null); };

    try {
      const res = await call('fetchResolutions', url);
      if (res && res.ok && res.formats && res.formats.length > 0) {
        title.textContent = res.title || 'Choose Quality';
        setPlaylistOptions(select, res.formats.map(f => ({ value: f.id, label: f.label, isAudio: f.isAudio })));
        btnDl.disabled = false;
        btnDl.onclick = () => {
          const opt = select.selectedOptions[0];
          dlg.close();
          settle({ ok: true, format: opt.value, isAudio: opt.dataset.isAudio === 'true' });
        };
      } else {
        dlg.close();
        settle({ ok: true, direct: true });
      }
    } catch(e) {
      dlg.close();
      settle({ ok: true, direct: true });
    }
  });
};

// --- Quality Selector Modal Injection ---
(function() {
  const dlg = document.createElement("dialog");
  dlg.id = "st-quality-dlg";
  dlg.style.cssText = "border:1px solid var(--border-strong);border-radius:6px;padding:16px;background:var(--bg-window);color:var(--text-main);z-index:99999;box-shadow:0 8px 24px rgba(0,0,0,0.6);min-width:340px;";
  dlg.innerHTML = `<h4 id="st-q-title" style="margin:0 0 10px 0;font-size:13px;color:var(--primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px;">Fetching video info...</h4>
    <div style="margin-bottom:12px;">
      <label style="display:block;margin-bottom:5px;font-size:11px;color:var(--text-secondary);">Select Resolution / Format:</label>
      <select id="st-q-select" style="width:100%;padding:6px;background:var(--bg-window);color:var(--text-main);border:1px solid var(--border-strong);border-radius:4px;outline:none;"></select>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button id="st-q-cancel" type="button" style="padding:4px 10px;background:var(--bg-sidebar);color:var(--text-main);border:1px solid var(--border-strong);border-radius:3px;cursor:pointer;">Cancel</button>
      <button id="st-q-download" type="button" style="padding:4px 12px;background:#0369a1;color:#fff;border:none;border-radius:3px;cursor:pointer;">Download</button>
    </div>`;
  document.body.appendChild(dlg);
})();

// H8: askVideoQuality is wired to the same IPC quality picker the add form
// uses (downloader:fetchResolutions). The old version called a
// window.electronAPI that does not exist, so it always silently failed.
window.askVideoQuality = function(videoUrl) {
  return window.promptVideoQuality(videoUrl);
};

'use strict';
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const api = window.downloader;
const progressMode = new URLSearchParams(location.search).get('progress');
if(progressMode)document.body.classList.add('progress-window');
let state = { downloads: [], settings: {}, integration: {} }, selectedId = null, detailId = null, filter = 'all', category = '', searchTerm = '', sort = 'createdAt', ascending = false, visibleDownloads = [], toastTimer, unsubscribe, unsubscribeCommands;
let seenCompletedIds = new Set(), seenFailedIds = new Set(), firstSnapshotSeen = false;
const selectedIds = new Set();
const pending = new Set();
let pendingReviewId = null;
let selectionDrag = null, suppressRowClick = false;
const dismissedReviews = new Set();
const iconPaths = {
  add:['M5 9h8l2-3h6l2 3h6v20H5z','M17 13v12M11 19h12'],
  resume:['M16 2a14 14 0 1 0 0 28a14 14 0 0 0 0-28','M16 8v16M10 18l6 6 6-6'],
  stop:['M9 17V8a2 2 0 0 1 4 0v8V4a2 2 0 0 1 4 0v12V6a2 2 0 0 1 4 0v11V10a2 2 0 0 1 4 0v12q0 8-9 8h-1q-4 0-7-5L3 18q-2-4 2-4z'],
  stopall:['M9 17V8a2 2 0 0 1 4 0v8V4a2 2 0 0 1 4 0v12V6a2 2 0 0 1 4 0v11V10a2 2 0 0 1 4 0v12q0 8-9 8h-1q-4 0-7-5L3 18q-2-4 2-4z'],
  delete:['M5 7h22M12 7V3h8v4M7 10l2 20h14l2-20M13 12v14M19 12v14'],
  clear:['M5 6h22l-2 24H7zM12 6V3h8v3','M10 17l5 5 8-11'],
  options:['M16 3l2 4 4 1 4-2 4 6-3 3v4l3 3-4 6-4-2-4 1-2 4h-7l-2-4-4-1-4 2-4-6 3-3v-4l-3-3 4-6 4 2 4-1 2-4z','M16 11a5 5 0 1 0 0 10a5 5 0 0 0 0-10'],
  clock:['M16 4a13 13 0 1 0 0 26a13 13 0 0 0 0-26','M6 5 3 2M26 5l3-3M16 9v8l6-6'],
  startqueue:['M2 2h23v24H2zM7 7h23v23H7z','M22 12v18M16 24l6 6 6-6'],
  stopqueue:['M2 2h23v24H2zM7 7h23v23H7z','M19 18h12v13H19z'],
  browser:['M16 3a13 13 0 1 0 0 26a13 13 0 0 0 0-26','M3 16h26M16 3c-8 8-8 18 0 26M16 3c8 8 8 18 0 26M6 8h20M6 24h20']
};
for (const button of $$('[data-icon]')) { const svg = document.createElementNS('http://www.w3.org/2000/svg','svg'); svg.setAttribute('viewBox','0 0 34 34'); svg.setAttribute('aria-hidden','true'); for (const data of iconPaths[button.dataset.icon] || []) { const path = document.createElementNS('http://www.w3.org/2000/svg','path'); path.setAttribute('d',data); svg.append(path); } button.prepend(svg); }
function element(tag,className,text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
// Browser registration stays local and is performed by the trusted desktop bridge.
const registrationForm = element('form','registration-form');
const registrationFieldset = element('fieldset');
registrationFieldset.append(element('legend','','Connect browser'));
const browserLine = element('div','form-line');
const browserLabel = element('label','','Browser:'); browserLabel.htmlFor = 'register-browser';
const browserSelect = element('select'); browserSelect.id = 'register-browser';
for (const browser of ['Chrome','Edge','Brave','Opera','Opera GX','Firefox']) browserSelect.append(element('option','',browser));
browserLine.append(browserLabel,browserSelect);
const idLine = element('div','form-line'); const idLabel = element('label','','Extension ID:'); idLabel.htmlFor = 'register-extension-id';
const idInput = element('input'); idInput.id = 'register-extension-id'; idInput.required = true; idInput.spellcheck = false;
idLine.append(idLabel,idInput);
const registerButton = element('button','button','Connect'); registerButton.type = 'submit';
const registrationResult = element('p','registration-result'); registrationResult.id = 'registration-result'; registrationResult.setAttribute('role','status');
registrationFieldset.append(browserLine,idLine,registerButton,registrationResult); registrationForm.append(registrationFieldset);
$('.setup-steps').after(registrationForm);
registrationForm.addEventListener('submit',async event => { event.preventDefault(); registerButton.disabled = true; registrationResult.textContent = ''; try { const result = await call('registerBrowser',{browser:browserSelect.value,extensionId:idInput.value.trim()}); if (result?.extensionPath) $('#extension-path').value = result.extensionPath; registrationResult.dataset.error = 'false'; registrationResult.textContent = 'Browser connected. Reload the extension, then try a download.'; } catch (error) { registrationResult.dataset.error = 'true'; registrationResult.textContent = messageOf(error); } finally { registerButton.disabled = false; } });
const rememberLabel = element('label','checkbox-label'); const rememberInput = element('input'); rememberInput.type = 'checkbox'; rememberInput.id = 'remember-category-path'; rememberInput.disabled = true; rememberLabel.append(rememberInput,document.createTextNode('Remember this folder for the selected category'));
$('#add-directory').closest('.form-line').after(rememberLabel);
const integrationHelp = $$('.field-help',$('#integration-dialog'));
if (integrationHelp.length) integrationHelp[integrationHelp.length - 1].textContent = 'Video choices open Download File Info, then a separate progress window. Supported HLS videos can be saved as MP4, including separate audio tracks. MP3 is offered when an audio track is detected.';
const manualConnection = element('details'); manualConnection.append(element('summary','','Manual connection command'),$('#registration-command'));
const connectionStep = $$('.setup-steps li')[2]; connectionStep.replaceChildren(document.createTextNode('Copy the extension ID shown by your browser and enter it below. Click Connect, then reload the extension.'));
registrationForm.after(manualConnection);
registrationForm.hidden = true;
manualConnection.hidden = true;
$('.setup-steps').hidden = true;
const automaticConnection = element('p','connection-status','Checking installed browsers…');
automaticConnection.id = 'automatic-connection';
registrationForm.before(automaticConnection);
const retryConnection = element('button','button','Refresh browsers');
retryConnection.type = 'button'; retryConnection.addEventListener('click',()=>openIntegration());
automaticConnection.after(retryConnection);
const installHelp = element('section');
installHelp.append(element('p','','The browser extension adds “Download this video” buttons to web videos. It is included with ST Download Manager. Follow these steps once for each browser you use.'));
const setupActions = element('div','transfer-buttons');
for (const browser of ['Chrome','Edge','Brave','Opera','Opera GX','Firefox']) {
  const button = element('button','button',`Open ${browser} extensions`); button.type = 'button';
  button.addEventListener('click',async()=>{try{await call('browserSetup',{action:'open',browser});}catch(error){notify(messageOf(error),true);}});
  setupActions.append(button);
}
installHelp.append(setupActions);
const steps = element('ol');
for(const text of [
  'Here in ST Download Manager, click Copy extension folder path above. This copies the location of the included browser extension, not your download folder.',
  'Click the button for your browser above. The browser opens its Extensions page.',
  'On that browser page, turn on Developer mode. In Edge, you may need to expand the left menu to find it.',
  'Click Load unpacked on the Extensions page. A Windows folder selection window opens.',
  'In that folder selection window, press Ctrl+L to select its address bar at the top. Press Ctrl+V to paste the copied extension folder path, then press Enter. Do not paste into the browser’s web address bar or the Search box.',
  'Click Select Folder (or Select) in the Windows window. Select the extension folder itself; do not select an individual file or its icons subfolder.',
  'Check that ST Download Manager Integration appears on the browser’s Extensions page and is switched on. Return here and wait for the connection message, then refresh your video page and play the video.'
]) steps.append(element('li','',text));
const extensionFolderLabel=element('label','','Included browser extension folder:');extensionFolderLabel.htmlFor='extension-path';
const extensionFolderInput = $('#extension-path');
const folderActions = element('div','transfer-buttons');
for(const [label,action] of [['Copy extension folder path','copy'],['Show extension folder','folder']]) {
  const button = element('button','button',label); button.type='button';
  button.addEventListener('click',async()=>{try{await call('browserSetup',{action});if(action==='copy')notify('Extension folder path copied. In the Windows window opened by Load unpacked, press Ctrl+L, Ctrl+V, then Enter.');}catch(error){notify(messageOf(error),true);}});
  folderActions.append(button);
}
installHelp.classList.add('browser-setup-guide');
installHelp.append(extensionFolderLabel,extensionFolderInput,folderActions,setupActions,steps); retryConnection.after(installHelp);
let setupPolling = false;
const setupPoll = setInterval(async()=>{
  if(progressMode || !$('#integration-dialog').open || setupPolling)return;
  setupPolling=true;
  try { const info=await call('integration'); extensionVersionNote(info); $('#extension-path').value=info.extensionPath || ''; automaticConnection.textContent=info.connectionError ? `Setup needs attention: ${info.connectionError}` : info.connectedBrowsers?.length ? `${connectedBrowsersText(info)}. Browser downloads will be sent to ST Download Manager automatically. Refresh your video page to see Download this video.` : 'Waiting for you to add the extension. We will connect it automatically.'; }
  catch(error){automaticConnection.textContent=messageOf(error);}finally{setupPolling=false;}
},3000);
window.addEventListener('beforeunload',()=>clearInterval(setupPoll));
const completionActions=element('div','transfer-buttons');completionActions.id='download-complete-actions';completionActions.hidden=true;
for(const [label,action] of [['Open','open'],['Open with…','openWith'],['Open folder','reveal'],['Close','close']]){const button=element('button','button',label);button.type='button';button.addEventListener('click',()=>action==='close'?$('#details-dialog').close():performAction(detailDownload(),action));completionActions.append(button);}
const completedPanel=element('section','completed-panel');
const completedSummary=element('div','completed-summary');
completedPanel.append(completedSummary);
const completedFields={};
for(const [key,label] of [['url','Address'],['path','The file saved as']]){
  const fieldLabel=element('label','completed-field',label),input=element('input');
  input.readOnly=true; input.setAttribute('aria-label',label);fieldLabel.append(input);completedPanel.append(fieldLabel);completedFields[key]=input;
}
completedPanel.append(completionActions);
const suppressLabel=element('label','checkbox-label'),suppressCompletion=element('input');suppressCompletion.type='checkbox';
suppressLabel.append(suppressCompletion,document.createTextNode("Don't show this dialog again"));completedPanel.append(suppressLabel);
suppressCompletion.addEventListener('change',async()=>{try{await call('settings',{hideCompletionDialog:suppressCompletion.checked});}catch(error){suppressCompletion.checked=!suppressCompletion.checked;notify(messageOf(error),true);}});
$('#details-dialog').append(completedPanel);
const renderTransferDetails=renderDetails;
renderDetails=function(){
  renderTransferDetails();
  const d = detailDownload();
  const dlg = $('#details-dialog');
  if (d && statusOf(d) === 'completed') {
    dlg.classList.add('is-complete');
  } else {
    dlg.classList.remove('is-complete');
  }
  if (!d || statusOf(d) !== 'completed') return;
  completedSummary.replaceChildren(element('span','completed-icon','✓'),element('div','',`Download complete\nDownloaded ${bytes(d.total||d.downloaded)} (${Math.round(d.total||d.downloaded||0)} Bytes)`));
  completedFields.url.value=d.url||'';completedFields.path.value=d.path||'';
  suppressCompletion.checked=state.settings.hideCompletionDialog===true;
};
function numeric(value) { const result = Number(value); return Number.isFinite(result) && result > 0 ? result : 0; }
function statusOf(d) { const value = String(d.status || 'queued').toLowerCase(); return ({active:'downloading',running:'downloading',probing:'connecting',complete:'completed',done:'completed',error:'failed',canceled:'cancelled',pending:'queued'})[value] || value; }
function categoryOf(d) { const value = String(d.category || '').toLowerCase(); if (/video/.test(value)) return 'Video'; if (/audio|music/.test(value)) return 'Audio'; if (/doc|text/.test(value)) return 'Documents'; if (/arch|compress/.test(value)) return 'Archives'; if (/program/.test(value)) return 'Programs'; return 'Other'; }
function bytes(value) { const size = numeric(value); if (!size) return '0 B'; const power = Math.min(4,Math.floor(Math.log(size) / Math.log(1024))); return `${(size / 1024 ** power).toFixed(power ? 2 : 0)} ${['B','KB','MB','GB','TB'][power]}`; }
function date(value) { if (!value) return ''; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleString([],{dateStyle:'short',timeStyle:'short'}); }
function timeLeft(d) { const total=numeric(d.total)||numeric(d.streamProgress?.estimatedBytes); if (!total || !numeric(d.speed)) return ''; const seconds=Math.max(0,Math.ceil((total-numeric(d.downloaded))/numeric(d.speed))); return ((!d.total||d.estimated)?'≈ ':'')+duration(seconds); }
function sizeLabel(d) { return numeric(d.total)?(d.estimated?'≈ ':'')+bytes(d.total):d.streamProgress?.estimatedBytes?'≈ '+bytes(d.streamProgress.estimatedBytes):d.kind==='hls'?'Calculating from segments…':'Not supplied by server'; }
function duration(seconds) { return seconds < 60 ? `${Math.ceil(seconds)} sec` : seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${Math.floor(seconds / 3600)} hr ${Math.floor(seconds % 3600 / 60)} min`; }
function percentage(d) { return statusOf(d) === 'completed' ? 100 : numeric(d.total) ? Math.min(100,numeric(d.downloaded) / numeric(d.total) * 100) : d.streamProgress?.total ? d.streamProgress.completed/d.streamProgress.total*100 : null; }
function messageOf(error) { return error?.message || String(error || 'The operation failed.'); }
let lastToastError = '';
function notify(message,error = false) {
  clearTimeout(toastTimer);
  $('#toast-text').textContent = message;
  $('#toast').dataset.error = String(error);
  $('#toast').hidden = false;
  const copyBtn = $('#copy-toast-error');
  if (copyBtn) copyBtn.hidden = !error;
  if (error) { lastToastError = message; /* L5: error toasts stay until dismissed. */ }
  else toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 7000);
}
async function call(method,...args) { if (!api || typeof api[method] !== 'function') throw new Error('The download service is unavailable. Restart ST Download Manager.'); const result = await api[method](...args); if (result?.error && !result.downloads) throw new Error(typeof result.error === 'string' ? result.error : result.error.message || 'The request failed.'); return result; }
function acceptSnapshot(snapshot) { if (!snapshot || !Array.isArray(snapshot.downloads)) return; state = {downloads:snapshot.downloads,settings:snapshot.settings || state.settings,integration:snapshot.integration || state.integration,version:snapshot.version || state.version};
  // H6: the About/update dialogs show this single version source.
  const aboutVersion = $('#about-version');
  if (aboutVersion && state.version) aboutVersion.textContent = `v${state.version}`;
  // H8: chimes are wired to real completion/failure transitions, not settings alone.
  const completedNow = new Set(state.downloads.filter(d => statusOf(d) === 'completed').map(d => d.id));
  const failedNow = new Set(state.downloads.filter(d => statusOf(d) === 'failed').map(d => d.id));
  if (firstSnapshotSeen) {
    for (const id of completedNow) if (!seenCompletedIds.has(id)) window.playSuccessChime?.();
    for (const id of failedNow) if (!seenFailedIds.has(id)) window.playErrorAlert?.();
  }
  seenCompletedIds = completedNow; seenFailedIds = failedNow; firstSnapshotSeen = true; const valid=new Set(state.downloads.map(d=>d.id)); for(const id of selectedIds)if(!valid.has(id))selectedIds.delete(id); if (!valid.has(selectedId)) selectedId = selectedIds.values().next().value || null; $('#download-list').setAttribute('aria-busy','false'); $('#connection-label').textContent = 'Connected'; render(); if (progressMode) {
    const d = state.downloads.find(item => item.id === progressMode);
    if (d) {
      if (d.needsReview && !dismissedReviews.has(d.id)) {
        if (!$$('dialog[open]').length) openReview(d.id);
      } else {
        if (detailId !== progressMode || !$('#details-dialog').open) {
          showDetails(progressMode);
        } else {
          renderDetails();
        }
      }
    }
  } else if (!$$('dialog[open]').length) {
    const review = state.downloads.find(d => d.needsReview && !dismissedReviews.has(d.id));
    if (review && !dismissedReviews.has(review.id) && !$$('dialog[open]').length) openReview(review.id);
  } }
async function refresh() { acceptSnapshot(await call('snapshot')); }
function selected() { return state.downloads.find(d => d.id === selectedId); }
function canResume(d) { return d && !d.needsReview && ['paused','queued','scheduled','failed','cancelled'].includes(statusOf(d)); }
function canPause(d) { return d && !d.needsReview && ['downloading','connecting','queued','scheduled','assembling'].includes(statusOf(d)); }
function matches(d) { const status = statusOf(d); if (filter === 'completed' && status !== 'completed') return false; if (filter === 'unfinished' && status === 'completed') return false; if (filter === 'queued' && !['queued','scheduled','paused'].includes(status)) return false; if (category && categoryOf(d) !== category) return false; return !searchTerm || `${d.filename || ''} ${d.url || ''}`.toLowerCase().includes(searchTerm); }
function paintSelection() { $$('.download-row').forEach(row => { const active=selectedIds.has(row.dataset.id); row.classList.toggle('selected',active); row.setAttribute('aria-selected',String(active)); }); updateControls(); }
function selectDownload(id,{additive=false,toggle=false}={}) { if(!additive)selectedIds.clear(); if(toggle&&selectedIds.has(id))selectedIds.delete(id); else if(id)selectedIds.add(id); selectedId=selectedIds.has(id)?id:(selectedIds.values().next().value||null); paintSelection(); }
function rowFor(d) { const status = statusOf(d), percent = percentage(d); const row = element('tr','download-row'); row.dataset.id = d.id; row.dataset.status = status; row.classList.toggle('selected',selectedIds.has(d.id)); row.setAttribute('aria-selected',String(selectedIds.has(d.id))); const nameCell = element('td'); nameCell.title = d.filename || d.url; const name = element('span','file-name'); name.append(element('span','file-type-icon',status === 'completed' ? '✓' : status === 'failed' ? '!' : '↓'),element('span','',d.filename || 'Preparing file…')); nameCell.append(name); const names = {completed:'Complete',downloading:percent === null ? 'Receiving data…' : `${percent.toFixed(2)}%`,connecting:'Connecting…',assembling:'Finalizing…',queued:'Queued',scheduled:'Scheduled',paused:'Stopped',cancelled:'Cancelled',failed:'Error'}; const statusCell = element('td',`row-status ${status}`,names[status] || status); statusCell.title = d.error || names[status] || status; const description = d.description || d.error || d.notice || (d.scheduledAt && status === 'scheduled' ? `Starts ${date(d.scheduledAt)}` : ''); const descriptionCell = element('td','',description); descriptionCell.title = description; row.append(nameCell,element('td','',['queued','scheduled','paused'].includes(status) ? '✓' : ''),element('td','',sizeLabel(d)),statusCell,element('td','',status === 'downloading' ? timeLeft(d) : ''),element('td','',status === 'downloading' ? `${bytes(d.speed)}/sec` : ''),element('td','',date(d.lastTry || d.createdAt)),descriptionCell); row.addEventListener('click',event => {if(suppressRowClick)return;selectDownload(d.id,{additive:event.ctrlKey||event.metaKey,toggle:event.ctrlKey||event.metaKey});}); row.addEventListener('dblclick',() => showDetails(d.id)); row.addEventListener('contextmenu',event => { event.preventDefault(); selectDownload(d.id); showDownloadContextMenu(event.clientX, event.clientY, d); }); return row; }
function updateControls() { const d = selected(), busy = d && pending.has(d.id); $('#resume-selected').disabled = (!canResume(d) && !d?.needsReview) || busy; $('#stop-selected').disabled = !canPause(d) || busy; $('#remove-selected').disabled = !d || busy; $('#open-selected').disabled = !d || statusOf(d) !== 'completed'; $('#reveal-selected').disabled = !d; $('#details-selected').disabled = !d; $('#pause-all').disabled = !state.downloads.some(canPause); $('#stop-queue').disabled = $('#pause-all').disabled; $('#resume-all').disabled = !state.downloads.some(canResume); $('#remove-completed').disabled = !state.downloads.some(d => statusOf(d) === 'completed'); $('#scheduler-start').disabled = $('#resume-all').disabled; $('#scheduler-stop').disabled = $('#pause-all').disabled; }
function render() { visibleDownloads = state.downloads.filter(matches).sort((a,b) => { const result = sort === 'total' ? numeric(a.total) - numeric(b.total) : sort === 'createdAt' ? new Date(a.createdAt || 0) - new Date(b.createdAt || 0) : String(a[sort] || '').localeCompare(String(b[sort] || '')); return ascending ? result : -result; }); $('#download-list').replaceChildren(...visibleDownloads.map(rowFor)); $('#empty-state').hidden = visibleDownloads.length > 0; $('#empty-message').textContent = searchTerm ? 'No downloads match your search.' : 'No downloads to display.'; const complete = state.downloads.filter(d => statusOf(d) === 'completed').length; $('#list-count').textContent = `${visibleDownloads.length} ${visibleDownloads.length === 1 ? 'download' : 'downloads'}${state.downloads.length !== visibleDownloads.length ? ` of ${state.downloads.length}` : ''} (${complete} completed)`; $('#status-summary').textContent = `${bytes(state.downloads.reduce((sum,d) => sum + numeric(d.speed),0))}/sec`; updateControls(); if ($('#details-dialog').open || progressMode) { if (progressMode && !detailId) detailId = progressMode; renderDetails(); } if ($('#scheduler-dialog').open) renderScheduler(); }
async function performAction(d,action) { if (!d || pending.has(d.id)) return; if (action === 'remove' && !await window.confirmDialog({ title: 'Delete from list?', message: `Delete “${d.filename || 'this download'}” from the download list?`, detail: 'The downloaded file will remain on your PC.' })) return; pending.add(d.id); updateControls(); try { await call('action',{id:d.id,action}); await refresh(); } catch (error) { notify(messageOf(error),true); } finally { pending.delete(d.id); updateControls(); if ($('#details-dialog').open || progressMode) { if (progressMode && !detailId) detailId = progressMode; renderDetails(); } } }
async function bulkAction(action) { const downloads = state.downloads.filter(action === 'pause' ? canPause : d => canResume(d) && statusOf(d) !== 'scheduled'); const results = await Promise.allSettled(downloads.map(d => call('action',{id:d.id,action:action === 'resume' && ['failed','cancelled'].includes(statusOf(d)) ? 'retry' : action}))); const failures = results.filter(r => r.status === 'rejected'); if (failures.length) notify(`${failures.length} operation(s) failed: ${messageOf(failures[0].reason)}`,true); try { await refresh(); } catch (error) { notify(messageOf(error),true); } }
// L1: "Stop all" is not "pause + cancel": active downloads pause (resumable),
// downloads that have not started yet (queued/scheduled) are cancelled.
async function bulkStopAll() {
  const active = state.downloads.filter(canPause);
  const waiting = state.downloads.filter(d => ['queued', 'scheduled'].includes(statusOf(d)));
  const results = await Promise.allSettled([
    ...active.map(d => call('action', { id: d.id, action: 'pause' })),
    ...waiting.map(d => call('action', { id: d.id, action: 'cancel' }))
  ]);
  const failures = results.filter(r => r.status === 'rejected');
  if (failures.length) notify(`${failures.length} operation(s) failed: ${messageOf(failures[0].reason)}`, true);
  try { await refresh(); } catch (error) { notify(messageOf(error), true); }
}
async function removeCompleted() { const downloads = state.downloads.filter(d => statusOf(d) === 'completed'); if (!downloads.length || !await window.confirmDialog({ title: 'Delete completed downloads?', message: `Delete ${downloads.length} completed download(s) from the list?`, detail: 'The downloaded files will remain on your PC.' })) return; const results = await Promise.allSettled(downloads.map(d => call('action',{id:d.id,action:'remove'}))); const failures = results.filter(r => r.status === 'rejected'); if (failures.length) notify(messageOf(failures[0].reason),true); try { await refresh(); } catch (error) { notify(messageOf(error),true); } }
function showDialog(id) { const dialog = $(id); if (!dialog.open) dialog.showModal(); }
function openAdd(text = '',scheduled = '') { pendingReviewId = null; $('#add-error').hidden = true; $('#download-urls').value = text; $('#download-urls').readOnly = false; $('#download-filename').value = ''; $('#download-description').value = ''; $('#download-category').value = ''; rememberInput.checked = false; rememberInput.disabled = true; $('#download-schedule').value = scheduled; $('#add-directory').value = state.settings.defaultDirectory || ''; showDialog('#add-dialog'); $('#download-urls').focus(); }
$('#add-dialog').addEventListener('close', () => {
    if (pendingReviewId) {
      dismissedReviews.add(pendingReviewId);
      pendingReviewId = null;
    }
  });
function openReview(id) { if(!progressMode){call('openProgress',{id}).catch(e=>notify(messageOf(e),true));return;} document.body.classList.add('review-window'); document.title='Download File Info'; const d = state.downloads.find(item => item.id === id && item.needsReview); if (!d || (typeof dismissedReviews !== 'undefined' && dismissedReviews.has(id))) return; openAdd(d.url || ''); pendingReviewId = id; $('#download-urls').readOnly = true; $('#download-filename').value = d.filename || ''; $('#download-description').value = d.description || ''; $('#download-category').value = d.category || ''; rememberInput.disabled = !$('#download-category').value; $('#add-directory').value = d.directory || state.settings.defaultDirectory || ''; }
async function dismissReview() {
  const id = pendingReviewId;
  pendingReviewId = null;
  if (id) {
    dismissedReviews.add(id);
    try {
      await call('action', { id, action: 'remove' });
    } catch (e) {}
  }
  const addDlg = document.getElementById('add-dialog');
  if (addDlg && addDlg.open) {
    addDlg.close();
    addDlg.removeAttribute('open');
  }
  if (progressMode) {
    try { await call('closeProgress'); } catch (e) {}
  } else {
    await refresh();
  }
}
function showDetails(id) { if (state.downloads.find(d => d.id === id)?.needsReview) { openReview(id); return; } if(!progressMode){call('openProgress',{id}).catch(e=>notify(messageOf(e),true));return;} document.body.classList.remove('review-window'); detailId = id; $('#detail-speed-limit').value = state.settings.speedLimitKbps || 0; $('#notify-complete').checked = state.settings.notifyOnComplete !== false; $('#reveal-complete').checked = state.settings.revealOnComplete === true; $('#completion-result').textContent = ''; setDetailTab('status'); renderDetails(); showDialog('#details-dialog'); }
function renderDetails() { const d = state.downloads.find(d => d.id === detailId); if (!d) { $('#details-dialog').close(); return; } const status = statusOf(d), percent = percentage(d), content = $('#details-content'); $('#details-title').textContent = `${percent !== null ? `${Math.floor(percent)}% ` : ''}${d.filename || 'Download status'}`; try {
    const parsedUrl = new URL(d.url);
    $('#transfer-source').textContent = parsedUrl.origin + parsedUrl.pathname;
  } catch(e) {
    $('#transfer-source').textContent = d.url || '';
  } $('#transfer-source').title = d.url || ''; const names = {completed:'Complete',downloading:'Receiving data…',connecting:'Connecting…',paused:'Stopped',queued:'Queued',scheduled:'Scheduled',failed:'Error',cancelled:'Cancelled',assembling:'Finalizing…'}; const rows = [['Status',names[status] || status],['File size',sizeLabel(d)],['Downloaded',`${bytes(d.downloaded)}${percent !== null ? ` (${percent.toFixed(2)}%)` : ''}`],['Transfer rate',status === 'downloading' ? `${bytes(d.speed)}/sec` : '0 B/sec'],['Time left',status === 'downloading' ? timeLeft(d) || 'Estimating…' : '—'],['Resume capability',d.resumable === true ? 'Yes' : d.resumable === false ? 'No' : 'Checking…']]; if (numeric(d.duration)) rows.splice(1,0,['Video duration',`${Math.floor(d.duration/60)} min ${Math.floor(d.duration%60)} sec`]); if(d.streamProgress?.total&&status!=='completed')rows.push(['Segments',`${d.streamProgress.completed} / ${d.streamProgress.total}`]); if (d.scheduledAt && status === 'scheduled') rows.push(['Start at',date(d.scheduledAt)]); if (d.notice) rows.push(['Note',d.notice]); content.replaceChildren(); for (const [label,value] of rows) content.append(element('dt','',label),element('dd','',value)); const progress = $('#detail-progress'); if (percent === null && ['downloading','connecting'].includes(status)) progress.removeAttribute('value'); else progress.value = percent || 0; const segments = Array.isArray(d.connectionsProgress) ? d.connectionsProgress : []; const bars = $('#segment-bars'), map = $('#segment-map'); bars.replaceChildren(); map.replaceChildren(); for (let index = 0; index < segments.length; index++) { const segment = segments[index]; const row = element('tr'); const segmentStatus = segment.status === 'complete' || segment.status === 'completed' ? 'Completed.' : segment.status || (status === 'downloading' ? 'Receiving data…' : names[status] || status); row.append(element('td','',String(index + 1)),element('td','',bytes(segment.downloaded)),element('td','',segmentStatus)); bars.append(row); /* অনলি ১টা মেইন বার থাকবে, আলাদা ৩২টা বার রেন্ডার হবে না */ } $('#segment-note').textContent = segments.length ? `${Math.min(d.connections || segments.length, segments.length)} connection(s)` : status === 'completed' ? 'Download completed.' : 'Connection progress appears when the transfer starts.'; $('#detail-error').textContent = d.error || ''; $('#detail-error').hidden = !d.error; $('#detail-open').disabled = status !== 'completed'; $('#detail-resume').disabled = !canResume(d) || pending.has(d.id); $('#detail-stop').disabled = !canPause(d) || pending.has(d.id); $('#detail-cancel').disabled = ['completed','cancelled'].includes(status) || pending.has(d.id); $('.transfer-buttons').hidden=status==='completed'; $('#download-complete-actions').hidden=status!=='completed'; $('#details-dialog').classList.toggle('is-complete',status==='completed'); }
function setDetailTab(name) { for (const tab of ['status','speed','completion','checksum']) { const active = tab === name; $(`#tab-${tab}`).classList.toggle('active-tab',active); $(`#tab-${tab}`).setAttribute('aria-selected',String(active)); $(`#${tab}-panel`).hidden = !active; } }
function setView(nextFilter,nextCategory = '') { filter = nextFilter; category = nextCategory; $$('[data-filter],[data-category]').forEach(button => { const active = nextCategory ? button.dataset.category === nextCategory : button.dataset.filter === nextFilter; button.classList.toggle('selected',active); if (active) button.setAttribute('aria-current','page'); else button.removeAttribute('aria-current'); }); render(); }
function openSettings() { window.loadExtendedSettings?.(); const settings = state.settings; $('#default-directory').value = settings.defaultDirectory || ''; $('#max-concurrent').value = settings.maxConcurrent || 3; $('#connections').value = settings.connections || 8; $('#speed-limit').value = settings.speedLimitKbps || 0; $('#settings-error').hidden = true; showDialog('#settings-dialog'); }
function renderScheduler() { const downloads = state.downloads.filter(d => statusOf(d) === 'scheduled').sort((a,b) => new Date(a.scheduledAt) - new Date(b.scheduledAt)); const list = $('#scheduled-list'); list.replaceChildren(); if (!downloads.length) list.append(element('p','field-help','No scheduled downloads.')); for (const d of downloads) { const row = element('div','scheduled-item'); const name = element('span','',d.filename); name.title = d.filename; row.append(name,element('time','',date(d.scheduledAt))); list.append(row); } }
function openScheduler() { renderScheduler(); showDialog('#scheduler-dialog'); }
function connectedBrowsersText(info) { return (info.connectedBrowsers || []).map(b => { const ext = (b.extensions && b.extensions[0]) || (b.extensionId ? { id: b.extensionId, version: b.extensionVersion } : null); return ext ? `${b.browser} connected (extension ${ext.id}${ext.version ? ` v${ext.version}` : ''})` : `${b.browser} connected`; }).join(', '); }
function extensionVersionNote(info) { const el = $('#extension-version-note'); if (el) el.textContent = `Extension: ${info.extensionName || 'ST Download Manager Integration'} v${info.extensionVersion || state.version || ''}. If ST Download Manager Integration is already installed in your browser, you do not need to load it again — the app connects to it and updates it automatically. If your browser still shows an older extension with a different name, Remove it first, then Load unpacked the folder below. Browser downloads are sent to ST Download Manager automatically; to keep downloads in the browser instead, open the extension popup and uncheck \"Send new browser downloads to desktop\".`; }
async function openIntegration() { try { const info = await call('integration') || state.integration; extensionVersionNote(info); $('#extension-path').value = info.extensionPath || ''; automaticConnection.textContent = info.connectionError ? `Browser setup needs attention: ${info.connectionError}` : info.connectedBrowsers?.length ? `${connectedBrowsersText(info)} automatically. Click Download this video in your browser to choose a file.` : 'Ready to connect automatically when the browser extension is installed.'; $('#integration-port').value = info.port ? 'Ready' : 'Unavailable'; showDialog('#integration-dialog'); try { await call('integrationActive', { open: true }); } catch (e) {} } catch (error) { notify(messageOf(error),true); } }
$('#integration-dialog').addEventListener('close', () => { call('integrationActive', { open: false }).catch(() => {}); });
const commands = {add:() => openAdd(),paste:async () => { try { openAdd(await call('clipboard')); } catch (error) { notify(messageOf(error),true); } },find:() => $('#search').focus(),settings:openSettings,integration:openIntegration,scheduler:openScheduler,pauseAll:() => bulkAction('pause'),stopAll:() => bulkStopAll(),resumeAll:() => bulkAction('resume'),removeCompleted};
commands.find = () => { $('.list-search').classList.add('visible'); $('#search').focus(); };
commands.details = () => { if (selectedId) showDetails(selectedId); };
commands.remove = () => performAction(selected(),'remove');
commands.all = () => setView('all');
document.addEventListener('keydown', event => { if (event.ctrlKey && event.key.toLowerCase() === 'f') commands.find(); if (event.key === 'Escape') $('.list-search').classList.remove('visible'); });
$('#new-download').addEventListener('click',commands.add); $('#settings-button').addEventListener('click',openSettings); $('#integration-button').addEventListener('click',openIntegration); $('#scheduler-button').addEventListener('click',openScheduler); $('#pause-all').addEventListener('click',commands.pauseAll); $('#stop-queue').addEventListener('click',commands.pauseAll); $('#resume-all').addEventListener('click',commands.resumeAll); $('#remove-completed').addEventListener('click',removeCompleted);
$('#resume-selected').addEventListener('click',() => { const d = selected(); if (d?.needsReview) { openReview(d.id); return; } performAction(d,d && ['failed','cancelled'].includes(statusOf(d)) ? 'retry' : 'resume'); }); $('#stop-selected').addEventListener('click',() => performAction(selected(),'pause')); $('#remove-selected').addEventListener('click',() => performAction(selected(),'remove')); $('#open-selected').addEventListener('click',() => performAction(selected(),'open')); $('#reveal-selected').addEventListener('click',() => performAction(selected(),'reveal')); $('#details-selected').addEventListener('click',() => { if (selectedId) showDetails(selectedId); });
const detailDownload = () => state.downloads.find(d => d.id === detailId);
$('#detail-open').addEventListener('click',() => performAction(detailDownload(),'open')); $('#detail-folder').addEventListener('click',() => performAction(detailDownload(),'reveal')); $('#detail-stop').addEventListener('click',() => performAction(detailDownload(),'pause')); $('#detail-cancel').addEventListener('click',() => performAction(detailDownload(),'cancel')); $('#detail-resume').addEventListener('click',() => { const d = detailDownload(); performAction(d,d && ['failed','cancelled'].includes(statusOf(d)) ? 'retry' : 'resume'); });
$('#toggle-details').addEventListener('click',async() => { const details = $('#connection-details'); details.hidden = !details.hidden; document.body.classList.toggle('details-collapsed',details.hidden); $('#toggle-details').textContent = details.hidden ? '>> Show details' : '<< Hide details'; if(progressMode)try{await call('resizeProgress',{expanded:!details.hidden});}catch(error){notify(messageOf(error),true);} });
for (const tab of ['status','speed','completion','checksum']) $(`#tab-${tab}`).addEventListener('click',() => setDetailTab(tab));
$('#detail-speed-form').addEventListener('submit',async event => { event.preventDefault(); $('#detail-speed-error').hidden = true; try { await call('settings',{speedLimitKbps:Number($('#detail-speed-limit').value)}); await refresh(); notify('Global speed limit saved.'); } catch (error) { $('#detail-speed-error').textContent = messageOf(error); $('#detail-speed-error').hidden = false; } });
$('#completion-form').addEventListener('submit',async event => { event.preventDefault(); try { await call('settings',{notifyOnComplete:$('#notify-complete').checked,revealOnComplete:$('#reveal-complete').checked}); await refresh(); $('#completion-result').textContent = ' Saved.'; } catch (error) { $('#completion-result').textContent = ` ${messageOf(error)}`; } });
$('#scheduler-start').addEventListener('click',commands.resumeAll); $('#scheduler-stop').addEventListener('click',commands.pauseAll); $('#schedule-new').addEventListener('click',() => { $('#scheduler-dialog').close(); const future = new Date(Date.now() + 3600000); openAdd('',new Date(future.getTime() - future.getTimezoneOffset() * 60000).toISOString().slice(0,16)); });
$('#grabber-button').addEventListener('click',() => notify('Website grabber projects are not available in this build. Use Add URL to add direct download links.'));
$$('[data-filter]').forEach(button => button.addEventListener('click',() => setView(button.dataset.filter))); $$('[data-category]').forEach(button => button.addEventListener('click',() => setView('all',button.dataset.category))); $$('[data-sort]').forEach(button => button.addEventListener('click',() => { const next = button.dataset.sort; ascending = sort === next ? !ascending : true; sort = next; render(); })); $('#search').addEventListener('input',event => { searchTerm = event.target.value.trim().toLowerCase(); render(); });
const categoryTreeButton=document.querySelector('.tree-item[data-filter="all"]');
const categoryExpander=categoryTreeButton.querySelector('.tree-expander');
function setCategoryTreeExpanded(expanded){const children=$('#all-download-categories');children.hidden=!expanded;categoryExpander.textContent=expanded?'⊟':'⊞';categoryTreeButton.setAttribute('aria-expanded',String(expanded));categoryTreeButton.setAttribute('aria-label',`${expanded?'Collapse':'Expand'} All Downloads categories`);}
categoryExpander.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();setCategoryTreeExpanded(categoryTreeButton.getAttribute('aria-expanded')!=='true');});
// Arrow keys on the All Downloads row expand/collapse its categories (treeview pattern).
categoryTreeButton.addEventListener('keydown',event=>{if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();setCategoryTreeExpanded(event.key==='ArrowRight');}});
const tableScroll=$('#table-scroll'),selectionRectangle=$('#selection-rectangle');
const tablePoint=event=>{const bounds=tableScroll.getBoundingClientRect();return{x:event.clientX-bounds.left+tableScroll.scrollLeft,y:event.clientY-bounds.top+tableScroll.scrollTop};};
tableScroll.addEventListener('pointerdown',event=>{
  if(event.button!==0||event.target.closest('thead')||event.target.closest('button'))return;
  const point=tablePoint(event),row=event.target.closest('.download-row');
  selectionDrag={pointerId:event.pointerId,startX:point.x,startY:point.y,row,base:(event.ctrlKey||event.metaKey)?new Set(selectedIds):new Set(),moved:false};
  tableScroll.setPointerCapture(event.pointerId);event.preventDefault();
});
tableScroll.addEventListener('pointermove',event=>{
  if(!selectionDrag||selectionDrag.pointerId!==event.pointerId)return;
  const point=tablePoint(event),dx=point.x-selectionDrag.startX,dy=point.y-selectionDrag.startY;
  if(!selectionDrag.moved&&Math.hypot(dx,dy)<4)return;
  selectionDrag.moved=true;
  const left=Math.min(selectionDrag.startX,point.x),top=Math.min(selectionDrag.startY,point.y),right=Math.max(selectionDrag.startX,point.x),bottom=Math.max(selectionDrag.startY,point.y);
  Object.assign(selectionRectangle.style,{left:`${left}px`,top:`${top}px`,width:`${Math.max(1,right-left)}px`,height:`${Math.max(1,bottom-top)}px`});selectionRectangle.hidden=false;
  selectedIds.clear();for(const id of selectionDrag.base)selectedIds.add(id);
  const viewport=tableScroll.getBoundingClientRect();
  for(const row of $$('.download-row')){const rect=row.getBoundingClientRect(),rowLeft=rect.left-viewport.left+tableScroll.scrollLeft,rowTop=rect.top-viewport.top+tableScroll.scrollTop;if(rowLeft<right&&rowLeft+rect.width>left&&rowTop<bottom&&rowTop+rect.height>top)selectedIds.add(row.dataset.id);}
  selectedId=selectedIds.values().next().value||null;paintSelection();event.preventDefault();
});
function finishMarquee(event){if(!selectionDrag||selectionDrag.pointerId!==event.pointerId)return;const moved=selectionDrag.moved,row=selectionDrag.row;try{tableScroll.releasePointerCapture(event.pointerId);}catch{}selectionDrag=null;selectionRectangle.hidden=true;if(moved){suppressRowClick=true;setTimeout(()=>{suppressRowClick=false;},0);}else if(!row)selectDownload(null);}
tableScroll.addEventListener('pointerup',finishMarquee);tableScroll.addEventListener('pointercancel',finishMarquee);
$('#table-scroll').addEventListener('keydown',event => { if (!visibleDownloads.length) return; const index = visibleDownloads.findIndex(d => d.id === selectedId); if (['ArrowDown','ArrowUp','Home','End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? visibleDownloads.length - 1 : Math.max(0,Math.min(visibleDownloads.length - 1,index + (event.key === 'ArrowDown' ? 1 : -1))); selectDownload(visibleDownloads[next].id); $$('.download-row').find(row => row.dataset.id === selectedId)?.scrollIntoView({block:'nearest'}); } if (event.key === 'Enter' && selectedId) showDetails(selectedId); if (event.key === 'Delete') performAction(selected(),'remove'); });
$('#dismiss-toast').addEventListener('click',() => { $('#toast').hidden = true; });
$('#copy-toast-error')?.addEventListener('click', async () => {
  const btn = $('#copy-toast-error');
  try { await navigator.clipboard.writeText(lastToastError); btn.textContent = 'Copied'; }
  catch {
    const ta = document.createElement('textarea'); ta.value = lastToastError; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); btn.textContent = 'Copied'; } catch { btn.textContent = 'Copy failed'; }
    ta.remove();
  }
  setTimeout(() => { btn.textContent = 'Copy error'; }, 1500);
}); $$('[data-close]').forEach(button => button.addEventListener('click',() => { const dialog = button.closest('dialog'); dialog.close(); if (dialog.id === 'add-dialog') dismissReview(); })); $('#add-dialog').addEventListener('cancel',() => dismissReview()); document.addEventListener('keydown',event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') { event.preventDefault(); if (!$$('dialog[open]').length) openAdd(); } if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !$$('dialog[open]').length) { event.preventDefault(); $('#search').focus(); } });
$('#paste-button').addEventListener('click',async () => { try { $('#download-urls').value = await call('clipboard'); $('#download-urls').focus(); } catch (error) { $('#add-error').textContent = messageOf(error); $('#add-error').hidden = false; } }); $('#add-browse').addEventListener('click',async () => { try { const path = await call('chooseDirectory'); if (typeof path === 'string' && path) $('#add-directory').value = path; } catch (error) { $('#add-error').textContent = messageOf(error); $('#add-error').hidden = false; } });
$('#download-category').addEventListener('change',event => { const folder = state.settings.categoryDirectories?.[event.target.value]; if (folder) $('#add-directory').value = folder; rememberInput.disabled = !event.target.value; if (rememberInput.disabled) rememberInput.checked = false; });
$('#add-form').addEventListener('submit',async event => {
  event.preventDefault();
  const errorElement = $('#add-error'); errorElement.hidden = true;
  let chosenFormat = null;
  const rawUrl = ($('#download-urls').value || '').trim();
    if (rawUrl.includes('list=') && (rawUrl.includes('youtube.com') || rawUrl.includes('youtu.be'))) {
      const plRes = await window.promptPlaylistVideos(rawUrl);
      if (!plRes || !plRes.urls || plRes.urls.length === 0) return;
      chosenFormat = plRes;
      $('#download-urls').value = plRes.urls.join(String.fromCharCode(10));
      if ($('#download-category')) {
        $('#download-category').value = plRes.isAudio ? 'Audio' : 'Video';
      }
    } else if (rawUrl.includes('youtube.com') || rawUrl.includes('youtu.be')) {
      const q = await window.promptVideoQuality(rawUrl);
      if (!q) return;
      chosenFormat = q;
      if ($('#download-category')) {
        $('#download-category').value = q.isAudio ? 'Audio' : 'Video';
      }
    } else if ($('#download-category')) {
      const pureUrl = rawUrl.split('?')[0].split('#')[0];
      const ext = (pureUrl.split('.').pop() || '').toLowerCase();
      if (['zip', 'rar', '7z', 'tar', 'gz', 'iso'].includes(ext)) $('#download-category').value = 'Archives';
      else if (['pdf', 'docx', 'doc', 'xlsx', 'pptx', 'txt'].includes(ext)) $('#download-category').value = 'Documents';
      else if (['exe', 'msi', 'apk', 'dmg', 'deb'].includes(ext)) $('#download-category').value = 'Programs';
      else if (['mp4', 'mkv', 'webm', 'flv', 'avi'].includes(ext)) $('#download-category').value = 'Video';
      else if (['mp3', 'm4a', 'aac', 'flac', 'wav'].includes(ext)) $('#download-category').value = 'Audio';
    }
    const urls = expandWildcards($('#download-urls').value).map(url => url.trim()).filter(Boolean); // M8: [1-10] ranges expand here.
  const filename = $('#download-filename').value.trim(), scheduled = $('#download-schedule').value;
  try {
    if (!urls.length) throw new Error('Enter at least one download address.');
    for (const url of urls) { let parsed; try { parsed = new URL(url); } catch { throw new Error(`Invalid address: ${url}`); } if (!['http:','https:'].includes(parsed.protocol)) throw new Error('Download addresses must begin with http:// or https://.'); }
    if (filename && urls.length !== 1) throw new Error('A custom file name can only be used for a single address.');
    for (const url of urls) {
      if (window.checkDuplicateDownload(url, urls.length === 1 ? filename : '')) {
        if (!await window.confirmDialog({ title: 'Already in your list', message: 'This download is already in your list:', detail: `${url}\n\nAdd it again anyway?` })) return;
        break;
      }
    }
    const scheduledAt = scheduled ? new Date(scheduled).toISOString() : undefined;
    if (scheduledAt && new Date(scheduledAt).getTime() <= Date.now()) throw new Error('Choose a future start time or leave Start at empty.');
    $('#add-submit').disabled = true; $('#add-later').disabled = true;
    const directory = $('#add-directory').value, selectedCategory = $('#download-category').value, description = $('#download-description').value.trim();
    const filenameError = window.validateFilename(filename, directory);
    if (filenameError) throw new Error(filenameError);
    if (rememberInput.checked && selectedCategory && directory) await call('settings',{categoryDirectories:{...state.settings.categoryDirectories,[selectedCategory]:directory}});
    const data = {...(filename ? {filename} : {}),...(scheduledAt ? {scheduledAt} : {}),...(directory ? {directory} : {}),...(selectedCategory ? {category:selectedCategory} : {}),description,queueOnly:event.submitter?.dataset.queueOnly === 'true'};
    if (chosenFormat?.format) data.youtubeFormat = chosenFormat.format;
    if (chosenFormat?.isAudio) { data.youtubeFormat = data.youtubeFormat || 'audio'; data.outputFormat = 'mp3'; }
    const ids = pendingReviewId ? await call('review',{id:pendingReviewId,...data}) : await call('add',{urls,...data});
    pendingReviewId = null; $('#add-dialog').close(); setView('all'); await refresh();
    if (!data.queueOnly && !scheduledAt && ids?.length === 1) {
      const activeId = ids[0];
      selectDownload(activeId);
      if (progressMode) {
        document.body.classList.remove('review-window');
        detailId = activeId;
        renderDetails();
        showDialog('#details-dialog');
      } else {
        showDetails(activeId);
      }
    } else if (progressMode) {
      await call('closeProgress');
    }
  } catch (error) { errorElement.textContent = messageOf(error); errorElement.hidden = false; }
  finally { $('#add-submit').disabled = false; $('#add-later').disabled = false; }
});
$('#choose-directory').addEventListener('click',async () => { try { const path = await call('chooseDirectory'); if (typeof path === 'string' && path) $('#default-directory').value = path; } catch (error) { $('#settings-error').textContent = messageOf(error); $('#settings-error').hidden = false; } }); $('#settings-form').addEventListener('submit',async event => { event.preventDefault(); const button = $('button[type=submit]',event.target); $('#settings-error').hidden = true; button.disabled = true; try { await call('settings',{defaultDirectory:$('#default-directory').value.trim(),maxConcurrent:Number($('#max-concurrent').value),connections:Number($('#connections').value),speedLimitKbps:Number($('#speed-limit').value)}); await refresh(); $('#settings-dialog').close(); } catch (error) { $('#settings-error').textContent = messageOf(error); $('#settings-error').hidden = false; } finally { button.disabled = false; } });
async function start() { try { await refresh(); window.applyPreventSleep?.(); if (typeof api.subscribe === 'function') unsubscribe = api.subscribe(snapshot => { if (snapshot?.downloads) acceptSnapshot(snapshot); else refresh().catch(error => notify(messageOf(error),true)); }); if (typeof api.onCommand === 'function') unsubscribeCommands = api.onCommand(async payload => { const command = typeof payload === 'string' ? payload : payload?.command; if (command === 'dismissBrowserIntegration') { if ($('#integration-dialog').open) $('#integration-dialog').close(); return; }       if (command === 'checkUpdates') {
        const title = $('#update-status-title');
        const desc = $('#update-status-desc');
        const footer = $('#update-dialog .dialog-footer');
        const okButton = () => {
          const btn = element('button', 'button primary', 'OK');
          btn.type = 'button'; btn.style.minWidth = '90px';
          btn.addEventListener('click', () => $('#update-dialog').close());
          return btn;
        };
        title.textContent = 'Checking for updates…';
        desc.textContent = 'Connecting to GitHub releases server…';
        footer.replaceChildren(okButton());
        showDialog('#update-dialog');
        try {
          const res = await call('checkForUpdates');
          if (res && res.status === 'error') {
            // H7: a failed check is never reported as "up to date".
            title.textContent = 'Could not check for updates';
            desc.textContent = res.error || 'The update check failed. Please check your internet connection and try again.';
          } else if (res && res.status === 'unavailable') {
            title.textContent = 'Updates are unavailable';
            desc.textContent = res.error || 'Update checks run in installed builds.';
          } else if (res && res.hasUpdate) {
            title.textContent = `New update available: ${res.latest}`;
            desc.replaceChildren();
            desc.append(document.createTextNode('Current version: '), element('strong', '', res.current || ''), document.createTextNode(' \u2192 Latest: '), element('strong', '', res.latest || ''));
            const progressTxt = document.createElement('span');
            progressTxt.id = 'up-progress-txt';
            progressTxt.style.cssText = 'font-size:11.5px;color:var(--text-muted);display:block;margin-top:6px;';
            progressTxt.textContent = 'A new installer is available. Click below to install.';
            desc.append(document.createElement('br'), progressTxt);
            footer.replaceChildren();
            const laterBtn = element('button', 'button', 'Later');
            laterBtn.type = 'button';
            laterBtn.addEventListener('click', () => $('#update-dialog').close());
            const installBtn = element('button', 'button primary', 'Update Now');
            installBtn.type = 'button'; installBtn.id = 'btn-install-now';
            installBtn.style.fontWeight = '600';
            installBtn.addEventListener('click', async () => {
              installBtn.disabled = true;
              installBtn.textContent = 'Downloading...';
              progressTxt.textContent = 'Downloading update installer... The application will restart automatically.';
              const stopProgress = typeof api.onUpdateProgress === 'function'
                ? api.onUpdateProgress(({ received, total }) => {
                    const percent = total ? Math.min(100, Math.floor(received / total * 100)) : null;
                    progressTxt.textContent = percent === null
                      ? 'Downloading update installer... The application will restart automatically.'
                      : `Downloading update installer... ${percent}% — the application will restart automatically.`;
                    installBtn.textContent = percent === null ? 'Downloading...' : `Downloading ${percent}%`;
                  })
                : null;
              try {
                await call('installUpdateNow', { downloadUrl: res.downloadUrl, fileName: res.fileName });
              } catch (err) {
                progressTxt.textContent = `Auto-install failed: ${messageOf(err)}`;
                installBtn.disabled = false;
                installBtn.textContent = 'Try again';
              } finally { stopProgress?.(); }
            });
            footer.append(laterBtn, installBtn);
          } else {
            title.textContent = 'ST Download Manager is up to date!';
            desc.textContent = `You are running the latest version (${res?.current || (state.version ? `v${state.version}` : '')}).`;
          }
        } catch (err) {
          title.textContent = 'Could not check for updates';
          desc.textContent = messageOf(err);
        }
        return;
      }
if (command === 'about') { showDialog('#about-dialog'); return; }
      if (command === 'openAddUrl') {
        openAdd(payload.url || "");
        return;
      }
      if (command === 'reviewDownload') { try { await refresh(); if (!$$('dialog[open]').length) openReview(payload.id); } catch (error) { notify(messageOf(error),true); } return; } if (!$$('dialog[open]').length || ['pauseAll','resumeAll','removeCompleted'].includes(command)) commands[command]?.(); }); } catch (error) { $('#download-list').setAttribute('aria-busy','false'); $('#list-count').textContent = 'Download service unavailable'; $('#connection-label').textContent = 'Disconnected'; notify(messageOf(error),true); } }
window.addEventListener('beforeunload',() => { if (typeof unsubscribe === 'function') unsubscribe(); if (typeof unsubscribeCommands === 'function') unsubscribeCommands(); });
if(progressMode){
  detailId = progressMode;
  showDialog('#details-dialog');
  $('#details-dialog').addEventListener('close',()=>call('closeProgress'));
  new MutationObserver(()=>{document.title=$('#details-title').textContent;}).observe($('#details-title'),{childList:true,characterData:true,subtree:true});
  // The initial snapshot decides between confirmation and transfer progress.
}
start().then(async()=>{
  if(progressMode){showDetails(progressMode);return;}
  if(state.integration.packaged && !state.integration.connectedBrowsers?.length && !localStorage.getItem('browser-setup-introduced') && !$$('dialog[open]').length){
    await openIntegration();
    localStorage.setItem('browser-setup-introduced','1');
  }
});


// --- Checksum & Properties Handler ---
document.addEventListener("DOMContentLoaded", () => {
  const tabChecksum = document.getElementById("tab-checksum");
  const panelChecksum = document.getElementById("checksum-panel");
  if (tabChecksum && panelChecksum) {
    // Tab switching (including Checksum) is handled by setDetailTab above.

    const btnCalc = document.getElementById("btn-calc-hash");
    const hashAlgo = document.getElementById("hash-algo");
    const hashResult = document.getElementById("hash-result");
    const hashCompare = document.getElementById("hash-compare");
    const hashStatus = document.getElementById("hash-match-status");

    btnCalc?.addEventListener("click", async () => {
      if (btnCalc.disabled) return;
      btnCalc.disabled = true;
      try { await calculateHash(); } finally { btnCalc.disabled = false; }
    });
    async function calculateHash() {
      const activeDownload = detailDownload();
      const targetPath = activeDownload?.path || activeDownload?.targetPath;
      if (!targetPath) {
        hashResult.value = "Error: File path unavailable or incomplete download.";
        return;
      }
      hashResult.value = "Calculating " + hashAlgo.value.toUpperCase() + "...";
      try {
        const computed = await call("computeHash", { filePath: targetPath, algorithm: hashAlgo.value });
        hashResult.value = computed;
        verifyMatch();
      } catch (err) {
        hashResult.value = "Failed: " + (err.message || err);
      }
    }

    function verifyMatch() {
      const expected = hashCompare.value.trim().toLowerCase();
      const actual = hashResult.value.trim().toLowerCase();
      if (!expected || !actual || actual.startsWith("error") || actual.startsWith("calculating")) {
        hashStatus.textContent = "";
        return;
      }
      if (expected === actual) {
        hashStatus.style.color = "var(--success)";
        hashStatus.textContent = "✔ Checksum MATCH! The downloaded file is 100% authentic.";
      } else {
        hashStatus.style.color = "var(--danger)";
        hashStatus.textContent = "✖ Checksum MISMATCH! File may be corrupt or tampered.";
      }
    }

    hashCompare?.addEventListener("input", verifyMatch);
  }
});
