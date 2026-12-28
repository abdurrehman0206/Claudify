'use strict';

const api = window.claudify;

let state = {
  platform: 'darwin',
  colors: [],
  profiles: [],
  running: {},
  unverified: [],
  installation: null,
  claudePathOverride: null,
  usage: {},
  coworkVm: {},
  loadError: null,
};

let editorTarget = null; // null = creating, otherwise the profile being edited
let editorColor = 'blue';
let openMenuId = null;
let dismissedError = null;
let mcpTarget = null;
let notice = null; // a one-off confirmation, shown until dismissed
// What went wrong with the last thing asked for, shown until dismissed. Kept
// apart from state.loadError, which every state update from the main process
// replaces: held there, a refusal was gone again before it could be read.
let problem = null;

// Size on disk per profile id. Asked for separately from the pushed state:
// measuring a profile means walking tens of thousands of files, which has no
// business riding along with a status update every few seconds.
const disk = {};

// ------------------------------------------------------------- utilities

const $ = (id) => document.getElementById(id);

function svg(paths, size = 16, filled = false) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  if (filled) {
    el.style.fill = 'currentColor';
    el.style.stroke = 'none';
  }
  for (const d of paths) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    el.appendChild(p);
  }
  return el;
}

const ICON = {
  warning: ['M12 9v4', 'M12 17h.01', 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'],
  check: ['M20 6 9 17l-5-5'],
  stop: ['M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z'],
  dots: ['M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2', 'M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2', 'M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2'],
  chevron: ['m6 9 6 6 6-6'],
};

function initials(name) {
  const parts = String(name).trim().split(/\s+/).slice(0, 2);
  const letters = parts.map((p) => [...p][0] || '').join('');
  return (letters || '?').toUpperCase();
}

function relativeTime(iso) {
  if (!iso) return 'Never opened';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'Never opened';
  const seconds = Math.round((then - Date.now()) / 1000);
  const units = [
    ['year', 31536000],
    ['month', 2592000],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
  ];
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, span] of units) {
    if (Math.abs(seconds) >= span) {
      return `Last opened ${formatter.format(Math.round(seconds / span), unit)}`;
    }
  }
  return 'Last opened just now';
}

