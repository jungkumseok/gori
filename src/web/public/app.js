// gori web page. No framework: the DOM is built with h(), so text from the server is only ever
// inserted as text.

const app = document.getElementById('app');
const MIN_PASSWORD = 12;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError('Cannot reach the gori server', 0);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith('api/login') && !path.startsWith('api/setup')) {
    showLogin();
    throw new ApiError('Signed out', 401, data);
  }
  if (!res.ok) throw new ApiError(data?.error || `${res.status} ${res.statusText}`, res.status, data);
  return data;
}

function duration(ms) {
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.ceil(s / 60);
  return m < 60 ? `${m} min` : `${Math.ceil(m / 60)} h`;
}

function setScreen(...nodes) {
  app.replaceChildren(...nodes);
}

function brand() {
  return h('div', { class: 'brand' }, h('img', { src: 'favicon.svg', alt: '', width: 26, height: 26 }), h('span', {}, 'gori'));
}

function card(...children) {
  return h('div', { class: 'center' }, h('div', { class: 'card' }, brand(), ...children));
}

function passwordInput(autocomplete, label) {
  return h('input', { type: 'password', autocomplete, required: true, maxlength: 1024, 'aria-label': label });
}

function labeled(label, input, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, hint && h('span', { class: 'field-hint' }, hint));
}

// ---------- start ----------

async function boot() {
  let status;
  try {
    status = await api('GET', 'api/status');
  } catch (err) {
    setScreen(card(h('h1', {}, 'Can’t load'), h('p', { class: 'error-text' }, err.message)));
    return;
  }
  if (!status.configured) showSetup();
  else if (!status.authenticated) showLogin();
  else showMain();
}

// ---------- setup ----------

function setupToken() {
  return new URLSearchParams(location.hash.slice(1)).get('setup');
}

async function showSetup() {
  const token = setupToken();
  if (!token) {
    setScreen(card(
      h('h1', {}, 'Setup link required'),
      h('p', {}, 'The web admin isn’t set up yet. Setting it up needs the one-time link that the gori server writes to its log when it starts:'),
      h('pre', { class: 'hint' }, 'web setup: open https://<host>/#setup=<token> …'),
      h('p', { class: 'muted small' }, 'For a service installed with “gori service install”, find it with: journalctl -u gori'),
    ));
    return;
  }

  let setup;
  try {
    setup = await api('POST', 'api/setup/begin', { token });
  } catch (err) {
    if (err.status === 409) return boot();
    setScreen(card(h('h1', {}, 'Setup unavailable'), h('p', { class: 'error-text' }, err.message)));
    return;
  }

  const qr = h('div', { class: 'qr', role: 'img', 'aria-label': 'QR code for your authenticator app' });
  qr.innerHTML = setup.qrSvg; // made by the gori server from its own otpauth URI
  const copy = h('button', { type: 'button', class: 'btn btn-sm', onclick: async () => {
    await navigator.clipboard.writeText(setup.secret).catch(() => {});
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  } }, 'Copy');

  const password = passwordInput('new-password', 'Password');
  const repeat = passwordInput('new-password', 'Repeat password');
  const { field, error, submit } = codeForm(async (code) => {
    await api('POST', 'api/setup/confirm', { token, code, password: password.value });
    history.replaceState(null, '', location.pathname);
    showMain();
  }, {
    inputs: [password, repeat],
    check: () => {
      if (password.value.length < MIN_PASSWORD) return [password, `Choose a password of at least ${MIN_PASSWORD} characters.`];
      if (repeat.value !== password.value) return [repeat, 'The passwords don’t match.'];
      return null;
    },
  });

  setScreen(h('div', { class: 'center' }, h('div', { class: 'card card-wide' },
    brand(),
    h('h1', {}, 'Set up the web admin'),
    h('p', { class: 'muted' }, 'Signing in will take a password and a code from your authenticator app.'),
    h('form', { onsubmit: submit },
      h('ol', { class: 'steps' },
        h('li', {},
          h('p', {}, 'Scan this QR code with your authenticator app (Google Authenticator, 1Password, Authy, …).'),
          qr,
          h('p', { class: 'muted small' }, 'It will appear as ', h('strong', {}, setup.issuer), ` (${setup.account}).`),
          h('details', { class: 'manual' },
            h('summary', {}, 'Can’t scan? Enter the key by hand'),
            h('div', { class: 'secret-row' }, h('code', { class: 'secret' }, setup.secret.match(/.{1,4}/g).join(' ')), copy),
            h('p', { class: 'muted small' }, 'Time-based, SHA-1, 6 digits, 30 seconds.'),
          ),
        ),
        h('li', {},
          h('p', {}, 'Choose a password. A password manager can make and remember a long one.'),
          labeled('Password', password, `At least ${MIN_PASSWORD} characters.`),
          labeled('Repeat password', repeat),
        ),
        h('li', {},
          h('p', {}, 'Enter the 6-digit code that your authenticator app shows.'),
          h('div', { class: 'code-form' }, field, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Verify and finish')),
          error,
        ),
      ),
    ),
  )));
}

// ---------- sign-in ----------

/**
 * A 6-digit code input that submits itself once complete. `inputs` are the form's other fields
 * (disabled with it during a lockout); `check()` returns [input, message] to stop the submit, or null.
 */
function codeForm(onCode, { inputs = [], check = () => null } = {}) {
  const input = h('input', {
    class: 'code-input', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code',
    pattern: '[0-9]{6}', maxlength: 6, placeholder: '000000', required: true, 'aria-label': '6-digit code',
  });
  const all = [...inputs, input];
  const error = h('p', { class: 'error-text', role: 'alert' });
  let busy = false;
  let lockTimer = null;

  const lockFor = (ms) => {
    clearInterval(lockTimer);
    const until = Date.now() + ms;
    all.forEach((el) => (el.disabled = true));
    const tick = () => {
      const left = until - Date.now();
      if (left <= 0) {
        clearInterval(lockTimer);
        all.forEach((el) => (el.disabled = false));
        error.textContent = '';
        (all.find((el) => !el.value) ?? input).focus();
        return;
      }
      error.textContent = `Too many attempts. Try again in ${duration(left)}.`;
    };
    tick();
    lockTimer = setInterval(tick, 500);
  };

  const shake = (el) => {
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
  };

  const submit = async (e) => {
    e?.preventDefault();
    if (busy || all.some((el) => el.disabled)) return;
    const problem = check();
    if (problem) {
      error.textContent = problem[1];
      problem[0].focus();
      return;
    }
    const code = input.value.replace(/\D/g, '');
    if (code.length !== 6) {
      error.textContent = 'Enter the 6-digit code from your authenticator app.';
      input.focus();
      return;
    }
    busy = true;
    input.classList.add('busy');
    try {
      await onCode(code);
    } catch (err) {
      if (err.status === 429) {
        input.value = '';
        lockFor(err.data?.retryAfterMs ?? 5000);
        return;
      }
      error.textContent = err.message;
      // A rejected password at setup leaves the code unused; anything else needs a new code.
      const target = err.data?.field === 'password' ? inputs[0] : input;
      if (target === input) input.value = '';
      if (err.data?.retryAfterMs) lockFor(err.data.retryAfterMs);
      shake(target);
      target.focus();
    } finally {
      busy = false;
      input.classList.remove('busy');
    }
  };

  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value.length === 6) submit();
  });
  return { field: input, error, submit };
}

