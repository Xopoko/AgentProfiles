'use strict';
// The orchestration canvas: the subagents-on-codex scheme as nodes on a board.
// State lives in S; build() makes the DOM for it, update() applies a change,
// and every change goes to the server, which writes the mod's settings file.

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const ICONS = {
  orch: '<rect x="9" y="2.5" width="6" height="6" rx="1.2"/><rect x="3" y="15.5" width="6" height="6" rx="1.2"/><rect x="15" y="15.5" width="6" height="6" rx="1.2"/><path d="M12 8.5v3.5M6 15.5V14a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1.5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  sparkle: '<path d="M12 3.5 13.9 9 19.5 11 13.9 13 12 18.5 10.1 13 4.5 11 10.1 9z"/><path d="M19 3v3M17.5 4.5h3"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4.5M9.5 4.5h5M9 13.5v1.5M15 13.5v1.5M2 13.5h2M20 13.5h2"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  asterisk: '<path d="M12 4v16M5.1 8l13.8 8M5.1 16 18.9 8"/>',
  zap: '<path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12z"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/>',
  shield: '<path d="M12 21.5s7.5-3.6 7.5-9.5V5.5L12 2.5l-7.5 3V12c0 5.9 7.5 9.5 7.5 9.5z"/>',
  caret: '<path d="m7 10 5 5 5-5"/>',
  warn: '<path d="M10.3 4 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
  check: '<path d="M5 12.5 10 17.5 19.5 7"/>',
  grip: '<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  file: '<path d="M14.5 2.5H7a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"/><path d="M14 2.5V7h5M9 13h6M9 17h4"/>',
  broom: '<path d="M19 3 11.5 10.5M8 12l4 4M4.5 21c1-4 3-7 6-8l2 2c-1 3-4 5-8 6z"/>',
};
const icon = (name, size = 16, extra = '') => `<svg class="i ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const caret = icon('caret', 13, 'caret');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const SANDBOX = [
  { id: 'workspace-write', label: 'Песочница', hint: 'правят файлы, не коммитят' },
  { id: 'full-access', label: 'Полный доступ', hint: 'без песочницы' },
  { id: 'read-only', label: 'Только чтение', hint: 'все агенты' },
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CLAUDE_LABELS = { 'claude-fable-5-2': 'Fable 5.2', 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5' };
const claudeLabel = id => CLAUDE_LABELS[id] ?? id.replace(/^claude-/, '');
const LANE_OF = { antigravity: 'subs', copilot: 'subs', local: 'local', claude: 'claude' };
const LANES = {
  codex: { name: 'Codex', note: 'Usage подписки ChatGPT. Аккаунт за аккаунтом.' },
  subs: { name: 'Подписки', note: 'Свой usage у Gemini и Copilot.' },
  local: { name: 'Локально', note: 'Бесплатно, на видеокарте этой машины.' },
  claude: { name: 'Claude Code', note: 'Подписка Claude, как у оркестратора.' },
};
const NAMES = { antigravity: 'Gemini', copilot: 'Copilot', local: 'Qwen 4', claude: 'Claude Code' };
const isMain = name => name.toLowerCase() === 'main';

// ---------- Scheme <-> state ----------
let S = null, INFO = null, etag = 'none', source = 'env', problem = null;

function fromScheme(scheme) {
  const lanes = [];
  for (const entry of scheme.fallback) {
    const id = LANE_OF[entry.id];
    let lane = lanes.find(l => l.id === id);
    if (!lane) lanes.push(lane = { id, items: [] });
    lane.items.push({ id: entry.id, on: !entry.off });
  }
  const model = id => scheme.fallback.find(e => e.id === id)?.model;
  return {
    enabled: scheme.enabled,
    sandbox: scheme.sandbox,
    codex: {
      model: scheme.codex.model, effort: scheme.codex.effort, clean: scheme.codex.clean,
      accounts: scheme.codex.accounts.map(a => ({ id: a.name, home: a.home, resets: !!a.resets, on: !a.off })),
    },
    lanes,
    copilotModel: model('copilot') || 'auto',
    claudeModel: model('claude') || 'claude-sonnet-5-5',
    chain: scheme.claudeChain.map(c => ({ id: c.model, on: !c.off })),
  };
}

function toScheme(s) {
  const off = on => on ? {} : { off: true };
  return {
    version: 1,
    enabled: s.enabled,
    sandbox: s.sandbox,
    codex: {
      model: s.codex.model, effort: s.codex.effort, clean: s.codex.clean,
      accounts: s.codex.accounts.map(a => ({ name: a.id, home: a.home, ...(a.resets && !isMain(a.id) ? { resets: true } : {}), ...off(a.on) })),
    },
    fallback: s.lanes.flatMap(l => l.items).map(i => ({ id: i.id,
      ...(i.id === 'copilot' ? { model: s.copilotModel } : i.id === 'claude' ? { model: s.claudeModel } : {}), ...off(i.on) })),
    claudeChain: s.chain.map(c => ({ model: c.id, ...off(c.on) })),
  };
}

// ---------- Undo and saving ----------
const undoStack = [], redoStack = [];
function commit(message, mutate) {
  undoStack.push(JSON.stringify(S));
  redoStack.length = 0;
  mutate(S);
  update();
  toast(message);
  scheduleSave();
}
function step(from, to, message) {
  if (!from.length) return;
  to.push(JSON.stringify(S));
  S = JSON.parse(from.pop());
  update(); toast(message, false); scheduleSave();
}
const undo = () => step(undoStack, redoStack, 'Отменено');
const redo = () => step(redoStack, undoStack, 'Повторено');

let saveTimer = 0, saving = false, again = false;
function scheduleSave() {
  clearTimeout(saveTimer);
  setStatus('saving', 'Сохраняю…');
  saveTimer = setTimeout(flush, 250);
}
async function flush() {
  if (saving) { again = true; return; }
  saving = true;
  try {
    const response = await fetch('/api/scheme', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scheme: toScheme(S), etag }) });
    const body = await response.json();
    if (response.ok) {
      etag = body.etag; source = body.source; problem = body.problem;
      setStatus('saved', 'Сохранено · для новых агентов', true);
    } else if (response.status === 409) {
      undoStack.length = redoStack.length = 0;
      apply(body);
      toast(body.error, false);
    } else {
      setStatus('error', 'Не сохранено', false, body.error);
    }
  } catch {
    setStatus('error', 'Не сохранено', false, 'Сервер не отвечает. Закройте окно и откройте «Оркестрацию» снова.');
  }
  saving = false;
  if (again) { again = false; flush(); }
}

const STATUS_TIPS = {
  saved: 'Изменения уже в файле настроек. Мод перечитывает его перед каждым новым агентом; работающие агенты доработают по-старому.',
  env: 'Файла настроек ещё нет: мод берёт переменные окружения. Первая правка создаст файл, и дальше он главнее переменных.',
  file: 'Схема из файла настроек мода. Правки сохраняются сами и действуют для новых агентов.',
};
function setStatus(state, text, pulse = false, tip) {
  const el = $('#status');
  el.dataset.state = state;
  $('#statusText').textContent = text;
  el.dataset.tip = tip || STATUS_TIPS[state] || '';
  if (pulse) { el.classList.add('just'); setTimeout(() => el.classList.remove('just'), 300); }
}
function loadedStatus() {
  if (problem) setStatus('warn', 'Файл с ошибкой', false, problem);
  else if (source === 'file') setStatus('file', 'Файл настроек');
  else setStatus('env', 'Из переменных окружения');
}

// ---------- DOM ----------
const world = $('#world'), canvas = $('#canvas');
let els = {};

function nodeHTML(id, glyph, name, kind, body, tip = '') {
  return `<article class="node sortable-item" data-id="${esc(id)}" data-flip tabindex="0" aria-label="${esc(name)}">
    <header><span class="glyph">${icon(glyph, 17)}</span><div class="title"${tip ? ` data-tip="${esc(tip)}"` : ''}><b>${esc(name)}</b><small>${esc(kind)}</small></div>
    <button class="switch" role="switch" data-nodrag data-act="toggle" aria-label="${esc(name)}: вкл/выкл"></button></header>${body}</article>`;
}

function accountHTML(a) {
  const meta = INFO.accounts[a.id] || {};
  const chips = [isMain(a.id)
    ? `<span class="chip info" data-tip="Ресеты на Main тратишь только ты сам. Мод их не трогает.">${icon('lock', 13)}ресеты вручную</span>`
    : `<button class="chip toggle" data-nodrag data-act="resets" data-tip="Когда потрачены все аккаунты, мод сразу тратит заработанный ресет этого аккаунта.">${icon('zap', 13)}<span></span></button>`];
  if (meta.exists === false) chips.push(`<span class="chip info warn" data-tip="Папки ${esc(a.home)} нет.">${icon('warn', 13)}нет папки</span>`);
  return nodeHTML(a.id, 'user', a.id, meta.plan ? `Codex · ${meta.plan}` : 'Codex', `<div class="chips">${chips.join('')}</div>`, a.home);
}

const ITEMS = {
  antigravity: () => nodeHTML('antigravity', 'sparkle', 'Gemini', 'Antigravity · agy',
    `<div class="chips"><span class="chip info" data-tip="agy берёт gemini-4-neon-low…xhigh по effort агента. Своей модели не выбирает.">Gemini 4 Neon · по effort</span></div>`),
  copilot: () => nodeHTML('copilot', 'bot', 'Copilot', 'GitHub Copilot CLI',
    `<div class="chips"><button class="chip" data-nodrag data-pick="copilotModel" data-tip="Модель подписки Copilot"><span data-bind="copilotModel"></span>${caret}</button></div>`),
  local: () => nodeHTML('local', 'cpu', 'Qwen 4', 'Strata · local-model-35b',
    `<div class="chips"><span class="chip info" data-tip="Strata обслуживает один запрос за раз: локальные агенты встают в очередь.">по одному</span>
     <span class="tag" data-tip="Агент с этим тегом идёт сюда сразу, минуя Codex.">[model: qwen4]</span></div>`),
  claude: () => nodeHTML('claude', 'asterisk', 'Claude Code', 'агент в цикле Claude',
    `<div class="row"><span>пишущие</span><button class="chip" data-nodrag data-pick="claudeModel" data-tip="Модель пишущих агентов, когда всё выше потрачено"><span data-bind="claudeModel"></span>${caret}</button></div>
     <div class="row"><span>читающие</span><span class="chip info" data-bind="readerModel" data-tip="В приложении Claude — та же модель. В терминальном claude со шлюзом лимитов — локальная модель шлюза."></span></div>
     <div class="chips"><span class="tag" data-tip="Агент с этим тегом идёт сюда сразу, минуя Codex.">[model: sonnet]</span></div>`),
};

function build() {
  $('#top').innerHTML = `
    <article class="node orch" id="orch">
      <header><span class="glyph">${icon('orch', 17)}</span><div class="title"><b>Оркестратор</b><small>Claude Code · приложение Claude</small></div></header>
      <div class="chain-label" data-tip="Когда кончается usage модели, шаг основной сессии уходит на следующую. Агенты Claude идут только вниз по цепочке. Нажмите на модель, чтобы убрать её из цепочки или вернуть.">При лимите модели — следующая</div>
      <div class="chain" id="chain">${S.chain.map(c => `<button class="cchip" data-id="${esc(c.id)}" data-flip>${esc(claudeLabel(c.id))}</button>`).join('')}</div>
    </article>
    ${INFO.rules.length ? `<aside class="note">
      <h4>Как оркестратор выбирает модель</h4>
      <dl>${INFO.rules.map(r => `<dt data-tip="${esc(r.model)}">${esc(r.name)}</dt><dd data-tip="${esc(r.text)}">${esc(r.summary)}</dd>`).join('')}</dl>
      <p>Тег <span class="tag">[model: …]</span> в задании. Без тега — <b data-bind="noteDefault"></b>.</p>
      <p>Правила — текст в CLAUDE.md, здесь их можно только посмотреть.</p>
    </aside>` : ''}`;
  $('#router').innerHTML = `
    <button class="switch" role="switch" data-act="enabled" aria-label="Мод subagents-on-codex: вкл/выкл"></button>
    <span class="router-name" data-tip="Мод раздаёт агентов оркестратора по уровням ниже. Выключите — агенты останутся на моделях Claude.">subagents-on-codex</span>
    <span class="sep"></span>
    <button class="chip" data-pick="sandbox" data-tip="Режим для пишущих агентов. Читающие (Explore, Plan) всегда только читают.">${icon('shield', 13)}<span data-bind="sandbox"></span>${caret}</button>
    <span class="router-off-note">агенты работают на моделях Claude</span>`;
  $('#codexLaneWrap').innerHTML = `
    <section class="lane" data-lane="codex">
      <div class="lane-label">
        <div class="lane-head"><span class="lane-grip fixed" data-tip="Codex всегда первый: так устроен мод."><span class="num">1</span></span><b>Codex</b>
          <button class="switch sm" role="switch" data-act="lane" data-lane="codex" aria-label="Уровень Codex: вкл/выкл"></button></div>
        <p>${LANES.codex.note}</p>
        <div class="chips">
          <button class="chip" data-pick="codexModel" data-tip="Модель для агентов без тега [model: …]"><span data-bind="codexModel"></span>${caret}</button>
          <button class="chip" data-pick="codexEffort" data-tip="Effort для агентов без своего уровня. Gemini берёт по нему уровень Neon."><span data-bind="codexEffort"></span>${caret}</button>
          <button class="chip toggle" data-act="clean" data-tip="Codex без плагинов, MCP и памяти: стартовый контекст меньше. Профиль из .agent-profile добавляет свои паки.">${icon('broom', 13)}чистый</button>
        </div>
      </div>
      <div class="lane-nodes" id="accounts">${S.codex.accounts.map(accountHTML).join('')}</div>
    </section>`;
  $('#lanes').innerHTML = S.lanes.map(l => `
    <section class="lane" data-lane="${l.id}" data-id="${l.id}" data-flip>
      <div class="lane-label">
        <div class="lane-head"><span class="lane-grip" tabindex="0" role="button" aria-label="Уровень ${LANES[l.id].name}: перетащить" data-tip="Тяните, чтобы поменять уровни местами. С клавиатуры — Alt+↑/↓."><span class="num"></span><span class="grip">${icon('grip', 15)}</span></span><b>${LANES[l.id].name}</b>
          <button class="switch sm" role="switch" data-act="lane" data-lane="${l.id}" aria-label="Уровень ${LANES[l.id].name}: вкл/выкл"></button></div>
        <p>${LANES[l.id].note}</p>
      </div>
      <div class="lane-nodes" data-nodes="${l.id}">${l.items.map(i => ITEMS[i.id]()).join('')}</div>
    </section>`).join('');

  els = {};
  for (const n of $$('.node[data-id]', world)) els[n.dataset.id] = n;
  for (const l of $$('.lane', world)) els['lane-' + l.dataset.lane] = l;

  sortable($('#chain'), { item: '.cchip', axis: 'x', drop: ids => commit(`Цепочка Claude: ${ids.filter(id => S.chain.find(c => c.id === id).on).map(claudeLabel).join(' → ') || 'выключена'}`, s => { s.chain = byIds(s.chain, ids); }) });
  sortable($('#accounts'), { item: '.node', axis: 'x', drop: ids => commit(`Аккаунты Codex: ${ids.join(' → ')}`, s => { s.codex.accounts = byIds(s.codex.accounts, ids); }) });
  for (const l of S.lanes) {
    sortable($(`[data-nodes="${l.id}"]`), { item: '.node', axis: 'x', drop: ids => commit(`Запасные: ${fallbackText(S.lanes.map(x => x.id === l.id ? { ...x, items: byIds(x.items, ids) } : x))}`, s => {
      const lane = s.lanes.find(x => x.id === l.id); lane.items = byIds(lane.items, ids);
    }) });
  }
  sortable($('#lanes'), { item: '.lane', axis: 'y', handle: '.lane-grip', drop: ids => commit(`Уровни: ${ids.map(id => LANES[id].name).join(' → ')}`, s => { s.lanes = byIds(s.lanes, ids); }) });
  world.hidden = false;
}

const byIds = (list, ids) => ids.map(id => list.find(x => x.id === id));
const fallbackText = lanes => lanes.flatMap(l => l.items).filter(i => i.on).map(i => NAMES[i.id]).join(' → ') || 'нет';
const codexModelLabel = id => id === 'config' ? 'модель как в Codex' : INFO.models.find(m => m.id === id)?.label ?? id;

function order(parent, list) {
  const current = [...parent.children];
  if (list.every((el, i) => current[i] === el)) return;
  const focused = document.activeElement;
  list.forEach(el => parent.appendChild(el));
  if (focused && list.some(el => el.contains(focused))) focused.focus({ preventScroll: true });
}

// Animate reorders: measure, change, play back. A nested mover subtracts its moving ancestor.
function flip(mutate) {
  const movers = $$('[data-flip]', world);
  const before = new Map(movers.map(el => [el, el.getBoundingClientRect()]));
  mutate();
  const delta = new Map();
  for (const el of movers) {
    const b = before.get(el), a = el.getBoundingClientRect();
    delta.set(el, { x: (b.left - a.left) / view.s, y: (b.top - a.top) / view.s });
  }
  for (const el of movers) {
    let { x, y } = delta.get(el);
    const parent = el.parentElement.closest('[data-flip]');
    if (parent && delta.has(parent)) { x -= delta.get(parent).x; y -= delta.get(parent).y; }
    if (Math.abs(x) < .5 && Math.abs(y) < .5) continue;
    el.style.transition = 'none';
    el.style.transform = `translate(${x}px, ${y}px)`;
    el.getBoundingClientRect();
    el.style.transition = 'transform 260ms var(--ease)';
    el.style.transform = '';
  }
}

const setSwitch = (el, on) => el.setAttribute('aria-checked', String(on));
const bind = (name, text) => $$(`[data-bind="${name}"]`, world).forEach(el => { el.textContent = text; });

function update() {
  flip(() => {
    order($('#chain'), S.chain.map(c => $(`.cchip[data-id="${CSS.escape(c.id)}"]`)));
    order($('#accounts'), S.codex.accounts.map(a => els[a.id]));
    order($('#lanes'), S.lanes.map(l => els['lane-' + l.id]));
    for (const l of S.lanes) order($(`[data-nodes="${l.id}"]`), l.items.map(i => els[i.id]));
  });
  for (const c of S.chain) {
    const chip = $(`.cchip[data-id="${CSS.escape(c.id)}"]`);
    chip.classList.toggle('off', !c.on);
    chip.setAttribute('aria-pressed', String(c.on));
    chip.dataset.tip = c.on ? 'В цепочке. Нажмите — убрать, тяните — поменять порядок.' : 'Не в цепочке. Нажмите — добавить.';
  }
  for (const a of S.codex.accounts) {
    els[a.id].classList.toggle('off', !a.on);
    setSwitch($('[data-act="toggle"]', els[a.id]), a.on);
    const r = $('[data-act="resets"]', els[a.id]);
    if (r) { r.setAttribute('aria-pressed', String(a.resets)); $('span', r).textContent = a.resets ? 'ресеты сразу' : 'без ресетов'; }
  }
  const codexOn = S.codex.accounts.some(a => a.on);
  els['lane-codex'].classList.toggle('off', !codexOn);
  setSwitch($('[data-act="lane"][data-lane="codex"]'), codexOn);
  S.lanes.forEach((l, i) => {
    const lane = els['lane-' + l.id];
    lane.classList.toggle('off', !l.items.some(it => it.on));
    setSwitch($('[data-act="lane"]', lane), l.items.some(it => it.on));
    $('.num', lane).textContent = i + 2;
    for (const it of l.items) { els[it.id].classList.toggle('off', !it.on); setSwitch($('[data-act="toggle"]', els[it.id]), it.on); }
  });
  world.classList.toggle('mod-off', !S.enabled);
  setSwitch($('[data-act="enabled"]'), S.enabled);
  $('[data-act="clean"]').setAttribute('aria-pressed', String(S.codex.clean));
  bind('sandbox', SANDBOX.find(x => x.id === S.sandbox)?.label ?? S.sandbox);
  bind('codexModel', codexModelLabel(S.codex.model));
  bind('codexEffort', S.codex.effort === 'config' ? 'effort как в Codex' : S.codex.effort);
  bind('copilotModel', S.copilotModel);
  bind('claudeModel', claudeLabel(S.claudeModel));
  bind('readerModel', `${claudeLabel(S.claudeModel)} · шлюз: локальная`);
  bind('noteDefault', `${codexModelLabel(S.codex.model)} · ${S.codex.effort === 'config' ? 'effort как в Codex' : S.codex.effort}`);
  $('#undoBtn').disabled = !undoStack.length;
  renderDrawer();
  edgesFor(320);
}

// ---------- Edges ----------
function route() {
  const list = S.codex.accounts.filter(a => a.on).map(a => ({ id: a.id, lane: 'codex' }));
  for (const l of S.lanes) for (const it of l.items) if (it.on) list.push({ id: it.id, lane: l.id });
  return list;
}

let edgeUntil = 0, edgeRaf = 0;
function edgesFor(ms) {
  edgeUntil = Math.max(edgeUntil, performance.now() + ms);
  if (!edgeRaf) edgeRaf = requestAnimationFrame(tick);
}
function tick() { drawEdges(); edgeRaf = performance.now() < edgeUntil ? requestAnimationFrame(tick) : 0; }

function drawEdges() {
  if (!S) return;
  const W = world.getBoundingClientRect();
  const box = el => { const r = el.getBoundingClientRect(); return { x: (r.left - W.left) / view.s, y: (r.top - W.top) / view.s, w: r.width / view.s, h: r.height / view.s }; };
  const bend = (y1, y2) => Math.max(26, (y2 - y1) * .5);
  const curve = (x1, y1, x2, y2) => `M${x1} ${y1} C${x1} ${y1 + bend(y1, y2)} ${x2} ${y2 - bend(y1, y2)} ${x2} ${y2}`;
  const mid = (x1, y1, x2, y2) => ({ x: (x1 + x2) / 2, y: (y1 + 3 * (y1 + bend(y1, y2)) + 3 * (y2 - bend(y1, y2)) + y2) / 8 });
  const paths = [], labels = [];
  const faint = S.enabled ? '' : ' faint';
  const add = (d, cls, arrow) => paths.push(`<path class="edge${cls}" d="${d}"${arrow ? ' marker-end="url(#ah)"' : ''}/>`);

  const o = box($('#orch')), r = box($('#router'));
  add(`M${o.x + o.w / 2} ${o.y + o.h} L${r.x + r.w / 2} ${r.y}`, '', false);
  let prev = { x: r.x + r.w / 2, y: r.y + r.h, lane: null };
  for (const n of route()) {
    const b = box(els[n.id]);
    if (prev.lane === n.lane && prev.row === Math.round(b.y)) {
      add(`M${prev.right} ${prev.cy} L${b.x - 2} ${b.y + b.h / 2}`, faint, true);
    } else {
      const x1 = prev.x, y1 = prev.y, x2 = b.x + b.w / 2, y2 = b.y - 2;
      add(curve(x1, y1, x2, y2), faint, true);
      if (prev.lane && prev.lane !== n.lane) { const m = mid(x1, y1, x2, y2); labels.push(`<span class="elabel" style="left:${m.x}px;top:${m.y}px">потрачено</span>`); }
    }
    prev = { x: b.x + b.w / 2, y: b.y + b.h, right: b.x + b.w, cy: b.y + b.h / 2, lane: n.lane, row: Math.round(b.y) };
  }
  $('#edgePaths').innerHTML = paths.join('');
  $('#elabels').innerHTML = labels.join('');
}

// ---------- File drawer ----------
function envView() {
  const on = list => list.filter(x => x.on);
  return [
    ['CODEX_SUBAGENTS', S.enabled ? '(вкл)' : 'off'],
    ['CODEX_SUBAGENTS_SANDBOX', S.sandbox],
    ['CODEX_SUBAGENTS_MODEL', S.codex.model],
    ['CODEX_SUBAGENTS_EFFORT', S.codex.effort],
    ['CODEX_SUBAGENTS_CLEAN', S.codex.clean ? '(вкл)' : '0'],
    ['CODEX_SUBAGENTS_ACCOUNTS', on(S.codex.accounts).map(a => `${a.id}=…\\${a.home.split(/[\\/]/).pop()}`).join(';') || '(Codex выключен)'],
    ['CODEX_SUBAGENTS_RESET_ACCOUNTS', on(S.codex.accounts).filter(a => a.resets && !isMain(a.id)).map(a => a.id).join(',')],
    ['CODEX_SUBAGENTS_FALLBACK', S.lanes.flatMap(l => on(l.items)).map(i => i.id).join(',')],
    ['CODEX_SUBAGENTS_COPILOT_MODEL', S.copilotModel],
    ['CODEX_SUBAGENTS_CLAUDE_MODEL', S.claudeModel],
    ['CODEX_SUBAGENTS_CLAUDE_CHAIN', on(S.chain).map(c => c.id).join(',') || 'off'],
  ];
}
const highlight = json => esc(json)
  .replace(/(&quot;[^&]*?&quot;)(\s*:)/g, '<span class="k">$1</span>$2')
  .replace(/\b(true|false|\d+)\b/g, '<span class="m">$1</span>');
function renderDrawer() {
  $('#drawer').innerHTML = `<h3>Файл настроек мода</h3><div class="path">${esc(INFO.path)}</div>
    <pre>${highlight(JSON.stringify(toScheme(S), null, 2))}</pre>
    <p>Файл главнее переменных окружения: что в нём есть, мод берёт отсюда. Мод перечитывает его при старте сессии и перед каждым новым агентом. Выключенное остаётся в файле на своём месте.</p>
    <h4>То же в переменных мода</h4>
    <pre>${envView().map(([k, v]) => `<span class="k">${k}</span>=${esc(v)}`).join('\n')}</pre>`;
}

// ---------- Interaction ----------
function toggleNode(id) {
  const a = S.codex.accounts.find(x => x.id === id);
  if (a) return commit(`${id} ${a.on ? 'выключен' : 'включён'}`, s => { s.codex.accounts.find(x => x.id === id).on = !a.on; });
  const it = S.lanes.flatMap(l => l.items).find(x => x.id === id);
  if (it) commit(`${NAMES[id]} ${it.on ? 'выключен' : 'включён'}`, s => { s.lanes.flatMap(l => l.items).find(x => x.id === id).on = !it.on; });
}
function toggleLane(id) {
  if (id === 'codex') {
    const on = S.codex.accounts.some(a => a.on);
    return commit(on ? 'Codex выключен: агенты сразу идут на уровень ниже' : 'Codex включён', s => s.codex.accounts.forEach(a => { a.on = !on; }));
  }
  const on = S.lanes.find(l => l.id === id).items.some(i => i.on);
  commit(`Уровень «${LANES[id].name}» ${on ? 'выключен' : 'включён'}`, s => s.lanes.find(l => l.id === id).items.forEach(i => { i.on = !on; }));
}

document.addEventListener('click', e => {
  if (suppressClick || !S) return;
  const t = e.target.closest('[data-act], [data-pick], .cchip');
  if (!t || !world.contains(t)) return;
  if (t.dataset.pick) return openPicker(t);
  if (t.classList.contains('cchip')) {
    const c = S.chain.find(x => x.id === t.dataset.id);
    if (c.on && S.chain.filter(x => x.on).length === 1)
      return commit('Цепочка Claude выключена: при лимите шаг никуда не переходит', s => { s.chain.find(x => x.id === c.id).on = false; });
    return commit(`${claudeLabel(c.id)} ${c.on ? 'убрана из цепочки' : 'в цепочке'}`, s => { s.chain.find(x => x.id === c.id).on = !c.on; });
  }
  const node = t.closest('.node');
  switch (t.dataset.act) {
    case 'toggle': return toggleNode(node.dataset.id);
    case 'lane': return toggleLane(t.dataset.lane);
    case 'enabled': return commit(S.enabled ? 'Мод выключен: новые агенты остаются в Claude' : 'Мод включён', s => { s.enabled = !s.enabled; });
    case 'clean': return commit(S.codex.clean ? 'Чистый профиль Codex выключен' : 'Чистый профиль Codex включён', s => { s.codex.clean = !s.codex.clean; });
    case 'resets': {
      const id = node.dataset.id, a = S.codex.accounts.find(x => x.id === id);
      return commit(a.resets ? `${id}: ресеты не тратить` : `${id}: ресеты тратить сразу`, s => { s.codex.accounts.find(x => x.id === id).resets = !a.resets; });
    }
  }
});

const swap = (list, i, j) => { const c = [...list]; [c[i], c[j]] = [c[j], c[i]]; return c; };
document.addEventListener('keydown', e => {
  if (!S || $('#pop').classList.contains('show')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
  const node = e.target.closest?.('.node[data-id]');
  if (node && e.target === node && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); return toggleNode(node.dataset.id); }
  if (e.altKey && node && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    const id = node.dataset.id, by = e.key === 'ArrowLeft' ? -1 : 1;
    const list = s => s.codex.accounts.some(a => a.id === id) ? s.codex.accounts : s.lanes.find(l => l.items.some(i => i.id === id)).items;
    const i = list(S).findIndex(x => x.id === id);
    if (list(S)[i + by]) commit('Порядок изменён', s => { const l = list(s); [l[i], l[i + by]] = [l[i + by], l[i]]; });
    return;
  }
  const grip = e.target.closest?.('.lane-grip:not(.fixed)');
  if (e.altKey && grip && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const id = grip.closest('.lane').dataset.lane, i = S.lanes.findIndex(l => l.id === id), j = i + (e.key === 'ArrowUp' ? -1 : 1);
    if (S.lanes[j]) commit(`Уровни: ${swap(S.lanes, i, j).map(l => LANES[l.id].name).join(' → ')}`, s => { s.lanes = swap(s.lanes, i, j); });
  }
});

// ---------- Drag to reorder ----------
let suppressClick = false;
function sortable(container, { item, axis, handle, drop }) {
  container.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const el = e.target.closest(item);
    if (!el || el.parentElement !== container) return;
    if (handle ? !e.target.closest(handle) : e.target.closest('[data-nodrag]')) return;
    e.stopPropagation();
    const start = { x: e.clientX, y: e.clientY };
    let dragging = false, origin, before;
    const items = () => [...container.children].filter(c => c.matches(item));
    const ids = () => items().map(c => c.dataset.id);
    const move = ev => {
      const dx = (ev.clientX - start.x) / view.s, dy = (ev.clientY - start.y) / view.s;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 5) return;
        dragging = true;
        origin = { left: el.offsetLeft, top: el.offsetTop };
        before = ids().join('\n');
        el.classList.add('lifting'); el.style.transition = 'none';
        document.body.classList.add('dragging'); hideTip();
      }
      const center = (axis === 'x' ? origin.left + dx + el.offsetWidth / 2 : origin.top + dy + el.offsetHeight / 2);
      const sibs = items().filter(c => c !== el);
      let idx = sibs.findIndex(s => center < (axis === 'x' ? s.offsetLeft + s.offsetWidth / 2 : s.offsetTop + s.offsetHeight / 2));
      if (idx < 0) idx = sibs.length;
      if (items().indexOf(el) !== idx) {
        const rects = new Map(sibs.map(s => [s, s.getBoundingClientRect()]));
        container.insertBefore(el, sibs[idx] ?? null);
        for (const s of sibs) {
          const b = rects.get(s), a = s.getBoundingClientRect();
          const ox = (b.left - a.left) / view.s, oy = (b.top - a.top) / view.s;
          if (!ox && !oy) continue;
          s.style.transition = 'none'; s.style.transform = `translate(${ox}px, ${oy}px)`;
          s.getBoundingClientRect();
          s.style.transition = 'transform 240ms var(--ease)'; s.style.transform = '';
        }
      }
      const tx = axis === 'x' ? dx - (el.offsetLeft - origin.left) : dx * .12;
      const ty = axis === 'y' ? dy - (el.offsetTop - origin.top) : dy * .12;
      el.style.transform = `translate(${tx}px, ${ty}px) scale(1.02)`;
      edgesFor(260);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      if (!dragging) return;
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
      el.classList.remove('lifting'); document.body.classList.remove('dragging');
      el.style.transition = 'transform 220ms var(--ease)'; el.style.transform = '';
      edgesFor(300);
      const after = ids();
      if (after.join('\n') !== before) drop(after);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  });
}

// ---------- Pickers ----------
const pop = $('#pop');
let popClose = null;
function pickers() {
  const model = INFO.models.find(m => m.id === S.codex.model);
  const models = INFO.models.filter(m => !m.hidden || m.id === S.codex.model);
  if (S.codex.model !== 'config' && !model) models.unshift({ id: S.codex.model, label: S.codex.model, efforts: EFFORTS });
  const fits = (effort, efforts) => !efforts?.length || efforts.includes(effort);
  return {
    sandbox: { title: 'Пишущие агенты', list: SANDBOX, value: S.sandbox,
      set: v => commit(`Пишущие агенты: ${SANDBOX.find(x => x.id === v).label.toLowerCase()}`, s => { s.sandbox = v; }) },
    codexModel: { title: 'Модель Codex без тега', value: S.codex.model,
      list: [...models.map(m => ({ id: m.id, label: m.label })), { id: 'config', label: 'Как в Codex', hint: 'из config.toml аккаунта' }],
      set: v => commit(`Модель Codex по умолчанию: ${codexModelLabel(v)}`, s => {
        s.codex.model = v;
        const efforts = INFO.models.find(m => m.id === v)?.efforts;
        if (s.codex.effort !== 'config' && !fits(s.codex.effort, efforts)) s.codex.effort = efforts[efforts.length - 1];
      }) },
    codexEffort: { title: 'Effort без своего уровня', value: S.codex.effort,
      list: [...EFFORTS.map(id => ({ id, label: id, disabled: !fits(id, model?.efforts), hint: fits(id, model?.efforts) ? '' : 'нет у этой модели' })), { id: 'config', label: 'Как в Codex', hint: 'из config.toml аккаунта' }],
      set: v => commit(`Effort по умолчанию: ${v === 'config' ? 'как в Codex' : v}`, s => { s.codex.effort = v; }) },
    claudeModel: { title: 'Пишущие агенты в Claude', value: S.claudeModel,
      list: Object.keys(CLAUDE_LABELS).map(id => ({ id, label: claudeLabel(id) })),
      set: v => commit(`Пишущие агенты в Claude: ${claudeLabel(v)}`, s => { s.claudeModel = v; }) },
    copilotModel: { title: 'Модель Copilot', value: S.copilotModel, free: true,
      list: [{ id: 'auto', label: 'auto', hint: 'Copilot выбирает сам' }, ...(S.copilotModel !== 'auto' ? [{ id: S.copilotModel, label: S.copilotModel }] : [])],
      set: v => commit(`Copilot: ${v}`, s => { s.copilotModel = v; }) },
  };
}
function openPicker(anchor) {
  const conf = pickers()[anchor.dataset.pick];
  let active = Math.max(0, conf.list.findIndex(o => o.id === conf.value));
  pop.innerHTML = `<h5>${esc(conf.title)}</h5>` + conf.list.map((o, i) =>
    `<button class="opt${i === active ? ' active' : ''}" role="option" data-v="${esc(o.id)}"${o.disabled ? ' disabled' : ''} aria-selected="${o.id === conf.value}">
      <span class="check">${o.id === conf.value ? icon('check', 14) : ''}</span><span>${esc(o.label)}</span>${o.hint ? `<small>${esc(o.hint)}</small>` : ''}</button>`).join('') +
    (conf.free ? '<input placeholder="Другая модель — Enter" aria-label="Другая модель" spellcheck="false">' : '');
  const r = anchor.getBoundingClientRect();
  pop.classList.add('show');
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pw - 8)) + 'px';
  pop.style.top = (r.bottom + 6 + ph > innerHeight ? Math.max(8, r.top - ph - 6) : r.bottom + 6) + 'px';
  hideTip();
  const opts = $$('.opt', pop), input = $('input', pop);
  const choose = v => { close(); anchor.focus({ preventScroll: true }); if (v && v !== conf.value) conf.set(v); };
  const setActive = i => {
    const enabled = opts.filter(o => !o.disabled);
    if (!enabled.length) return;
    let next = opts.indexOf(enabled[(enabled.indexOf(opts[active]) + i + enabled.length) % enabled.length]);
    if (next < 0) next = opts.indexOf(enabled[0]);
    active = next;
    opts.forEach((o, j) => o.classList.toggle('active', j === active)); opts[active].focus();
  };
  opts.forEach(o => o.addEventListener('click', () => choose(o.dataset.v)));
  input?.addEventListener('keydown', e => { if (e.key === 'Enter' && input.value.trim()) choose(input.value.trim()); });
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); anchor.focus({ preventScroll: true }); }
    else if (e.key === 'ArrowDown' && e.target !== input) { e.preventDefault(); setActive(1); }
    else if (e.key === 'ArrowUp' && e.target !== input) { e.preventDefault(); setActive(-1); }
  };
  const onDown = e => { if (!pop.contains(e.target) && !anchor.contains(e.target)) close(); };
  function close() { pop.classList.remove('show'); document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onDown, true); popClose = null; }
  popClose?.();
  popClose = close;
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  opts[active]?.focus();
}

// ---------- Tooltip and toast ----------
const tip = $('#tip');
let tipTimer = 0, tipFor = null;
document.addEventListener('pointerover', e => {
  const t = e.target.closest('[data-tip]');
  if (t === tipFor) return;
  hideTip();
  if (!t || !t.dataset.tip || document.body.classList.contains('dragging')) return;
  tipFor = t;
  tipTimer = setTimeout(() => {
    tip.textContent = t.dataset.tip;
    const r = t.getBoundingClientRect();
    tip.style.left = '0px'; tip.style.top = '0px';
    tip.classList.add('show');
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8)) + 'px';
    tip.style.top = (r.top - h - 8 < 50 ? r.bottom + 8 : r.top - h - 8) + 'px';
  }, 420);
});
function hideTip() { clearTimeout(tipTimer); tip.classList.remove('show'); tipFor = null; }

let toastTimer = 0;
function toast(text, withUndo = true) {
  $('#toastText').textContent = text;
  $('#toastUndo').hidden = !withUndo;
  $('#toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('show'), 4200);
}
$('#toastUndo').addEventListener('click', () => { undo(); $('#toast').classList.remove('show'); });
$('#undoBtn').innerHTML = icon('undo', 16);
$('#fileBtn').innerHTML = icon('file', 16);
$('#undoBtn').addEventListener('click', undo);
$('#fileBtn').addEventListener('click', e => {
  const open = !$('#drawer').classList.contains('show');
  $('#drawer').classList.toggle('show', open);
  e.currentTarget.setAttribute('aria-pressed', String(open));
});

// ---------- Pan and zoom ----------
const view = { x: 0, y: 0, s: 1 };
let userMoved = false;
function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
  canvas.style.backgroundPosition = `${view.x}px ${view.y}px`;
  canvas.style.backgroundSize = `${22 * view.s}px ${22 * view.s}px`;
  $('#zoomBtn').textContent = Math.round(view.s * 100) + ' %';
}
function fit() {
  const cw = canvas.clientWidth, ch = canvas.clientHeight, ww = world.offsetWidth, wh = world.offsetHeight;
  view.s = Math.max(.5, Math.min(1, (cw - 40) / ww, (ch - 30) / wh));
  view.x = (cw - ww * view.s) / 2;
  view.y = Math.max(0, (ch - wh * view.s) / 2);
  applyView(); edgesFor(50);
}
canvas.addEventListener('pointerdown', e => {
  if (e.button !== 0 && e.button !== 1) return;
  if (e.target.closest('button, .node, .router, .lane-grip, input')) return;
  const start = { x: e.clientX - view.x, y: e.clientY - view.y };
  canvas.classList.add('panning'); hideTip(); popClose?.();
  const move = ev => { view.x = ev.clientX - start.x; view.y = ev.clientY - start.y; userMoved = true; applyView(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', () => { window.removeEventListener('pointermove', move); canvas.classList.remove('panning'); }, { once: true });
});
canvas.addEventListener('wheel', e => {
  e.preventDefault(); popClose?.(); hideTip(); userMoved = true;
  if (e.ctrlKey) {
    const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    const s = Math.min(1.6, Math.max(.4, view.s * Math.exp(-e.deltaY * .0015)));
    view.x = px - (px - view.x) * s / view.s; view.y = py - (py - view.y) * s / view.s; view.s = s;
  } else { view.x -= e.deltaX; view.y -= e.deltaY; }
  applyView();
}, { passive: false });
$('#zoomBtn').addEventListener('click', () => { userMoved = false; fit(); });
addEventListener('resize', () => { if (!userMoved) fit(); else edgesFor(50); });

// ---------- Start ----------
function apply(body) {
  INFO = body.info ?? INFO;
  etag = body.etag; source = body.source; problem = body.problem;
  S = fromScheme(body.scheme);
  build(); update(); loadedStatus();
}
async function start() {
  try {
    const response = await fetch('/api/scheme');
    apply(await response.json());
    requestAnimationFrame(() => { fit(); document.fonts?.ready.then(() => { if (!userMoved) fit(); }); });
  } catch {
    canvas.insertAdjacentHTML('beforeend', '<div class="empty"><h1>Сервер не отвечает</h1><p>Закройте окно и откройте «Оркестрацию» снова.</p></div>');
    setStatus('error', 'Нет связи');
  }
  // The server stops when no page has asked it anything for a while.
  setInterval(() => fetch('/api/health').catch(() => {}), 20000);
}
start();