function formatBytes(bytes) {
  if (!bytes) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

// --------------------------------------------------------------- banners

function renderBanners() {
  const host = $('banners');
  host.textContent = '';

  if (!state.installation) {
    const banner = document.createElement('div');
    banner.className = 'banner warning';
    banner.appendChild(svg(ICON.warning));
    const body = document.createElement('div');
    body.className = 'banner-body';
    const strong = document.createElement('strong');
    strong.textContent = 'Claude Desktop was not found. ';
    body.appendChild(strong);
    body.appendChild(
      document.createTextNode(
        'Install it, or point Claudify at it from Settings.'
      )
    );
    banner.appendChild(body);
    const open = document.createElement('button');
    open.textContent = 'Open Settings';
    open.addEventListener('click', openSettings);
    banner.appendChild(open);
    host.appendChild(banner);
  }

  if (notice) {
    const banner = document.createElement('div');
    banner.className = 'banner info';
    banner.appendChild(svg(ICON.check));
    const body = document.createElement('div');
    body.className = 'banner-body';
    body.textContent = notice;
    banner.appendChild(body);
    const close = document.createElement('button');
    close.textContent = 'Dismiss';
    close.addEventListener('click', () => {
      notice = null;
      renderBanners();
    });
    banner.appendChild(close);
    host.appendChild(banner);
  }

  if (problem) {
    const banner = document.createElement('div');
    banner.className = 'banner error';
    banner.appendChild(svg(ICON.warning));
    const body = document.createElement('div');
    body.className = 'banner-body';
    body.textContent = problem;
    banner.appendChild(body);
    const close = document.createElement('button');
    close.textContent = 'Dismiss';
    close.addEventListener('click', () => {
      problem = null;
      renderBanners();
    });
    banner.appendChild(close);
    host.appendChild(banner);
  }

  if (state.loadError && state.loadError !== dismissedError) {
    const banner = document.createElement('div');
    banner.className = 'banner error';
    banner.appendChild(svg(ICON.warning));
    const body = document.createElement('div');
    body.className = 'banner-body';
    body.textContent = state.loadError;
    banner.appendChild(body);
    const close = document.createElement('button');
    close.textContent = 'Dismiss';
    close.addEventListener('click', () => {
      dismissedError = state.loadError;
      renderBanners();
    });
    banner.appendChild(close);
    host.appendChild(banner);
  }
}

function showError(message) {
  if (!message) return;
  problem = message;
  renderBanners();
}

// Something worked, so whatever was refused before it is no longer news.
function showNotice(message) {
  notice = message || null;
  if (notice) problem = null;
  renderBanners();
}

// ------------------------------------------------------------ disk usage

function listIsFree() {
  return (
    activeTab === 'profiles' &&
    !openMenuId &&
    $('editor-backdrop').classList.contains('hidden')
  );
}

async function loadDiskUsage(id, fresh = false) {
  const result = await api.diskUsage({ id, fresh });
  if (!result || typeof result.totalBytes !== 'number') return;
  const previous = disk[id];
  disk[id] = result;
  // Do not yank the list out from under an open menu for a number.
  if ((!previous || previous.totalBytes !== result.totalBytes) && listIsFree()) {
    renderList();
  }
}

function loadAllDiskUsage() {
  for (const profile of state.profiles) loadDiskUsage(profile.id);
}

/** What a running instance's memory is made of, when it is more than Claude. */
function memoryBreakdown(usage) {
  if (!usage) return '';
  const worthNaming = 50 * 1024 * 1024;
  const parts = [];
  if (usage.vmBytes >= worthNaming) parts.push(`Cowork VM ${formatBytes(usage.vmBytes)}`);
  if (usage.childBytes >= worthNaming) {
    parts.push(`started by Code sessions ${formatBytes(usage.childBytes)}`);
  }
  if (!parts.length) return '';
  return [`Claude ${formatBytes(usage.appBytes)}`, ...parts].join(' · ');
}

/** Where the space went, for the two parts that are worth naming. */
function diskBreakdown(size) {
  const worthNaming = 1024 * 1024; // an empty folder is not a VM image
  const parts = [];
  if (size.vmBytes >= worthNaming) parts.push(`Cowork VM image ${formatBytes(size.vmBytes)}`);
  if (size.cacheBytes >= worthNaming) parts.push(`cache ${formatBytes(size.cacheBytes)}`);
  return parts.join(' · ');
}

async function clearSpace(profile, kind) {
  const what = kind === 'vm' ? 'Cowork VM image' : 'cache';
  const result = await (kind === 'vm' ? api.clearVm(profile.id) : api.clearCache(profile.id));
  if (!result || result.error) {
    showError((result && result.error) || `Could not clear the ${what}.`);
    return;
  }
  if (result.usage) disk[profile.id] = result.usage;
  showNotice(
    result.movedBytes
      ? `Moved ${formatBytes(result.movedBytes)} of ${profile.name}'s ${what} to the Trash. Empty the Trash to get the space back.`
      : `${profile.name} had no ${what} to clear.`
  );
  renderList();
}

function confirmClearVm(profile) {
  const bytes = (disk[profile.id] || {}).vmClearableBytes || 0;
  askConfirm({
    title: `Clear ${profile.name}'s Cowork VM image?`,
    text:
      `This moves ${formatBytes(bytes)} to the Trash: what is left of the Linux image Cowork runs in. ` +
      'The Cowork VM is off in this profile, so Claude will not download it again until you turn it back on. ' +
      'The disk your Cowork sessions wrote to is kept, and so are your sign-in, chats and Code sessions.',
    action: 'Move image to Trash',
    danger: true,
    run: () => clearSpace(profile, 'vm'),
  });
}

// ------------------------------------------------------------- Cowork VM

/** Claude's own Cowork VM setting for a profile: 'on', 'off' or 'unknown'. */
function coworkVmState(profile) {
  return (state.coworkVm || {})[profile.id] || 'on';
}

async function setCoworkVm(profile, enabled, quit) {
  // Quitting Claude takes a few seconds, and a window that has gone quiet
  // after a button press reads as a button that did nothing.
  const direction = enabled ? 'on' : 'off';
  showNotice(
    quit
      ? `Quitting “${profile.name}” and turning its Cowork VM ${direction}…`
      : `Turning the Cowork VM ${direction} for “${profile.name}”…`
  );

  const result = await api.setCoworkVm({ id: profile.id, enabled, quit });
  if (!result || result.error) {
    notice = null;
    showError((result && result.error) || 'Could not change the Cowork VM setting.');
    await refresh();
    return;
  }

  if (result.usage) disk[profile.id] = result.usage;
  if (enabled) {
    showNotice(
      `The Cowork VM is back on for “${profile.name}”. Claude downloads its image again, usually the next time the profile opens.`
    );
  } else if (result.clearError) {
    showNotice(
      `The Cowork VM is off for “${profile.name}”, but its image could not be moved to the Trash: ${result.clearError} ` +
        'Claude deletes most of it itself the next time the profile opens.'
    );
  } else if (result.movedBytes) {
    showNotice(
      `The Cowork VM is off for “${profile.name}”, and its image (${formatBytes(result.movedBytes)}) is in the Trash. Empty the Trash to get the space back.`
    );
  } else {
    showNotice(`The Cowork VM is off for “${profile.name}”. Claude will not download it again.`);
  }
  await refresh();
}

// Clearing the image is not enough to be rid of it: while the VM is on,
// Claude puts a missing image back the next time the profile opens. So the
// thing to offer is the setting, and clearing comes with turning it off.
function confirmCoworkVm(profile, enable) {
  const running = Boolean(state.running[profile.id]);
  const bytes = (disk[profile.id] || {}).vmClearableBytes || 0;
  const quitting = running
    ? `\n\n“${profile.name}” is open, so Claudify quits it first. Anything still running in it stops.`
    : '';

  if (enable) {
    askConfirm({
      title: `Turn the Cowork VM back on for “${profile.name}”?`,
      text:
        'Claude will download the Linux image Cowork runs in again, about 12 GB, usually the next time this profile opens. ' +
        'Cowork tasks on this computer work again once it has.' +
        quitting,
      action: running ? 'Quit and turn on' : 'Turn on',
      danger: running,
      run: () => setCoworkVm(profile, true, running),
    });
    return;
  }

  const image =
    bytes >= 1024 * 1024
      ? ` The image it has now (${formatBytes(bytes)}) moves to the Trash.`
      : '';
  askConfirm({
    title: `Turn off the Cowork VM for “${profile.name}”?`,
    text:
      'Cowork runs in a Linux virtual machine that Claude keeps inside this profile. It takes about 12 GB, and Claude downloads it again whenever it goes missing. ' +
      `Turning it off changes Claude's own setting for it, so Claude stops downloading and starting it.${image}` +
      '\n\nCowork tasks, and anything else Claude runs in that machine on this computer, will not work in this profile until you turn it back on. ' +
      'Chats, Code sessions, your sign-in and the disk your Cowork sessions wrote to are not touched.' +
      quitting,
    action: running ? 'Quit and turn off' : 'Turn off',
    danger: running,
    run: () => setCoworkVm(profile, false, running),
  });
}

function confirmMakeMain(profile) {
  const main = state.profiles.find((p) => p.kind === 'main');
  askConfirm({
    title: `Make “${profile.name}” the main install?`,
    text:
      `“${profile.name}” becomes what Claude opens on its own — from the Dock, from links, from anything that does not go through Claudify. ` +
      `“${main ? main.name : 'Main'}”, the current main install, becomes an ordinary profile here. ` +
      'The two data folders trade places; nothing is deleted or signed out, and doing this again puts them back.',
    action: 'Make main',
    danger: false,
    run: async () => {
      const result = await api.makeMain(profile.id);
      if (!result || result.error) {
        showError((result && result.error) || 'Could not change the main install.');
        return;
      }
      showNotice(`“${result.main.name}” is now the main Claude install.`);
      await refresh();
      loadSessions();
    },
  });
}

// ----------------------------------------------------------------- cards

function buildCard(profile) {
  const running = Boolean(state.running[profile.id]);
  const unverified = state.unverified.includes(profile.id);

  const li = document.createElement('li');
  li.className = 'card';

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.dataset.color = profile.color;
  avatar.textContent = initials(profile.name);
  li.appendChild(avatar);

  const body = document.createElement('div');
  body.className = 'card-body';

  const nameRow = document.createElement('div');
  nameRow.className = 'card-name';
  const nameEl = document.createElement('span');
  nameEl.className = 'name';
  nameEl.textContent = profile.name;
  nameRow.appendChild(nameEl);
  if (running) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    nameRow.appendChild(dot);
  }
  if (profile.kind === 'main') {
    const tag = document.createElement('span');
    tag.className = 'tag';
    // Whatever Claude opens by default - the install you already had, until
    // you make a different profile the main one.
    tag.textContent = 'main install';
    nameRow.appendChild(tag);
  }
  body.appendChild(nameRow);

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const bits = [];
  if (running) {
    const usage = (state.usage || {})[profile.id];
    bits.push('Running');
    // Each instance is a full Claude, so what it costs is worth seeing before
    // you decide to keep a fourth one open.
    if (usage && usage.memoryBytes) {
      bits.push(`${formatBytes(usage.memoryBytes)} memory`);
      bits.push(`${usage.processes} process${usage.processes === 1 ? '' : 'es'}`);
    }
  } else {
    bits.push(relativeTime(profile.lastLaunchedAt));
  }
  // A profile is a whole Claude data directory, and nothing else on the card
  // hints that one can run past 10 GB.
  const size = disk[profile.id];
  if (size && size.totalBytes >= 1024 * 1024) {
    bits.push(`${formatBytes(size.totalBytes)} on disk`);
    meta.title = diskBreakdown(size);
  }
  // Said on the card because it is otherwise invisible until Cowork refuses
  // to start, weeks after it was switched off.
  if (coworkVmState(profile) === 'off') bits.push('Cowork VM off');
  meta.textContent = bits.join(' · ');
  body.appendChild(meta);

  // One total hides what it is made of, and the parts are not what you would
  // guess: a Cowork VM is routinely larger than Claude itself.
  if (running) {
    const detail = memoryBreakdown((state.usage || {})[profile.id]);
    if (detail) {
      const line = document.createElement('div');
      line.className = 'card-meta faint';
      line.textContent = detail;
      body.appendChild(line);
    }
  }

  if (unverified) {
    const warn = document.createElement('div');
    warn.className = 'card-warning';
    warn.appendChild(svg(ICON.warning, 13));
    const text = document.createElement('span');
    text.textContent =
      'Claude is not using this profile folder. It may be sharing the default session.';
    warn.appendChild(text);
    body.appendChild(warn);
  }

  li.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  if (running) {
    const focus = document.createElement('button');
    focus.className = 'ghost-button';
    focus.textContent = 'Focus';
    focus.addEventListener('click', () => api.focus(profile.id));
    actions.appendChild(focus);

    const stop = document.createElement('button');
    stop.className = 'ghost-button';
    stop.title = 'Quit this instance';
    stop.setAttribute('aria-label', `Quit ${profile.name}`);
    stop.appendChild(svg(ICON.stop, 12, true));
    stop.addEventListener('click', async () => {
      const result = await api.quit(profile.id);
      if (result && result.error) showError(result.error);
    });
    actions.appendChild(stop);
  } else {
    const open = document.createElement('button');
    open.className = 'primary-button';
    open.textContent = 'Open';
    open.disabled = !state.installation;
    open.addEventListener('click', async () => {
      const result = await api.launch(profile.id);
      if (result && result.error) showError(result.error);
    });
    actions.appendChild(open);
  }

  actions.appendChild(buildMenu(profile));
  li.appendChild(actions);
  return li;
}