function showLogin() {
  stopPolling?.();
  if (app.querySelector('.login-card')) return;
  const password = passwordInput('current-password', 'Password');
  const { field, error, submit } = codeForm(async (code) => {
    await api('POST', 'api/login', { password: password.value, code });
    showMain();
  }, {
    inputs: [password],
    check: () => (password.value ? null : [password, 'Enter your password.']),
  });
  setScreen(h('div', { class: 'center' }, h('div', { class: 'card login-card' },
    brand(),
    h('h1', {}, 'Sign in'),
    h('form', { onsubmit: submit },
      labeled('Password', password),
      h('span', { class: 'field-label' }, 'Code from your authenticator app'),
      h('div', { class: 'code-form' }, field, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Sign in')),
      error,
    ),
  )));
  password.focus();
}

// ---------- signed in ----------

const POLL_MS = 3000;
let stopPolling = null;

function toast(message, kind = 'ok') {
  const el = h('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.classList.add('toast-out'), kind === 'warn' ? 8000 : 4000);
  setTimeout(() => el.remove(), kind === 'warn' ? 8400 : 4400);
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `${hrs} h` : `${Math.round(hrs / 24)} days`;
}

function shortDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function copyButton(text, label = 'Copy') {
  const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-xs', title: 'Copy to clipboard', onclick: async (e) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(text).catch(() => {});
    btn.textContent = 'Copied';
    setTimeout(() => (btn.textContent = label), 1500);
  } }, label);
  return btn;
}