function buildMenu(profile) {
  const wrap = document.createElement('div');
  wrap.className = 'menu-wrap';

  const trigger = document.createElement('button');
  trigger.className = 'icon-button';
  trigger.setAttribute('aria-label', `More options for ${profile.name}`);
  trigger.appendChild(svg(ICON.dots));
  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    openMenuId = openMenuId === profile.id ? null : profile.id;
    renderList();
  });
  wrap.appendChild(trigger);

  if (openMenuId !== profile.id) return wrap;

  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.addEventListener('click', (event) => event.stopPropagation());

  const item = (label, handler, { destructive = false, disabled = false, title = '' } = {}) => {
    const button = document.createElement('button');
    button.textContent = label;
    if (destructive) button.className = 'destructive';
    button.disabled = disabled;
    if (title) button.title = title;
    button.addEventListener('click', () => {
      openMenuId = null;
      handler();
    });
    menu.appendChild(button);
  };

  item('Rename…', () => openEditor(profile));
  item('Show data folder', () => api.reveal(profile.id));
  item('Edit MCP config', () => api.openMcpConfig(profile.id));

  // The main profile is the Claude install you already had. Copying a config
  // over its own, or deleting it, would act on your real session rather than
  // on anything Claudify created, so neither is offered.
  const isMain = profile.kind === 'main';
  const running = Boolean(state.running[profile.id]);
  const size = disk[profile.id] || {};

  if (!isMain) item('Copy MCP config from…', () => openMcpDialog(profile));

  menu.appendChild(document.createElement('hr'));

  // Both of these remove only what Claude fetches or rebuilds by itself, and
  // both go to the Trash - which is why they are offered for the main install
  // too, where nothing else here is.
  const megabyte = 1024 * 1024;
  item(
    size.cacheBytes >= megabyte ? `Clear cache (${formatBytes(size.cacheBytes)})` : 'Clear cache',
    () => clearSpace(profile, 'cache'),
    {
      disabled: running || !(size.cacheBytes >= megabyte),
      title: running
        ? 'Quit this profile first — Claude is using its cache.'
        : 'Moves this profile\'s browser caches to the Trash. Sign-in and settings are untouched.',
    }
  );
  // The Cowork VM is a setting rather than a clean-up: while it is on, Claude
  // downloads a cleared image again the next time the profile opens. So what
  // is offered is turning it off, which clears the image as part of it, and
  // clearing by itself only for what is still there once it is off.
  const hasImage = size.vmClearableBytes >= megabyte;
  if (coworkVmState(profile) === 'off') {
    if (hasImage) {
      item(`Clear Cowork VM image (${formatBytes(size.vmClearableBytes)})…`, () => confirmClearVm(profile), {
        disabled: running,
        title: running
          ? 'Quit this profile first. Claude may still be removing the image itself.'
          : 'Moves what is left of the Linux image Cowork runs in to the Trash. It stays gone while the VM is off.',
      });
    }
    item('Turn on Cowork VM…', () => confirmCoworkVm(profile, true), {
      title: 'Lets Claude download and run the Linux virtual machine Cowork uses again.',
    });
  } else {
    item(
      hasImage
        ? `Turn off Cowork VM (frees ${formatBytes(size.vmClearableBytes)})…`
        : 'Turn off Cowork VM…',
      () => confirmCoworkVm(profile, false),
      {
        title:
          'Stops Claude downloading and running the Linux virtual machine Cowork uses, and moves its image to the Trash.',
      }
    );
  }

  if (!isMain) {
    const main = state.profiles.find((p) => p.kind === 'main');
    const mainRunning = Boolean(main && state.running[main.id]);
    menu.appendChild(document.createElement('hr'));
    item('Make this the main install…', () => confirmMakeMain(profile), {
      disabled: running || mainRunning,
      title:
        running || mainRunning
          ? 'Quit this profile and the main install first — both have to be closed to trade places.'
          : 'Makes this the account Claude opens on its own, outside Claudify.',
    });
    item('Delete profile…', () => confirmDelete(profile), { destructive: true });
  }

  wrap.appendChild(menu);
  return wrap;
}

function renderList() {
  const list = $('profile-list');
  const empty = $('empty');
  list.textContent = '';

  if (state.profiles.length === 0) {
    empty.classList.remove('hidden');
    list.classList.add('hidden');
    return;
  }

  empty.classList.add('hidden');
  list.classList.remove('hidden');
  for (const profile of state.profiles) list.appendChild(buildCard(profile));
}

function renderSubtitle() {
  const count = state.profiles.length;
  const active = Object.keys(state.running).length;
  const parts = [];
  if (count) parts.push(`${count} profile${count === 1 ? '' : 's'}`);
  if (active) parts.push(`${active} running`);

  const total = Object.entries(state.usage || {})
    .filter(([id]) => state.running[id])
    .reduce((sum, [, usage]) => sum + (usage.memoryBytes || 0), 0);
  if (total) parts.push(`${formatBytes(total)} memory`);

  $('subtitle').textContent = parts.length
    ? parts.join(' · ')
    : 'Separate Claude Desktop sessions, side by side.';
}

function render() {
  document.body.classList.toggle('darwin', state.platform === 'darwin');
  renderBanners();
  renderList();
  renderSubtitle();
}

// ---------------------------------------------------------- code sessions

let activeTab = 'profiles';
let sessions = [];
let sessionsLoaded = false;
let openTarget = null;
let sessionGrouping = 'profile';
let sessionSearch = '';
let sessionSort = 'recent';
let orphansOnly = false;
const collapsedGroups = new Set();
let sessionTimer = null;
let archivedSessions = [];
let retention = 30;
let sessionsFingerprint = null;

function switchTab(name) {
  activeTab = name;
  for (const tab of ['profiles', 'sessions', 'usage']) {
    $(`view-${tab}`).classList.toggle('hidden', name !== tab);
    $(`tab-${tab}`).setAttribute('aria-selected', String(name === tab));
  }
  $('new-btn').classList.toggle('hidden', name !== 'profiles');
  if (name === 'usage') openUsage();
  else closeUsage();
  if (name === 'sessions') {
    if (!sessionsLoaded) loadSessions();
    // Transcripts change while you work, so keep the list live -- but only
    // while it is on screen, and only re-reading files whose mtime moved.
    if (!sessionTimer) sessionTimer = setInterval(loadSessions, 8000);
  } else if (sessionTimer) {
    clearInterval(sessionTimer);
    sessionTimer = null;
  }
}

async function loadSessions() {
  if (!sessionsLoaded) $('sessions-status').textContent = 'Looking for Claude Code sessions…';
  const result = await api.listSessions();
  sessionsLoaded = true;

  if (!result || result.available === false) {
    sessions = [];
    archivedSessions = [];
    sessionsFingerprint = null;
    renderSessions();
    $('sessions-status').textContent =
      'No Claude Code transcript store found on this computer yet.';
    return;
  }

  // The list is rebuilt from scratch, which resets scroll position and any
  // hover. Nearly every poll finds nothing new, so those are not rendered.
  // What else the rows depend on is folded in: which profiles are running
  // (Restore is refused while one is), and the minute, so "5 minutes ago" does
  // not sit there for an hour.
  const fingerprint = [
    JSON.stringify(result),
    Object.keys(state.running || {}).join(),
    Math.floor(Date.now() / 60000),
  ].join('|');
  if (fingerprint === sessionsFingerprint) return;
  sessionsFingerprint = fingerprint;

  sessions = result.sessions || [];
  retention = result.retentionDays || 30;
  archivedSessions = result.archived || [];
  renderSessions();
}

function shortenPath(value) {
  if (!value) return '';
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.length <= 3 ? value : `…${value.slice(value.indexOf(parts[parts.length - 3]) - 1)}`;
}

function buildSessionRow(session) {
  const li = document.createElement('li');
  li.className = 'card session';

  const body = document.createElement('div');
  body.className = 'card-body';

  const title = document.createElement('div');
  title.className = 'card-name';
  const name = document.createElement('span');
  name.className = 'name';
  // A raw UUID tells you nothing. When neither Claude nor the transcript
  // yields a title, the project and when it last ran at least narrow it down.
  name.textContent =
    session.title ||
    (session.projectName
      ? `${projectLabel(session)} · ${relativeTime(session.lastActivityAt).replace('Last opened ', '')}`
      : session.id);
  if (!session.title) name.classList.add('untitled');
  title.appendChild(name);

  if (session.archived) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = 'archived';
    title.appendChild(tag);
  }

  // A session no profile holds is the one worth acting on: it exists on disk
  // but is in nobody's list, which is exactly what an account switch strands.
  if (session.owners.length === 0) {
    const tag = document.createElement('span');
    tag.className = 'tag accent';
    tag.textContent = 'not in any profile';
    title.appendChild(tag);
  } else {
    for (const owner of session.owners.slice(0, 3)) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = owner.label;
      title.appendChild(tag);
    }
  }
  body.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const bits = [];
  if (session.cwd) bits.push(shortenPath(session.cwd));
  if (session.gitBranch) bits.push(session.gitBranch);
  bits.push(relativeTime(session.lastActivityAt).replace('Last opened ', ''));
  bits.push(formatBytes(session.bytes));
  meta.textContent = bits.join(' · ');
  // Most of a large session is not the conversation but what its subagents
  // and tools left beside it.
  const side = session.bytes - (session.transcriptBytes || 0);
  if (side >= 1024 * 1024) {
    meta.title = `Transcript ${formatBytes(session.transcriptBytes)} · subagents and tool results ${formatBytes(side)}`;
  }
  body.appendChild(meta);

  // Claude prunes transcripts on its own schedule; once one goes there is
  // nothing left to hand to any profile, so warn while it can still be saved.
  if (session.expiresInDays <= 14) {
    const warn = document.createElement('div');
    warn.className = 'card-warning';
    warn.appendChild(svg(ICON.warning, 13));
    const text = document.createElement('span');
    text.textContent =
      session.expiresInDays === 0
        ? 'Claude may prune this transcript at any time.'
        : `Claude prunes this transcript in about ${session.expiresInDays} day${session.expiresInDays === 1 ? '' : 's'}.`;
    warn.appendChild(text);
    body.appendChild(warn);
  }

  li.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const open = document.createElement('button');
  open.className = 'ghost-button';
  open.textContent = 'Open in…';
  open.disabled = state.profiles.length === 0 || !state.installation;
  open.addEventListener('click', () => openSessionDialog(session));
  actions.appendChild(open);
  li.appendChild(actions);

  return li;
}

function matchesSearch(session) {
  if (!sessionSearch) return true;
  const needle = sessionSearch.toLowerCase();
  return (
    (session.title || '').toLowerCase().includes(needle) ||
    (session.cwd || '').toLowerCase().includes(needle) ||
    (session.gitBranch || '').toLowerCase().includes(needle)
  );
}

const SESSION_ORDER = {
  recent: (a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt),
  oldest: (a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt),
  largest: (a, b) => b.bytes - a.bytes,
};

function visibleSessions() {
  return sessions
    .filter(
      (session) =>
        matchesSearch(session) && (!orphansOnly || session.owners.length === 0)
    )
    .sort(SESSION_ORDER[sessionSort]);
}

const totalBytes = (items) => items.reduce((sum, session) => sum + (session.bytes || 0), 0);

// A session in a git worktree belongs to the project the worktree was cut
// from, not to a project named after the worktree.
function projectLabel(session) {
  return session.projectName || 'Unknown project';
}

/**
 * Grouped rather than one flat list, because the question people actually have
 * is "which sessions are where" - and a session held by two profiles genuinely
 * belongs under both, so it is listed twice rather than arbitrarily assigned.
 */
function groupSessions() {
  const shown = visibleSessions();
  const groups = [];

  if (sessionGrouping === 'project') {
    const byProject = new Map();
    for (const session of shown) {
      const key = projectLabel(session);
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key).push(session);
    }
    // Largest first when that is what is being looked for; otherwise the
    // project with the most sessions.
    const weight = (items) => (sessionSort === 'largest' ? totalBytes(items) : items.length);
    for (const [label, items] of [...byProject].sort((a, b) => weight(b[1]) - weight(a[1]))) {
      groups.push({ key: `project:${label}`, label, sessions: items });
    }
    return groups;
  }

  for (const profile of state.profiles) {
    const items = shown.filter((session) =>
      session.owners.some((owner) => owner.id === profile.id)
    );
    if (items.length) {
      groups.push({ key: `profile:${profile.id}`, label: profile.name, sessions: items });
    }
  }

  // Owners can name a profile Claudify no longer manages (an old install, or a
  // deleted profile). Those are still "somewhere", just not here.
  const known = new Set(state.profiles.map((p) => p.id));
  const elsewhere = shown.filter(
    (s) => s.owners.length > 0 && !s.owners.some((o) => known.has(o.id))
  );
  if (elsewhere.length) {
    groups.push({ key: 'elsewhere', label: 'In another install', sessions: elsewhere });
  }

  const orphans = shown.filter((session) => session.owners.length === 0);
  if (orphans.length) {
    groups.push({
      key: 'orphans',
      label: 'Not in any profile',
      accent: true,
      sessions: orphans,
    });
  }

  return groups;
}