/** Splits "a, b c" into ['a', 'b', 'c']. */
function words(text) {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

function showMain() {
  stopPolling?.();
  const state = { data: null, view: 'agents', filter: 'all', open: new Set(), stopped: false };
  const views = h('div', { class: 'segmented views', role: 'tablist', 'aria-label': 'View' });
  const summary = h('div', { class: 'summary' });
  const filters = h('div', { class: 'filters', role: 'tablist', 'aria-label': 'Networks' });
  const list = h('div', { class: 'agents' });
  const hostname = h('span', { class: 'muted host' });

  const signOut = h('button', { class: 'btn btn-sm', onclick: async () => {
    await api('POST', 'api/logout').catch(() => {});
    stopPolling?.();
    showLogin();
  } }, 'Sign out');
  const add = h('button', { class: 'btn btn-primary btn-sm', onclick: () => openAddAgent(state.data, refresh) }, 'Add agent');

  setScreen(
    h('header', { class: 'topbar' }, brand(), hostname, h('span', { class: 'spacer' }), add, signOut),
    h('div', { class: 'page' }, h('div', { class: 'toolbar' }, views, summary, filters), list),
  );

  /** Redraws, keeping keyboard focus where it was. */
  function render() {
    const focused = document.activeElement?.closest?.('[data-focus]')?.dataset.focus;
    draw();
    if (focused) app.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus();
  }

  function draw() {
    const { data } = state;
    hostname.textContent = data.server.hostname;
    const view = (key, label, count) => h('button', {
      class: `seg${state.view === key ? ' seg-on' : ''}`, role: 'tab', 'aria-selected': String(state.view === key), 'data-focus': `view:${key}`,
      onclick: () => { state.view = key; render(); },
    }, label, h('span', { class: 'chip-count' }, ` ${count}`));
    views.replaceChildren(view('agents', 'Agents', data.agents.length), view('groups', 'Groups', data.groups.length));
    if (state.view === 'groups') return drawGroups();
    const online = data.agents.filter((a) => a.connections.length).length;
    summary.replaceChildren(
      h('strong', {}, `${data.agents.length} ${data.agents.length === 1 ? 'agent' : 'agents'}`),
      h('span', { class: 'muted' }, ` · ${online} online`),
    );
    if (state.filter !== 'all' && !data.networks.some((n) => n.name === state.filter)) state.filter = 'all';
    const chip = (key, label, count) =>
      h('button', {
        class: `chip${state.filter === key ? ' chip-active' : ''}`, role: 'tab', 'aria-selected': String(state.filter === key), 'data-focus': `filter:${key}`,
        onclick: () => { state.filter = key; render(); },
      }, label, h('span', { class: 'chip-count' }, count));
    filters.replaceChildren(
      chip('all', 'All networks', data.agents.length),
      ...data.networks.map((n) => chip(n.name, n.name, `${n.online}/${n.agents}`)),
    );

    const agents = state.filter === 'all' ? data.agents : data.agents.filter((a) => a.networks.includes(state.filter));
    if (!data.agents.length) {
      list.replaceChildren(h('div', { class: 'empty' },
        h('p', {}, 'No agents are registered yet.'),
        h('p', { class: 'muted' }, 'Add one with its certificate or fingerprint.'),
        h('button', { class: 'btn btn-primary', onclick: () => openAddAgent(state.data, refresh) }, 'Add agent'),
      ));
      return;
    }
    list.replaceChildren(
      h('div', { class: 'row row-head' },
        h('span', {}, 'Agent'), h('span', {}, 'Networks'), h('span', {}, 'Connection'), h('span', {}, 'Fingerprint'), h('span', {}),
      ),
      ...agents.map((agent) => agentRow(agent, data.server.now)),
    );
  }

  function drawGroups() {
    const { data } = state;
    const newGroup = h('button', { class: 'btn btn-sm', 'data-focus': 'new-group', onclick: () => openGroup(null, data, refresh) }, 'New group');
    summary.replaceChildren(h('span', { class: 'muted' }, 'Rules given to a group apply to its members.'));
    filters.replaceChildren(newGroup);
    if (!data.groups.length) {
      list.replaceChildren(h('div', { class: 'empty' },
        h('p', {}, 'No groups yet.'),
        h('p', { class: 'muted' }, 'A group gives the same rules to several agents, and rules can name it as @group.'),
        h('button', { class: 'btn btn-primary', onclick: () => openGroup(null, data, refresh) }, 'New group'),
      ));
      return;
    }
    const byFp = new Map(data.agents.map((a) => [a.fingerprint, a]));
    list.replaceChildren(
      h('div', { class: 'row group-row row-head' }, h('span', {}, 'Group'), h('span', {}, 'Members'), h('span', {}, 'Rules'), h('span', {})),
      ...data.groups.map((g) => {
        const kinds = RULES.filter(({ kind }) => g.allow[kind] !== undefined);
        return h('div', { class: 'row group-row' },
          h('strong', { class: 'group-name' }, `@${g.name}`),
          h('span', { class: 'nets' }, g.members.length
            ? [...g.members].sort((x, y) => (byFp.get(x)?.name ?? x).localeCompare(byFp.get(y)?.name ?? y)).map((fp) => {
              const a = byFp.get(fp);
              const on = a?.connections.length > 0;
              return h('span', { class: `net${on ? ' net-on' : ''}`, title: on ? 'Online' : 'Offline' }, a?.name ?? fp.slice(0, 12));
            })
            : h('span', { class: 'muted small' }, 'No members')),
          h('span', { class: 'group-rules' }, kinds.length
            ? kinds.map(({ kind, short }) => h('span', { class: 'group-rule' },
              h('span', { class: 'muted small' }, `${short} `),
              ruleView([{ from: null, patterns: g.allow[kind] }])))
            : h('span', { class: 'muted small' }, 'No rules: a label only')),
          h('span', { class: 'actions' },
            h('button', { class: 'btn btn-ghost btn-xs', 'data-focus': `edit-group:${g.name}`, onclick: () => openGroup(g, data, refresh) }, 'Edit'),
            h('button', { class: 'btn btn-ghost btn-xs btn-danger', 'data-focus': `remove-group:${g.name}`, onclick: () => confirmRemoveGroup(g, refresh) }, 'Delete'),
          ),
        );
      }),
    );
  }

  function agentRow(agent, now) {
    const connected = new Set(agent.connections.map((c) => c.network));
    const isOpen = state.open.has(agent.fingerprint);
    const toggle = () => {
      if (isOpen) state.open.delete(agent.fingerprint);
      else state.open.add(agent.fingerprint);
      render();
    };
    const first = agent.connections[0];
    const remove = h('button', { class: 'btn btn-ghost btn-xs btn-danger', 'data-focus': `remove:${agent.fingerprint}`, onclick: (e) => {
      e.stopPropagation();
      confirmRemove(agent, refresh);
    } }, 'Remove');
    const row = h('div', {
      class: `row${isOpen ? ' row-open' : ''}`, tabindex: 0, role: 'button', 'aria-expanded': String(isOpen), 'data-focus': `row:${agent.fingerprint}`,
      onclick: toggle, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
    },
      h('span', { class: 'agent-name' },
        h('span', { class: `dot${connected.size ? ' dot-on' : ''}`, title: connected.size ? 'Online' : 'Offline' }),
        h('strong', {}, agent.name),
        agent.admin && h('span', { class: 'badge' }, 'admin'),
        agent.groups.length > 0 && h('span', { class: 'muted small groups' }, agent.groups.map((g) => `@${g}`).join(' ')),
      ),
      h('span', { class: 'nets' }, agent.networks.map((n) =>
        h('span', { class: `net${connected.has(n) ? ' net-on' : ''}`, title: connected.has(n) ? `Connected in ${n}` : `Not connected in ${n}` }, n))),
      h('span', { class: 'conn' }, first
        ? [h('span', { class: 'mono' }, first.address ?? '—'), h('span', { class: 'muted small' }, now - first.connectedAt < 60_000 ? ' just connected' : ` for ${ago(now - first.connectedAt)}`)]
        : h('span', { class: 'muted' }, 'Offline')),
      h('span', { class: 'fp mono', title: agent.fingerprint }, `${agent.fingerprint.slice(0, 12)}…`),
      h('span', { class: 'actions' }, remove),
    );
    if (!isOpen) return row;
    return h('div', { class: 'row-group' }, row, agentDetails(agent, now));
  }

  function agentDetails(agent, now) {
    const facts = [
      ['Name', h('span', { class: 'admin-fact' },
        agent.name,
        h('button', { class: 'btn btn-ghost btn-xs', 'data-focus': `rename:${agent.fingerprint}`, onclick: () => openRename(agent, state.data, refresh) }, 'Rename'),
      )],
      ['Fingerprint', h('span', { class: 'fp-full' }, h('code', {}, agent.fingerprint), copyButton(agent.fingerprint))],
      ['Registered', [
        agent.registeredAt ? shortDate(Date.parse(agent.registeredAt)) : 'unknown',
        agent.registeredBy && h('span', { class: 'muted' }, ` by ${agent.registeredBy.name ?? `${agent.registeredBy.fingerprint.slice(0, 12)}…`}`),
      ]],
    ];
    facts.push(['Networks', h('span', { class: 'admin-fact' },
      agent.networks.join(', '),
      h('button', { class: 'btn btn-ghost btn-xs', 'data-focus': `networks:${agent.fingerprint}`, onclick: () => openNetworks(agent, state.data, refresh) }, 'Change'),
    )]);
    if (agent.groups.length) facts.push(['Groups', agent.groups.join(', ')]);
    facts.push(['Admin', h('span', { class: 'admin-fact' },
      agent.admin ? 'Yes: manages agents in its networks over the network' : h('span', { class: 'muted' }, 'No'),
      h('button', {
        class: 'btn btn-ghost btn-xs', 'data-focus': `admin:${agent.fingerprint}`,
        onclick: () => confirmAdmin(agent, !agent.admin, refresh),
      }, agent.admin ? 'Revoke' : 'Make admin'),
    )]);
    const edit = h('button', { class: 'btn btn-sm', 'data-focus': `edit:${agent.fingerprint}`, onclick: () => openPermissions(agent, state.data, refresh) }, 'Edit rules and limits');
    return h('div', { class: 'details' },
      h('dl', { class: 'facts' }, facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('div', { class: 'perms' },
        h('div', { class: 'perms-head' }, h('h3', {}, 'Permissions'), edit),
        h('dl', { class: 'facts' },
          RULES.flatMap(({ kind, short }) => [h('dt', {}, short), h('dd', {}, ruleView(sourcesOf(agent, state.data.groups, kind)))]),
          h('dt', {}, 'Rate limit'),
          h('dd', {}, agent.limits
            ? limitText(agent.limits)
            : [limitText(state.data.server.rateLimit), h('span', { class: 'muted' }, ' (server default)')]),
        ),
      ),
      agent.connections.length === 0
        ? h('p', { class: 'muted' }, 'Not connected. Connection details and methods show while it is online.')
        : agent.connections.map((c) => {
          const left = c.certExpiresAt - now;
          return h('div', { class: 'connection' },
            h('div', { class: 'connection-head' },
              h('span', { class: 'net net-on' }, c.network),
              h('span', { class: 'mono' }, c.address ?? '—'),
              h('span', { class: 'muted small' }, now - c.connectedAt < 60_000 ? 'just connected' : `connected ${ago(now - c.connectedAt)} ago`),
              h('span', { class: `small${left < 30 * 86_400_000 ? ' warn-text' : ' muted'}` }, `certificate expires ${shortDate(c.certExpiresAt)}`),
            ),
            c.description && h('p', {}, c.description),
            c.methods.length
              ? h('ul', { class: 'methods' }, c.methods.map((m) =>
                h('li', {}, h('code', {}, m.name), m.description && h('span', { class: 'muted' }, ` — ${m.description}`))))
              : h('p', { class: 'muted small' }, 'No methods advertised.'),
          );
        }),
    );
  }

  let timer = null;
  let drawn = { key: null, at: 0 };
  async function refresh() {
    clearTimeout(timer);
    try {
      const data = await api('GET', 'api/agents');
      if (state.stopped) return;
      state.data = data;
      // Redraw when something changed, or each minute for the times, but not while text in the
      // list is selected (someone copying a fingerprint).
      const key = JSON.stringify({ ...data, server: { ...data.server, now: 0 } });
      const selecting = !window.getSelection().isCollapsed && list.contains(window.getSelection().anchorNode);
      if ((key !== drawn.key || Date.now() - drawn.at > 60_000) && !selecting) {
        render();
        drawn = { key, at: Date.now() };
      }
    } catch (err) {
      if (state.stopped || err.status === 401) return;
      summary.replaceChildren(h('span', { class: 'error-text' }, err.message));
    }
    if (!state.stopped) timer = setTimeout(refresh, POLL_MS);
  }
  stopPolling = () => {
    state.stopped = true;
    clearTimeout(timer);
  };
  refresh();
}

const RULES = [
  { kind: 'publish', short: 'Publishes to', label: 'Publish', hint: 'Topics it may publish to.', example: 'status.*' },
  { kind: 'subscribe', short: 'Subscribes to', label: 'Subscribe', hint: 'Topics it may subscribe to.', example: 'tasks.*' },
  { kind: 'call', short: 'Calls', label: 'Call', hint: 'agent:method it may request; a bare agent means any method.', example: 'writer:draft\n@tools:*' },
  { kind: 'send', short: 'Messages', label: 'Message', hint: 'Agents it may send direct messages to.', example: 'planner' },
  { kind: 'from', short: 'Accepts from', label: 'Accept from', hint: 'Agents that may call or message it.', example: '@leads' },
];

/** The groups of an agent that have a rule of this kind. */
function groupSources(agent, groups, kind) {
  return agent.groups.flatMap((name) => {
    const patterns = groups.find((g) => g.name === name)?.allow[kind];
    return patterns === undefined ? [] : [{ from: `@${name}`, patterns }];
  });
}

/** Where an agent's rule of one kind comes from: its own rule (if it has one), then its groups'. */
function sourcesOf(agent, groups, kind, own = agent.allow[kind]) {
  return [...(own === undefined ? [] : [{ from: null, patterns: own }]), ...groupSources(agent, groups, kind)];
}

/** A rule as the server applies it: anything when nothing defines it, else the union of the patterns. */
function ruleView(sources) {
  if (sources.length === 0) return h('span', { class: 'muted' }, 'anything');
  if (sources.every((s) => s.patterns.length === 0)) return h('span', { class: 'warn-text' }, 'nothing');
  return h('span', { class: 'patterns' }, sources.filter((s) => s.patterns.length).map((s) => [
    ...s.patterns.map((p) => h('code', { class: 'pattern' }, p)),
    s.from && h('span', { class: 'muted small' }, `from ${s.from}`),
  ]));
}

function limitText(limits) {
  return limits ? `${limits.rate} messages/s, bursts of ${limits.burst}` : 'none';
}

function segmented(options, value, onChange) {
  const buttons = options.map(([key, label]) => h('button', {
    type: 'button', class: `seg${key === value ? ' seg-on' : ''}`, 'aria-pressed': String(key === value),
    onclick: () => {
      for (const b of buttons) {
        const on = b === buttons[options.findIndex(([k]) => k === key)];
        b.classList.toggle('seg-on', on);
        b.setAttribute('aria-pressed', String(on));
      }
      onChange(key);
    },
  }, label));
  return h('div', { class: 'segmented' }, buttons);
}

function lines(text) {
  return [...new Set(text.split('\n').map((s) => s.trim()).filter(Boolean))];
}

/** A footer note that turns into an error message: the dialog body scrolls, and could hide one. */
function footNote(hint) {
  const el = h('span', { class: 'muted small foot-note', role: 'alert' }, hint);
  return {
    el,
    reset() { el.className = 'muted small foot-note'; el.textContent = hint; },
    fail(message) { el.className = 'error-text small foot-note'; el.textContent = message; },
  };
}

/**
 * The editor of one set of rules (an agent's own or a group's). `note(kind, patterns)` may return
 * a line to show under a kind, given what the editor holds for it now.
 */
function ruleFields(allow, note = () => null) {
  const fields = RULES.map(({ kind, label, hint, example }) => {
    const own = allow[kind];
    let mode = own === undefined ? 'any' : own.length ? 'only' : 'none';
    const patterns = h('textarea', {
      class: 'mono', rows: Math.min(6, Math.max(2, (own?.length ?? 0) + 1)), spellcheck: 'false', autocomplete: 'off',
      placeholder: `One per line, for example:\n${example}`, 'aria-label': `${label} patterns`,
    });
    patterns.value = (own ?? []).join('\n');
    const extra = h('p', { class: 'field-hint rule-groups' });
    const value = () => (mode === 'any' ? undefined : mode === 'none' ? [] : lines(patterns.value));
    const sync = () => {
      patterns.hidden = mode !== 'only';
      extra.replaceChildren(note(kind, value()) ?? '');
    };
    patterns.addEventListener('input', sync);
    const el = h('fieldset', { class: 'rule' },
      h('div', { class: 'rule-head' },
        h('legend', {}, label),
        segmented([['any', 'Anything'], ['only', 'Only these'], ['none', 'Nothing']], mode, (next) => {
          mode = next;
          sync();
          if (mode === 'only') patterns.focus();
        }),
      ),
      h('p', { class: 'field-hint' }, hint),
      patterns,
      extra,
    );
    sync();
    return { kind, label, el, value, mode: () => mode };
  });
  return {
    els: fields.map((f) => f.el),
    /** The rules as the API takes them, or throws an Error to show. */
    read() {
      const rules = {};
      for (const f of fields) {
        const v = f.value();
        if (f.mode() === 'only' && v.length === 0) throw new Error(`Enter at least one pattern for ${f.label}, or choose Nothing.`);
        if (v !== undefined) rules[f.kind] = v;
      }
      return rules;
    },
  };
}

const RULES_INTRO = 'Patterns use * for any run of characters; @group matches the members of a group. A request or message needs both sides to agree. Changes apply right away, also to connected agents.';

function openPermissions(agent, data, onDone) {
  const note = footNote('Group rules are edited under Groups.');
  const rules = ruleFields(agent.allow, (kind, own) => {
    const inherited = groupSources(agent, data.groups, kind);
    if (!inherited.length) return null;
    return [
      `In effect, with ${inherited.map((s) => s.from).join(', ')}: `,
      ruleView([...(own === undefined ? [] : [{ from: null, patterns: own }]), ...inherited]),
    ];
  });

  const defaults = data.server.rateLimit;
  let limitMode = agent.limits ? 'custom' : 'default';
  const start = agent.limits ?? defaults ?? { rate: 50, burst: 100 };
  const rate = h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: start.rate, 'aria-label': 'Messages per second' });
  const burst = h('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', value: start.burst, 'aria-label': 'Burst' });
  const custom = h('div', { class: 'limit-inputs' },
    h('label', {}, rate, h('span', { class: 'muted small' }, 'messages per second')),
    h('label', {}, burst, h('span', { class: 'muted small' }, 'at most at once')),
  );
  const syncLimits = () => { custom.hidden = limitMode !== 'custom'; };
  syncLimits();

  const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    note.reset();
    let allow;
    try {
      allow = rules.read();
    } catch (err) {
      return note.fail(err.message);
    }
    let limits = null;
    if (limitMode === 'custom') {
      limits = { rate: Number(rate.value), burst: Number(burst.value) };
      if (!(limits.rate > 0)) return note.fail('Enter a rate above 0 messages per second.');
      if (!(Number.isInteger(limits.burst) && limits.burst > 0)) return note.fail('Enter a burst that is a whole number above 0.');
    }
    saveBtn.disabled = true;
    try {
      const result = await api('PUT', `api/agents/${agent.fingerprint}/permissions`, { allow, limits, revision: agent.revision });
      d.close();
      toast(result.changes.length ? `Saved the rules and limits of “${agent.name}”.` : 'Nothing changed.');
      onDone();
    } catch (err) {
      note.fail(err.message);
      saveBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, `Rules and limits of “${agent.name}”`)),
    h('div', { class: 'dialog-body' },
      h('p', { class: 'muted small' }, RULES_INTRO),
      rules.els,
      h('fieldset', { class: 'rule' },
        h('div', { class: 'rule-head' },
          h('legend', {}, 'Rate limit'),
          segmented([['default', 'Server default'], ['custom', 'Custom']], limitMode, (next) => {
            limitMode = next;
            syncLimits();
            if (limitMode === 'custom') rate.focus();
          }),
        ),
        h('p', { class: 'field-hint' }, `Events, requests, advertisements and directory queries. The server default is ${defaults ? `${defaults.rate} messages/s, bursts of ${defaults.burst}` : 'no limit'}.`),
        custom,
      ),
    ),
    h('div', { class: 'dialog-foot' },
      note.el,
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      saveBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-lg');
  form.querySelector('.seg-on')?.focus();
}