function buildArchivedRow(entry) {
  const li = document.createElement('li');
  li.className = 'card session';

  const body = document.createElement('div');
  body.className = 'card-body';

  const title = document.createElement('div');
  title.className = 'card-name';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = entry.title || entry.sessionId || 'Untitled session';
  title.appendChild(name);

  const where = document.createElement('span');
  where.className = 'tag';
  where.textContent = entry.profileName;
  title.appendChild(where);
  body.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const bits = [];
  if (entry.cwd) bits.push(shortenPath(entry.cwd));
  if (entry.lastActivityAt) {
    bits.push(relativeTime(new Date(
      typeof entry.lastActivityAt === 'number'
        ? (entry.lastActivityAt > 1e12 ? entry.lastActivityAt : entry.lastActivityAt * 1000)
        : entry.lastActivityAt
    ).toISOString()).replace('Last opened ', ''));
  }
  meta.textContent = bits.join(' · ');
  body.appendChild(meta);

  // Archiving does not protect a transcript from the pruning clock, so an old
  // archived session can come back as an entry with no conversation left.
  if (!entry.hasTranscript) {
    const warn = document.createElement('div');
    warn.className = 'card-warning';
    warn.appendChild(svg(ICON.warning, 13));
    const text = document.createElement('span');
    text.textContent =
      'Its transcript has already been pruned, so restoring brings back the entry but not the conversation.';
    warn.appendChild(text);
    body.appendChild(warn);
  }

  li.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const restore = document.createElement('button');
  restore.className = 'ghost-button';
  restore.textContent = 'Restore';
  restore.disabled = Boolean(state.running[entry.profileId]);
  restore.title = restore.disabled
    ? `Quit ${entry.profileName} first — Claude would write its session list back over the change.`
    : 'Bring this session back into that profile';
  restore.addEventListener('click', async () => {
    const result = await api.unarchiveSession({
      file: entry.file,
      profileId: entry.profileId,
    });
    if (result && result.error) showError(result.error);
    await loadSessions();
  });
  actions.appendChild(restore);
  li.appendChild(actions);

  return li;
}

function renderSessions() {
  const host = $('session-groups');
  host.textContent = '';

  $('group-profile').setAttribute('aria-pressed', String(sessionGrouping === 'profile'));
  $('group-project').setAttribute('aria-pressed', String(sessionGrouping === 'project'));
  for (const order of Object.keys(SESSION_ORDER)) {
    $(`sort-${order}`).setAttribute('aria-pressed', String(sessionSort === order));
  }

  const orphanCount = sessions.filter((s) => s.owners.length === 0).length;
  const status = $('sessions-status');
  status.textContent = '';

  if (!sessions.length && !archivedSessions.length) {
    status.textContent =
      'No sessions found yet. Use Claude Code once and they will appear here.';
  } else {
    status.appendChild(
      document.createTextNode(
        `${sessions.length} sessions · ${formatBytes(totalBytes(sessions))} · ${orphanCount} in no profile · kept ${retention} days`
      )
    );

    // The archived group sits below every other group, so with a lot of
    // sessions there was nothing above the fold to say it existed at all.
    if (archivedSessions.length) {
      status.appendChild(document.createTextNode(' · '));
      const jump = document.createElement('button');
      jump.className = 'link-button';
      jump.textContent = `${archivedSessions.length} archived`;
      jump.title = 'Jump to the archived sessions';
      jump.addEventListener('click', () => {
        collapsedGroups.delete('archived');
        renderSessions();
        const group = $('session-groups').lastElementChild;
        if (group) group.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      status.appendChild(jump);
    }
  }

  const groups = groupSessions();
  const archivedVisible = !orphansOnly && !sessionSearch && archivedSessions.length > 0;

  if (groups.length === 0 && !archivedVisible) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = sessions.length
      ? 'Nothing matches that filter.'
      : 'Nothing to show yet.';
    host.appendChild(note);
    return;
  }

  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'group';

    const header = document.createElement('button');
    header.className = 'group-header';
    header.setAttribute('aria-expanded', String(!collapsedGroups.has(group.key)));
    header.appendChild(svg(ICON.chevron, 13));

    const label = document.createElement('span');
    label.className = group.accent ? 'group-label accent' : 'group-label';
    label.textContent = group.label;
    header.appendChild(label);

    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = String(group.sessions.length);
    header.appendChild(count);

    const size = document.createElement('span');
    size.className = 'group-size';
    size.textContent = formatBytes(totalBytes(group.sessions));
    header.appendChild(size);

    header.addEventListener('click', () => {
      if (collapsedGroups.has(group.key)) collapsedGroups.delete(group.key);
      else collapsedGroups.add(group.key);
      renderSessions();
    });
    section.appendChild(header);

    if (!collapsedGroups.has(group.key)) {
      const list = document.createElement('ul');
      list.className = 'session-list';
      for (const session of group.sessions) list.appendChild(buildSessionRow(session));
      section.appendChild(list);
    }

    host.appendChild(section);
  }

  renderArchivedGroup(host);
}

/**
 * Archived sessions come from Claude's own records rather than from
 * transcripts, because archiving is recorded there and an archived session can
 * well have outlived its transcript. Claude offers no way to bring one back.
 */
function renderArchivedGroup(host) {
  if (orphansOnly || sessionSearch || archivedSessions.length === 0) return;

  const collapsed = collapsedGroups.has('archived');
  const section = document.createElement('section');
  section.className = 'group';

  const header = document.createElement('button');
  header.className = 'group-header';
  header.setAttribute('aria-expanded', String(!collapsed));
  header.appendChild(svg(ICON.chevron, 13));

  const label = document.createElement('span');
  label.className = 'group-label';
  label.textContent = 'Archived';
  header.appendChild(label);

  const count = document.createElement('span');
  count.className = 'group-count';
  count.textContent = String(archivedSessions.length);
  header.appendChild(count);

  header.addEventListener('click', () => {
    if (collapsed) collapsedGroups.delete('archived');
    else collapsedGroups.add('archived');
    renderSessions();
  });
  section.appendChild(header);

  if (!collapsed) {
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const entry of archivedSessions) list.appendChild(buildArchivedRow(entry));
    section.appendChild(list);
  }

  host.appendChild(section);
}

function openSessionDialog(session) {
  openTarget = session;
  $('open-summary').textContent = session.title || session.id;

  const owns = (id) => session.owners.some((owner) => owner.id === id);

  const options = state.profiles.map((profile) => ({
    value: profile.id,
    label: profile.name,
    // A profile that already holds the session has nothing to import, so
    // offering it would only cost a pointless launch.
    meta: owns(profile.id)
      ? 'already has this session'
      : launcher_isRunning(profile.id)
        ? 'running'
        : 'not running',
    disabled: owns(profile.id),
  }));

  const first = options.find((option) => !option.disabled);
  dropdownFor('open-profile').set(options, first ? first.value : null);

  // Handing the session over means launching Claude again for that profile so
  // its own instance receives the link. That launcher quits itself once the
  // running instance takes over, but it is visible for a few seconds first.
  const target = state.profiles.find((p) => !owns(p.id) && launcher_isRunning(p.id));
  $('open-note').textContent = target
    ? 'Claude is already open for that profile, so the session appears in the window you have. A second Claude icon shows for a few seconds while the handover happens, then closes itself.'
    : 'Claude opens for that profile with the session already loaded.';

  $('open-backdrop').classList.remove('hidden');
}

function launcher_isRunning(id) {
  return Boolean(state.running && state.running[id]);
}

function closeOpenDialog() {
  $('open-backdrop').classList.add('hidden');
  openTarget = null;
}

// ----------------------------------------------------------------- usage

const PERIOD_LABELS = { week: 'Last 7 days', month: 'Last 30 days', all: 'All time' };
const USAGE_ROWS = [
  ['output', 'Output'],
  ['input', 'Input'],
  ['cacheWrite', 'Cache write'],
  ['cacheRead', 'Cache read'],
  ['messages', 'Responses'],
];

let usage = { scanning: false, progress: null, summary: null, error: null };
let usagePeriod = 'week';
let usageTimer = null;

async function openUsage() {
  renderUsage();
  usage = (await api.getUsage()) || usage;
  renderUsage();
  // Asking again brings the index up to date, which costs next to nothing
  // once it exists: only bytes appended since the last look are read.
  if (!usageTimer) usageTimer = setInterval(() => api.getUsage(), 60000);
}

function closeUsage() {
  if (usageTimer) clearInterval(usageTimer);
  usageTimer = null;
}

/** 1,234 below ten thousand; 12.3K, 4.56M, 1.20B above. */
function formatCount(value) {
  const n = Number(value) || 0;
  if (n < 10000) return n.toLocaleString();
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]]) {
    if (n >= size) {
      const scaled = n / size;
      return `${scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)}${unit}`;
    }
  }
  return String(n);
}

function usageTable(headings, rows) {
  const table = document.createElement('table');
  table.className = 'usage-table';

  const head = table.createTHead().insertRow();
  for (const heading of headings) {
    const th = document.createElement('th');
    th.textContent = heading;
    head.appendChild(th);
  }

  const body = table.createTBody();
  for (const cells of rows) {
    const row = body.insertRow();
    cells.forEach((cell, index) => {
      const td = row.insertCell();
      td.textContent = index === 0 ? cell : formatCount(cell);
      // The compact figure is for reading; the exact one is a hover away.
      if (index > 0) td.title = Number(cell).toLocaleString();
    });
  }
  return table;
}

function renderUsage() {
  for (const period of Object.keys(PERIOD_LABELS)) {
    $(`period-${period}`).setAttribute('aria-pressed', String(usagePeriod === period));
  }

  const status = $('usage-status');
  const summary = usage.summary;
  if (usage.error) {
    status.textContent = `Could not read the transcripts: ${usage.error}`;
  } else if (usage.scanning && usage.progress && usage.progress.total > 0) {
    const percent = Math.floor((usage.progress.done / usage.progress.total) * 100);
    status.textContent = summary
      ? `Reading new transcript data… ${percent}%`
      : `Reading ${formatBytes(usage.progress.total)} of transcripts for the first time… ${percent}%. This happens once.`;
  } else if (!summary) {
    status.textContent = 'Looking at the transcripts…';
  } else if (!summary.messages) {
    status.textContent = 'No Claude Code usage found on this computer yet.';
  } else {
    const since = new Date(summary.earliest).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
    // Claudify keeps its own record, so this reaches back past what Claude
    // has since pruned - but no further than the first time it looked.
    status.textContent = `All time starts ${since}, the oldest usage Claudify has seen.`;
  }

  const summaryHost = $('usage-summary');
  const breakdownHost = $('usage-breakdown');
  summaryHost.textContent = '';
  breakdownHost.textContent = '';
  $('view-usage').classList.toggle('empty-usage', !summary || !summary.messages);
  if (!summary || !summary.messages) return;

  const periods = Object.keys(PERIOD_LABELS);
  summaryHost.appendChild(
    usageTable(
      ['Tokens', ...periods.map((period) => PERIOD_LABELS[period])],
      USAGE_ROWS.map(([field, label]) => [
        label,
        ...periods.map((period) => summary.periods[period][field]),
      ])
    )
  );

  const breakdown = summary.breakdown[usagePeriod];
  const columns = ['Output', 'Input', 'Cache write', 'Cache read'];
  const cells = (entry) => [entry.name, entry.output, entry.input, entry.cacheWrite, entry.cacheRead];
  for (const [title, entries] of [['By model', breakdown.models], ['By project', breakdown.projects.slice(0, 15)]]) {
    if (!entries.length) continue;
    breakdownHost.appendChild(usageTable([title, ...columns], entries.map(cells)));
  }
  if (!breakdown.models.length) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = 'Nothing in this period.';
    breakdownHost.appendChild(note);
  }
}

// ---------------------------------------------------------------- editor

function openEditor(profile) {
  editorTarget = profile || null;
  editorColor = profile
    ? profile.color
    : state.colors[Math.floor(Math.random() * state.colors.length)] || 'blue';

  $('editor-title').textContent = profile ? 'Rename Profile' : 'New Profile';
  $('editor-save').textContent = profile ? 'Save' : 'Create';
  $('editor-hint').classList.toggle('hidden', Boolean(profile));

  // Only offered when creating: renaming should never silently rewrite the
  // profile's MCP servers.
  $('editor-mcp-field').classList.toggle('hidden', Boolean(profile));
  if (!profile) {
    populateSources('editor-mcp', 'editor-mcp-hint', {
      excludeProfileId: null,
      includeNone: true,
    });
  }

  const input = $('editor-name');
  input.value = profile ? profile.name : '';
  syncEditorSaveState();

  renderSwatches();
  $('editor-backdrop').classList.remove('hidden');
  input.focus();
  input.select();
}

// -------------------------------------------------------------- dropdown

// A native <select> renders with the OS popup, which looks nothing like the
// rest of the app. This is a real listbox instead: same visual language as the
// row menus, and it keeps the keyboard behaviour a select would have given us.
let openDropdown = null;