/** Creates a group (group is null) or edits one: its members and its rules. */
function openGroup(group, data, onDone) {
  const note = footNote(group ? '' : 'A group exists while it has members or rules.');
  const name = h('input', { name: 'group', required: true, maxlength: 64, autocomplete: 'off', spellcheck: 'false', placeholder: 'For example: workers' });
  const members = new Set(group?.members ?? []);
  const picks = h('div', { class: 'net-picks member-picks' });
  const syncPicks = () => picks.replaceChildren(...data.agents.map((a) => h('button', {
    type: 'button', class: `net net-pick${members.has(a.fingerprint) ? ' net-on' : ''}`, 'aria-pressed': String(members.has(a.fingerprint)),
    onclick: () => {
      if (members.has(a.fingerprint)) members.delete(a.fingerprint);
      else members.add(a.fingerprint);
      syncPicks();
    },
  }, a.name)));
  syncPicks();
  const rules = ruleFields(group?.allow ?? {});

  const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, group ? 'Save' : 'Create group');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    note.reset();
    const groupName = group ? group.name : name.value.trim().replace(/^@/, '');
    if (!groupName) return note.fail('Enter a name for the group.');
    let allow;
    try {
      allow = rules.read();
    } catch (err) {
      return note.fail(err.message);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(groupName)) {
      return note.fail('A group name is 1–64 letters, digits, dots, dashes or underscores, and starts with a letter or digit.');
    }
    saveBtn.disabled = true;
    try {
      const result = await api('PUT', `api/groups/${groupName}`, {
        allow, members: [...members], create: !group, revision: group?.revision,
      });
      d.close();
      toast(!group ? `Created @${groupName}.` : result.changes.length ? `Saved @${groupName}.` : 'Nothing changed.');
      onDone();
    } catch (err) {
      note.fail(err.message);
      saveBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, group ? `Group @${group.name}` : 'New group')),
    h('div', { class: 'dialog-body' },
      !group && labeled('Name', name, 'Rules refer to it as @name.'),
      h('div', { class: 'field' },
        h('span', { class: 'field-label' }, 'Members'),
        data.agents.length ? picks : h('p', { class: 'muted small' }, 'No agents are registered yet.'),
        h('span', { class: 'field-hint' }, 'Click an agent to add it to the group or take it out.'),
      ),
      h('p', { class: 'muted small' }, `Rules for every member. They add to each member’s own rules, and to those of its other groups. ${RULES_INTRO}`),
      rules.els,
    ),
    h('div', { class: 'dialog-foot' },
      note.el,
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      saveBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-lg');
  (group ? picks.querySelector('button') : name)?.focus();
}