function createDropdown(host) {
  host.textContent = '';
  host.classList.add('dropdown');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'dropdown-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const valueLabel = document.createElement('span');
  valueLabel.className = 'dropdown-value';
  trigger.appendChild(valueLabel);
  trigger.appendChild(svg(ICON.chevron, 14));

  const panel = document.createElement('div');
  panel.className = 'dropdown-panel';
  panel.setAttribute('role', 'listbox');
  panel.hidden = true;

  host.append(trigger, panel);

  let options = [];
  let value = null;
  let active = -1;
  let onChange = null;

  const selectable = () => options.filter((option) => !option.disabled);

  function paint() {
    const chosen = options.find((option) => option.value === value);
    valueLabel.textContent = chosen ? chosen.label : 'Select…';
    valueLabel.classList.toggle('placeholder', !chosen);

    panel.textContent = '';
    options.forEach((option, index) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'dropdown-option';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.value === value));
      if (option.disabled) item.setAttribute('aria-disabled', 'true');
      item.disabled = Boolean(option.disabled);
      item.classList.toggle('active', index === active);

      const text = document.createElement('span');
      text.className = 'dropdown-option-text';

      const label = document.createElement('span');
      label.className = 'dropdown-option-label';
      label.textContent = option.label;
      text.appendChild(label);

      if (option.meta) {
        const meta = document.createElement('span');
        meta.className = 'dropdown-option-meta';
        meta.textContent = option.meta;
        text.appendChild(meta);
      }

      item.appendChild(text);
      if (option.value === value) item.appendChild(svg(ICON.check, 14));

      item.addEventListener('click', (event) => {
        event.stopPropagation();
        if (option.disabled) return;
        commit(option.value);
        close();
        trigger.focus();
      });
      item.addEventListener('mousemove', () => {
        active = index;
        highlight();
      });

      panel.appendChild(item);
    });
  }

  function highlight() {
    [...panel.children].forEach((child, index) => {
      child.classList.toggle('active', index === active);
    });
    const current = panel.children[active];
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  function commit(next) {
    if (next === value) return;
    value = next;
    paint();
    if (onChange) onChange(value);
  }

  function open() {
    if (!options.length) return;
    if (openDropdown && openDropdown !== close) openDropdown();
    openDropdown = close;
    panel.hidden = false;
    host.dataset.open = 'true';
    trigger.setAttribute('aria-expanded', 'true');
    active = options.findIndex((option) => option.value === value);
    if (active < 0) active = options.findIndex((option) => !option.disabled);
    highlight();
  }

  function close() {
    panel.hidden = true;
    host.dataset.open = 'false';
    trigger.setAttribute('aria-expanded', 'false');
    if (openDropdown === close) openDropdown = null;
  }

  function step(direction) {
    if (panel.hidden) return open();
    const usable = selectable();
    if (!usable.length) return;
    let index = active;
    do {
      index = (index + direction + options.length) % options.length;
    } while (options[index].disabled);
    active = index;
    highlight();
  }

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    panel.hidden ? open() : close();
  });

  host.addEventListener('keydown', (event) => {
    switch (event.key) {
      case 'Escape':
        if (!panel.hidden) {
          event.stopPropagation(); // let the dropdown close, not the dialog
          close();
          trigger.focus();
        }
        return;
      case 'ArrowDown':
        event.preventDefault();
        step(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        step(-1);
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (panel.hidden) return open();
        if (options[active] && !options[active].disabled) {
          commit(options[active].value);
          close();
          trigger.focus();
        }
        return;
      case 'Tab':
        close();
    }
  });

  return {
    set(nextOptions, nextValue, handler) {
      options = nextOptions;
      value = nextValue;
      onChange = handler || null;
      active = -1;
      close();
      paint();
    },
    get value() {
      return value;
    },
    close,
  };
}

const dropdowns = new Map();

function dropdownFor(id) {
  if (!dropdowns.has(id)) dropdowns.set(id, createDropdown($(id)));
  return dropdowns.get(id);
}

// ------------------------------------------------------------ MCP config

function describeSource(source) {
  if (!source.available) {
    return source.invalid
      ? 'That file is not valid JSON, so it cannot be copied.'
      : 'No MCP configuration found here yet.';
  }
  if (source.servers.length === 0) return 'Configuration found, but no servers in it.';
  return `${source.servers.length} server${source.servers.length === 1 ? '' : 's'}: ${source.servers.join(', ')}`;
}

function sourceMeta(source) {
  if (!source.available) return source.invalid ? 'invalid file' : 'none found';
  const count = source.servers.length;
  return count === 1 ? '1 server' : `${count} servers`;
}

/** Fills a dropdown with copy sources. */
async function populateSources(hostId, hintId, { excludeProfileId, includeNone }) {
  const sources = await api.mcpSources(excludeProfileId);
  const hint = $(hintId);

  const options = sources.map((source) => ({
    value: source.id,
    label: source.label,
    meta: sourceMeta(source),
    disabled: !source.available,
  }));

  if (includeNone) {
    options.unshift({ value: '', label: 'Start empty', meta: 'no servers' });
  }

  // Default to the main install, but only when it has servers worth copying.
  const main = sources.find((source) => source.id === 'main');
  let value;
  if (main && main.available && main.servers.length > 0) {
    value = 'main';
  } else if (includeNone) {
    value = '';
  } else {
    const usable = sources.find((source) => source.available);
    value = usable ? usable.id : null;
  }

  const sync = (selected) => {
    const chosen = sources.find((source) => source.id === selected);
    hint.textContent = chosen
      ? describeSource(chosen)
      : 'No servers are copied. You can add them later.';
  };

  dropdownFor(hostId).set(options, value, sync);
  sync(value);

  return sources;
}

function openMcpDialog(profile) {
  mcpTarget = profile;
  $('mcp-target').textContent = `Into “${profile.name}”. This replaces that profile's current MCP servers.`;
  populateSources('mcp-source', 'mcp-source-hint', {
    excludeProfileId: profile.id,
    includeNone: false,
  });
  $('mcp-backdrop').classList.remove('hidden');
}

function closeMcpDialog() {
  $('mcp-backdrop').classList.add('hidden');
  mcpTarget = null;
}

function syncEditorSaveState() {
  $('editor-save').disabled = $('editor-name').value.trim().length === 0;
}

function renderSwatches() {
  const host = $('editor-colors');
  host.textContent = '';
  for (const color of state.colors) {
    const button = document.createElement('button');
    button.className = 'swatch avatar';
    button.dataset.color = color;
    button.type = 'button';
    button.title = color;
    button.setAttribute('aria-label', color);
    button.setAttribute('aria-pressed', String(color === editorColor));
    button.addEventListener('click', () => {
      editorColor = color;
      renderSwatches();
    });
    host.appendChild(button);
  }
}

function closeEditor() {
  $('editor-backdrop').classList.add('hidden');
  editorTarget = null;
}

async function saveEditor() {
  const name = $('editor-name').value.trim();
  if (!name) return;
  if (editorTarget) {
    await api.updateProfile({ id: editorTarget.id, name, color: editorColor });
  } else {
    const result = await api.addProfile({
      name,
      color: editorColor,
      copyMcpFrom: dropdownFor('editor-mcp').value || null,
    });
    if (result && result.mcp && result.mcp.error) showError(result.mcp.error);
  }
  closeEditor();
  await refresh();
}

// -------------------------------------------------------------- settings

function openSettings() {
  renderSettings();
  $('settings-backdrop').classList.remove('hidden');
}

function renderSettings() {
  const host = $('install-status');
  host.textContent = '';

  const line = document.createElement('div');
  if (state.installation) {
    line.className = 'status-line ok';
    line.appendChild(svg(ICON.check, 14));
    const text = document.createElement('div');
    const main = document.createElement('span');
    main.textContent = state.installation.displayPath;
    text.appendChild(main);
    const detail = document.createElement('span');
    detail.className = 'detail';
    const bits = [];
    if (state.installation.version) bits.push(`Version ${state.installation.version}`);
    bits.push(
      state.installation.kind === 'msix-package'
        ? 'Store (MSIX) install'
        : state.installation.kind === 'app-bundle'
          ? 'Application bundle'
          : 'Standard install'
    );
    detail.textContent = bits.join(' · ');
    text.appendChild(detail);
    line.appendChild(text);
  } else {
    line.className = 'status-line bad';
    line.appendChild(svg(ICON.warning, 14));
    const text = document.createElement('span');
    text.textContent = 'Not found on this computer.';
    line.appendChild(text);
  }
  host.appendChild(line);

  $('clear-claude').classList.toggle('hidden', !state.claudePathOverride);
  $('data-path').textContent = state.dataPath || '';
}

function closeSettings() {
  $('settings-backdrop').classList.add('hidden');
}

// ---------------------------------------------------------------- delete

// One confirmation dialog for everything that needs one. What it will do on
// "yes" is held here rather than in the DOM.
let pendingConfirm = null;

function askConfirm({ title, text, action, danger, run }) {
  pendingConfirm = run;
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  const button = $('confirm-action');
  button.textContent = action;
  button.className = danger ? 'danger-button' : 'primary-button';
  $('confirm-backdrop').classList.remove('hidden');
}

function confirmDelete(profile) {
  askConfirm({
    title: `Delete “${profile.name}”?`,
    text: 'The signed-in session and all data for this profile move to the Trash. You can put them back until the Trash is emptied.',
    action: 'Move data to Trash',
    danger: true,
    run: async () => {
      const result = await api.removeProfile(profile.id);
      if (result && result.error) showError(result.error);
      await refresh();
    },
  });
}

function closeConfirm() {
  $('confirm-backdrop').classList.add('hidden');
  pendingConfirm = null;
}

// ------------------------------------------------------------------ wire

async function refresh() {
  const next = await api.getState();
  state = { ...state, ...next };
  render();
  loadAllDiskUsage();
}

function wire() {
  $('new-btn').addEventListener('click', () => openEditor(null));
  $('empty-new-btn').addEventListener('click', () => openEditor(null));
  $('settings-btn').addEventListener('click', openSettings);

  $('editor-cancel').addEventListener('click', closeEditor);
  $('editor-save').addEventListener('click', saveEditor);
  $('editor-name').addEventListener('input', syncEditorSaveState);
  $('editor-name').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveEditor();
  });

  $('settings-close').addEventListener('click', closeSettings);
  $('choose-claude').addEventListener('click', async () => {
    const result = await api.chooseClaude();
    if (result && result.error) showError(result.error);
    await refresh();
    renderSettings();
  });
  $('clear-claude').addEventListener('click', async () => {
    await api.clearClaude();
    await refresh();
    renderSettings();
  });
  $('recheck-claude').addEventListener('click', async () => {
    await api.recheck();
    await refresh();
    renderSettings();
  });
  $('reveal-root').addEventListener('click', () => api.revealRoot());

  $('group-profile').addEventListener('click', () => {
    sessionGrouping = 'profile';
    renderSessions();
  });
  $('group-project').addEventListener('click', () => {
    sessionGrouping = 'project';
    renderSessions();
  });
  for (const order of Object.keys(SESSION_ORDER)) {
    $(`sort-${order}`).addEventListener('click', () => {
      sessionSort = order;
      renderSessions();
    });
  }
  for (const period of Object.keys(PERIOD_LABELS)) {
    $(`period-${period}`).addEventListener('click', () => {
      usagePeriod = period;
      renderUsage();
    });
  }
  $('tab-usage').addEventListener('click', () => switchTab('usage'));
  api.onUsage((next) => {
    usage = next;
    if (activeTab === 'usage') renderUsage();
  });
  $('filter-orphans').addEventListener('change', (event) => {
    orphansOnly = event.target.checked;
    renderSessions();
  });
  $('session-search').addEventListener('input', (event) => {
    sessionSearch = event.target.value.trim();
    renderSessions();
  });

  $('tab-profiles').addEventListener('click', () => switchTab('profiles'));
  $('tab-sessions').addEventListener('click', () => switchTab('sessions'));

  $('open-cancel').addEventListener('click', closeOpenDialog);
  $('open-confirm').addEventListener('click', async () => {
    if (!openTarget) return;
    const profileId = dropdownFor('open-profile').value;
    if (!profileId) return closeOpenDialog();
    const result = await api.openSession({ profileId, sessionId: openTarget.id });
    closeOpenDialog();
    if (result && result.error) showError(result.error);
    else switchTab('profiles');
    await refresh();
  });

  $('mcp-cancel').addEventListener('click', closeMcpDialog);
  $('mcp-confirm').addEventListener('click', async () => {
    if (!mcpTarget) return;
    const sourceId = dropdownFor('mcp-source').value;
    if (!sourceId) return closeMcpDialog();
    const result = await api.copyMcp({ profileId: mcpTarget.id, sourceId });
    closeMcpDialog();
    if (result && result.error) showError(result.error);
    await refresh();
  });

  $('confirm-cancel').addEventListener('click', closeConfirm);
  $('confirm-action').addEventListener('click', async () => {
    const run = pendingConfirm;
    closeConfirm();
    if (run) await run();
  });

  // Click outside closes the open dropdown or row menu; Escape closes whatever
  // is on top.
  document.addEventListener('click', () => {
    if (openDropdown) openDropdown();
    if (openMenuId) {
      openMenuId = null;
      renderList();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('confirm-backdrop').classList.contains('hidden')) return closeConfirm();
    if (!$('mcp-backdrop').classList.contains('hidden')) return closeMcpDialog();
    if (!$('open-backdrop').classList.contains('hidden')) return closeOpenDialog();
    if (!$('editor-backdrop').classList.contains('hidden')) return closeEditor();
    if (!$('settings-backdrop').classList.contains('hidden')) return closeSettings();
    if (openMenuId) {
      openMenuId = null;
      renderList();
    }
  });

  for (const id of ['editor-backdrop', 'settings-backdrop', 'confirm-backdrop', 'mcp-backdrop', 'open-backdrop']) {
    $(id).addEventListener('click', (event) => {
      if (event.target.id === id) $(id).classList.add('hidden');
    });
  }

  api.onState((next) => {
    const before = state.profiles.map((profile) => profile.id).join();
    const wasRunning = state.running || {};
    state = { ...state, ...next };
    // Do not yank the list out from under an open menu or dialog.
    renderBanners();
    renderSubtitle();
    if (listIsFree()) renderList();
    if (!$('settings-backdrop').classList.contains('hidden')) renderSettings();
    if (before !== state.profiles.map((profile) => profile.id).join()) loadAllDiskUsage();
    // A profile that just stopped is the one whose size has moved, and the one
    // whose cache can now be cleared - so measure it again rather than show a
    // figure from before it ran.
    for (const profile of state.profiles) {
      if (wasRunning[profile.id] && !state.running[profile.id]) {
        loadDiskUsage(profile.id, true);
      }
    }
  });

  // Sizes drift while Claude runs. The main process remembers a measurement
  // for a few minutes, so asking again on focus is cheap when it is recent.
  window.addEventListener('focus', loadAllDiskUsage);
}

wire();
refresh();