function confirmAdmin(agent, admin, onDone) {
  const error = h('p', { class: 'error-text', role: 'alert' });
  const okBtn = h('button', { class: admin ? 'btn btn-primary' : 'btn btn-danger-solid', type: 'submit' }, admin ? 'Make admin' : 'Revoke');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    okBtn.disabled = true;
    try {
      await api('PUT', `api/agents/${agent.fingerprint}/admin`, { admin });
      d.close();
      toast(admin ? `“${agent.name}” is now an admin.` : `“${agent.name}” is no longer an admin.`);
      onDone();
    } catch (err) {
      error.textContent = err.message;
      okBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, admin ? `Make “${agent.name}” an admin?` : `Revoke the admin rights of “${agent.name}”?`)),
    h('div', { class: 'dialog-body' },
      admin
        ? [
          h('p', {}, 'It may then call the server agent, gori, to register and remove agents in the network it is connected to, and to edit their rules, groups and limits.'),
          h('p', { class: 'muted' }, 'It can never give an agent more than it has itself, nor change agents that are also in other networks, nor make admins.'),
        ]
        : [
          h('p', {}, 'It can no longer manage agents over the network.'),
          h('p', { class: 'muted' }, 'Agents it registered stay registered, with the rules they have.'),
        ],
      h('p', { class: 'muted small' }, 'This applies right away, also to a connected agent.'),
      error,
    ),
    h('div', { class: 'dialog-foot' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      okBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-sm');
  okBtn.focus();
}

function confirmRemoveGroup(group, onDone) {
  const error = h('p', { class: 'error-text', role: 'alert' });
  const removeBtn = h('button', { class: 'btn btn-danger-solid', type: 'submit' }, 'Delete');
  const count = group.members.length;
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    removeBtn.disabled = true;
    try {
      await api('DELETE', `api/groups/${group.name}`);
      d.close();
      toast(`Deleted @${group.name}.`);
      onDone();
    } catch (err) {
      error.textContent = err.message;
      removeBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, `Delete @${group.name}?`)),
    h('div', { class: 'dialog-body' },
      h('p', {}, `Its rules are deleted${count ? `, and its ${count === 1 ? 'member leaves' : `${count} members leave`} it` : ''}. The agents stay registered.`),
      h('p', { class: 'muted' }, 'Rules of other agents that name @' + group.name + ' stay, but match no one until the group is used again.'),
      error,
    ),
    h('div', { class: 'dialog-foot' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      removeBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-sm');
  removeBtn.focus();
}

function dialog(...children) {
  const d = h('dialog', { class: 'dialog' }, ...children);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}

/** The SHA-256 fingerprint of a PEM certificate, as the server computes it, or null. */
async function pemFingerprint(pem) {
  const match = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
  if (!match || !crypto.subtle) return null;
  try {
    const der = Uint8Array.from(atob(match[1].replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
    return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/** A networks field: names separated by commas, with a toggle chip for each network the server knows. */
function networkPicker(known, initial = [], onChange = () => {}) {
  const input = h('input', { name: 'networks', required: true, autocomplete: 'off', spellcheck: 'false', placeholder: `For example: ${known[0] ?? 'research'}` });
  input.value = initial.join(', ');
  const chips = h('div', { class: 'net-picks' });
  const names = [...new Set([...known, ...initial])].sort();
  const sync = () => {
    const chosen = new Set(words(input.value));
    chips.replaceChildren(...names.map((n) => h('button', {
      type: 'button', class: `net net-pick${chosen.has(n) ? ' net-on' : ''}`, 'aria-pressed': String(chosen.has(n)),
      onclick: () => {
        const list = words(input.value);
        input.value = (list.includes(n) ? list.filter((x) => x !== n) : [...list, n]).join(', ');
        sync();
      },
    }, n)));
    onChange(words(input.value));
  };
  input.addEventListener('input', sync);
  sync();
  return {
    input,
    value: () => words(input.value),
    field: h('div', { class: 'field' },
      h('label', { class: 'field-label', for: 'networks-input' }, 'Networks'),
      Object.assign(input, { id: 'networks-input' }),
      names.length > 0 && chips,
      h('span', { class: 'field-hint' }, 'One or more, separated by commas. An agent only sees agents in its networks.'),
    ),
  };
}

/** Whether a `*` glob matches the whole of `value`, as the server matches agent names. */
function globMatch(pattern, value) {
  const re = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${re}$`, 's').test(value);
}

/**
 * The rules, of any agent or group, whose agent patterns are affected by renaming `from` to `to`:
 * exact references, and wildcard patterns that stop or start matching.
 */
function renameEffects(data, from, to) {
  const effects = { exact: [], stops: [], starts: [] };
  const subjects = [
    ...data.agents.map((a) => ({ label: a.name, allow: a.allow })),
    ...data.groups.map((g) => ({ label: `@${g.name}`, allow: g.allow })),
  ];
  for (const { label, allow } of subjects) {
    for (const kind of ['call', 'send', 'from']) {
      for (const pattern of allow[kind] ?? []) {
        const agentPart = kind === 'call' && pattern.includes(':') ? pattern.slice(0, pattern.indexOf(':')) : pattern;
        if (agentPart.startsWith('@')) continue;
        const item = { label, kind, pattern };
        if (agentPart === from) effects.exact.push(item);
        else if (globMatch(agentPart, from) && !(to && globMatch(agentPart, to))) effects.stops.push(item);
        else if (to && !globMatch(agentPart, from) && globMatch(agentPart, to)) effects.starts.push(item);
      }
    }
  }
  return effects;
}

function openRename(agent, data, onDone) {
  const note = footNote('');
  const name = h('input', { name: 'name', required: true, maxlength: 64, autocomplete: 'off', spellcheck: 'false' });
  name.value = agent.name;
  const updateRules = h('input', { type: 'checkbox', checked: true });
  const effectsBox = h('div', { class: 'rename-effects' });
  const list = (items) => h('ul', { class: 'effects' }, items.map((i) =>
    h('li', {}, h('strong', {}, i.label), ` ${i.kind} `, h('code', { class: 'pattern' }, i.pattern))));
  const sync = () => {
    const to = name.value.trim();
    const effects = renameEffects(data, agent.name, to === agent.name ? '' : to);
    const parts = [];
    if (effects.exact.length) {
      parts.push(h('label', { class: 'check' }, updateRules,
        h('span', {}, `Change rules that name “${agent.name}” to the new name (${effects.exact.length})`)), list(effects.exact));
    }
    if (effects.stops.length) parts.push(h('p', { class: 'warn-text small' }, `These patterns match “${agent.name}” but not the new name, so they will no longer apply to it. They are not changed:`), list(effects.stops));
    if (effects.starts.length) parts.push(h('p', { class: 'warn-text small' }, 'These patterns will apply to it under the new name:'), list(effects.starts));
    effectsBox.replaceChildren(...parts);
  };
  name.addEventListener('input', sync);
  sync();

  const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Rename');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    note.reset();
    const to = name.value.trim();
    if (to === agent.name) return d.close();
    saveBtn.disabled = true;
    try {
      const result = await api('PUT', `api/agents/${agent.fingerprint}/name`, { name: to, updateRules: updateRules.checked });
      d.close();
      toast(`Renamed “${result.from}” to “${result.agent.name}”${result.updated.length ? `, and updated ${result.updated.length} ${result.updated.length === 1 ? 'rule' : 'rules'}` : ''}.`);
      onDone();
    } catch (err) {
      note.fail(err.message);
      saveBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, `Rename “${agent.name}”`)),
    h('div', { class: 'dialog-body' },
      labeled('New name', name, 'Letters, digits, - _ and . Other agents see the new name at once.'),
      effectsBox,
      h('p', { class: 'muted small' }, `“${agent.name}” stays reserved for this certificate: admin agents can’t give it to another agent.`),
    ),
    h('div', { class: 'dialog-foot' },
      note.el,
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      saveBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-md');
  name.select();
}

function openNetworks(agent, data, onDone) {
  const note = footNote('');
  const connected = new Set(agent.connections.map((c) => c.network));
  const warning = h('p', { class: 'warn-text small' });
  const networks = networkPicker(data.networks.map((n) => n.name), agent.networks, (chosen) => {
    const cut = [...connected].filter((n) => !chosen.includes(n));
    warning.textContent = cut.length ? `It is connected in ${cut.join(', ')}, and will be disconnected there right away.` : '';
  });
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    note.reset();
    if (networks.value().length === 0) return note.fail('Keep at least one network. To take the agent off the server, remove it instead.');
    saveBtn.disabled = true;
    try {
      const result = await api('PUT', `api/agents/${agent.fingerprint}/networks`, { networks: networks.value() });
      d.close();
      toast(result.added.length || result.removed.length ? `“${agent.name}” is now in ${result.agent.networks.join(', ')}.` : 'Nothing changed.');
      onDone();
    } catch (err) {
      note.fail(err.message);
      saveBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, `Networks of “${agent.name}”`)),
    h('div', { class: 'dialog-body' },
      networks.field,
      warning,
      h('p', { class: 'muted small' }, 'It can connect in any of its networks, and sees only the agents there. Its name, rules and groups stay the same in each.'),
    ),
    h('div', { class: 'dialog-foot' },
      note.el,
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      saveBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-md');
  networks.input.focus();
}

function openAddAgent(data, onDone) {
  const known = data?.networks.map((n) => n.name) ?? [];
  const name = h('input', { name: 'name', required: true, maxlength: 64, autocomplete: 'off', spellcheck: 'false', placeholder: 'For example: summarizer' });
  const networks = networkPicker(known);
  const groups = h('input', { name: 'groups', autocomplete: 'off', spellcheck: 'false', placeholder: 'Optional' });
  const admin = h('input', { type: 'checkbox', name: 'admin' });
  const file = h('input', { type: 'file', accept: '.pem,.crt,.cer,application/x-pem-file', class: 'file-input' });
  const fingerprint = h('input', { name: 'fingerprint', autocomplete: 'off', spellcheck: 'false', class: 'mono', placeholder: '64 hex digits, with or without colons' });
  const preview = h('p', { class: 'muted small fp-preview' });
  const error = h('p', { class: 'error-text', role: 'alert' });
  let certificate = null;
  let mode = 'file';

  file.addEventListener('change', async () => {
    certificate = null;
    preview.textContent = '';
    const f = file.files[0];
    if (!f) return;
    if (f.size > 32 * 1024) {
      preview.textContent = 'That file is too large to be a certificate.';
      return;
    }
    certificate = await f.text();
    const fp = await pemFingerprint(certificate);
    preview.textContent = fp ? `Fingerprint ${fp.slice(0, 16)}…${fp.slice(-8)}` : 'This doesn’t look like a PEM certificate. Choose the agent’s .pem certificate, not its key.';
    if (!name.value && fp) name.value = f.name.replace(/\.(pem|crt|cer)$/i, '').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
  });

  const tabFile = h('button', { type: 'button', class: 'seg seg-on', 'aria-pressed': 'true', onclick: () => setMode('file') }, 'Certificate file');
  const tabFp = h('button', { type: 'button', class: 'seg', 'aria-pressed': 'false', onclick: () => setMode('fp') }, 'Fingerprint');
  const fileBox = h('div', { class: 'id-box' }, file, preview);
  const fpBox = h('div', { class: 'id-box', hidden: true }, fingerprint, h('p', { class: 'muted small' }, 'On the agent’s machine: gori fingerprint agent.pem'));
  function setMode(next) {
    mode = next;
    tabFile.classList.toggle('seg-on', mode === 'file');
    tabFp.classList.toggle('seg-on', mode === 'fp');
    tabFile.setAttribute('aria-pressed', String(mode === 'file'));
    tabFp.setAttribute('aria-pressed', String(mode === 'fp'));
    fileBox.hidden = mode !== 'file';
    fpBox.hidden = mode !== 'fp';
    (mode === 'file' ? file : fingerprint).focus();
  }

  const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add agent');
  const form = h('form', { method: 'dialog', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    const body = {
      name: name.value.trim(),
      networks: networks.value(),
      groups: words(groups.value).map((g) => g.replace(/^@/, '')),
      admin: admin.checked,
    };
    if (mode === 'file') {
      if (!certificate) {
        error.textContent = 'Choose the agent’s certificate file, or switch to Fingerprint.';
        return;
      }
      body.certificate = certificate;
    } else {
      body.fingerprint = fingerprint.value;
    }
    submitBtn.disabled = true;
    try {
      const result = await api('POST', 'api/agents', body);
      d.close();
      toast(`Added “${result.agent.name}” to ${result.agent.networks.join(', ')}.`);
      if (result.warning) toast(result.warning, 'warn');
      onDone();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, 'Add agent')),
    h('div', { class: 'dialog-body' },
      labeled('Name', name, 'How other agents address it. Letters, digits, - _ and .'),
      networks.field,
      labeled('Groups', groups, 'Optional. Rules given to a group apply to its members.'),
      h('div', { class: 'field' },
        h('span', { class: 'field-label' }, 'Identity'),
        h('div', { class: 'segmented' }, tabFile, tabFp),
        fileBox, fpBox,
      ),
      h('label', { class: 'check' }, admin, h('span', {}, 'Admin: may register and manage agents in its networks over the network')),
      error,
    ),
    h('div', { class: 'dialog-foot' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      submitBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-md');
  name.focus();
}

function confirmRemove(agent, onDone) {
  const error = h('p', { class: 'error-text', role: 'alert' });
  const removeBtn = h('button', { class: 'btn btn-danger-solid', type: 'submit' }, 'Remove');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    removeBtn.disabled = true;
    try {
      await api('DELETE', `api/agents/${agent.fingerprint}`);
      d.close();
      toast(`Removed “${agent.name}”.`);
      onDone();
    } catch (err) {
      error.textContent = err.message;
      removeBtn.disabled = false;
    }
  } },
    h('div', { class: 'dialog-head' }, h('h2', {}, `Remove “${agent.name}”?`)),
    h('div', { class: 'dialog-body' },
      h('p', {}, agent.connections.length
        ? 'It will be disconnected right away, and can’t connect again with this certificate.'
        : 'It can’t connect again with this certificate.'),
      h('p', { class: 'muted' }, 'Its rules, groups and limits are deleted. To bring it back, add it again.'),
      error,
    ),
    h('div', { class: 'dialog-foot' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
      removeBtn,
    ),
  );
  const d = dialog(form);
  d.classList.add('dialog-sm');
  removeBtn.focus();
}

window.addEventListener('hashchange', () => setupToken() && boot());
boot();
