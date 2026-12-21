import { escapeHtml, toast, openModal } from '../core/ui.js';
import { normalizeText, tokenize } from './entity-parser.js';
import { executeIntent, executeUndo } from './action-executor.js';

function quickHash(str = '') {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function lexicalScore(query, docText, docTitle) {
  const qLower = normalizeText(query).toLowerCase();
  if (!qLower) return 0;
  const tLower = (docTitle || '').toLowerCase();
  const dLower = (docText || '').toLowerCase();
  let score = 0;
  if (tLower.includes(qLower)) score += 0.55;
  if (dLower.includes(qLower)) score += 0.35;
  const qTokens = tokenize(qLower).filter((w) => w.length > 1);
  if (!qTokens.length) return Math.min(1, score);
  const dTokens = new Set(tokenize(`${docTitle} ${docText}`));
  let matched = 0;
  for (const qt of qTokens) {
    if (dTokens.has(qt)) matched += 1;
    else {
      for (const dt of dTokens) {
        if (dt.length >= 3 && (dt.startsWith(qt) || qt.startsWith(dt))) { matched += 0.65; break; }
      }
    }
  }
  score += (matched / qTokens.length) * 0.6;
  return Math.min(0.98, score);
}

let kbCache = null;

async function loadAllKBs(db, STORES) {
  if (kbCache) return kbCache;
  const fetchJson = async (path, fallback) => {
    try { const res = await fetch(path); return res.ok ? await res.json() : fallback; }
    catch { return fallback; }
  };

  const [commands, guardrails, everydayBase, stories, verses, care, customRows] = await Promise.all([
    fetchJson('./data/commands_kb.json', []),
    fetchJson('./data/guardrails_kb.json', { false_positive_traps: [], explicit_crisis_gates: { global_excluded_ambiguous_tokens: [], tiers: [] } }),
    fetchJson('./data/everyday_life_kb.json', []),
    fetchJson('./data/stories_kb.json', []),
    fetchJson('./data/verses_lookup.json', {}),
    fetchJson('./data/christian_care_kb.json', []),
    db.getAll(STORES.CUSTOM_KB).catch(() => [])
  ]);

  const everyday = [...everydayBase];
  const mergedVerses = { ...verses };
  for (const row of customRows || []) {
    if (row.kind === 'everyday' && Array.isArray(row.items)) everyday.push(...row.items);
    if (row.kind === 'verses' && row.map) Object.assign(mergedVerses, row.map);
  }

  const df = new Map();
  const N = Math.max(1, everyday.length);
  const everydayIndexed = everyday.map((entry) => {
    const allText = [entry.title || '', ...(entry.utterances_en || []), ...(entry.utterances_te || []), ...(entry.rare_keywords || [])].join(' ');
    const tokSet = new Set(tokenize(allText));
    tokSet.forEach((t) => df.set(t, (df.get(t) || 0) + 1));
    return {
      ...entry,
      _tokSet: tokSet,
      _rareLower: (entry.rare_keywords || []).map((k) => normalizeText(k).toLowerCase()),
      _uttLower: [...(entry.utterances_en || []), ...(entry.utterances_te || [])].map((u) => normalizeText(u).toLowerCase()),
      _exclLower: (entry.exclude_if || []).map((x) => normalizeText(x).toLowerCase())
    };
  });

  const idf = new Map();
  df.forEach((count, tok) => idf.set(tok, Math.log((N + 1) / (count + 0.5)) + 1));

  kbCache = { commands, guardrails, everyday: everydayIndexed, stories, verses: mergedVerses, care, idf };
  return kbCache;
}

export function invalidateKBCache() { kbCache = null; }

function checkExplicitCrisisGate(rawText, guardrails) {
  const norm = normalizeText(rawText);
  const lower = norm.toLowerCase();
  for (const tier of (guardrails?.explicit_crisis_gates?.tiers || [])) {
    for (const p of [...(tier.phrases?.en || []), ...(tier.phrases?.tenglish || [])]) {
      const pn = normalizeText(p).toLowerCase();
      if (!pn) continue;
      const rx = new RegExp(`(?:^|[^a-z0-9])${pn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
      if (rx.test(lower)) return tier;
    }
    for (const p of (tier.phrases?.te || [])) {
      const pn = normalizeText(p);
      if (pn && norm.includes(pn)) return tier;
    }
  }
  return null;
}

function isVentingStatement(lower) {
  return /^(i hate|i wish|i feel like|i always|i still haven't|i just can't|i forgot to|yesterday i|last month i|last week i|sometimes |checking my |turning off |adding more |canceling my |moving one |nothing feels |my brain |my timetable is|my to-do list is|my attention|my accuracy|mock tests always|i bombed|listening to |i used to |why do i always|every morning i dread|i already know|నాకు .* చిరాకు|రోజూ .* అలసిపోతున్నాను|నిన్న రాత్రి|ఈరోజు .* భయమేస్తోంది|ఈరోజు అస్సలు|నా టు-డూ|మాక్ టెస్ట్ రాయాలంటేనే|దేవుడా నాకు|నా జ్ఞాపకశక్తి|పరీక్ష హాల్లో|పాటలు వింటున్నప్పుడే)/i.test(lower);
}

function routeCommandIntent(rawText, commands = []) {
  const lower = normalizeText(rawText).toLowerCase();
  if (!tokenize(lower).length) return null;

  // Reject clear emotional venting statements unless they contain an explicit command verb after a clause separator
  const hasClauseCommand = /[,;]\s*(?:set|add|shift|push|move|change|turn|delete|remove|start|pause|play|write|save|remember|mark)\b/i.test(lower);
  if (isVentingStatement(lower) && !hasClauseCommand) return null;

  let bestIntent = null;
  let bestScore = 0;

  for (const cmd of commands) {
    let negMax = 0;
    for (const neg of (cmd.not_this_intent || [])) {
      const ns = lexicalScore(lower, neg, '');
      if (ns > negMax) negMax = ns;
    }
    if (negMax >= 0.72) continue;

    let verbHit = false;
    let score = 0;
    for (const v of (cmd.action_verbs || [])) {
      const vl = normalizeText(v).toLowerCase();
      if (vl && lower.includes(vl)) { verbHit = true; score = Math.max(score, 0.9); }
    }
    for (const ex of [...(cmd.examples_en || []), ...(cmd.examples_te || [])]) {
      const s = lexicalScore(lower, ex, '');
      if (s > score) score = s;
    }

    if (!verbHit && negMax >= 0.45 && negMax >= score - 0.12) continue;
    const threshold = verbHit ? 0.58 : 0.68;
    if (score >= threshold && score > bestScore) {
      bestScore = score;
      bestIntent = cmd;
    }
  }

  if (!bestIntent) {
    if (/^(?:set|add|create|ring|buzz|wake me)\b.*\b(alarm|am|pm|\d{1,2}:\d{2})\b/i.test(lower)) return commands.find((c) => c.intent === 'alarm.add') || null;
    if (/^(?:delete|remove|trash|erase)\b.*\balarm\b/i.test(lower)) return commands.find((c) => c.intent === 'alarm.delete') || null;
    if (/^(?:turn|switch|enable|disable|mute)\b.*\balarm/i.test(lower)) return commands.find((c) => c.intent === 'alarm.toggle') || null;
    if (/^(?:change|edit|update|rename|move)\b.*\balarm\b/i.test(lower)) return commands.find((c) => c.intent === 'alarm.edit') || null;
    if (/^(?:push|shift|delay|pull|bump|move)\b.*\b(all|remaining|afternoon|evening|rest of)\b.*\b(slot|slots|schedule|timetable|block)/i.test(lower)) return commands.find((c) => c.intent === 'slot.shift_bulk') || null;
    if (/^(?:move|shift|reschedule|slide|bump)\b.*\b(slot|block)\b/i.test(lower)) return commands.find((c) => c.intent === 'slot.shift_one') || null;
    if (/^(?:delete|remove|cancel|drop|scrap)\b.*\b(slot|block)\b/i.test(lower)) return commands.find((c) => c.intent === 'slot.delete') || null;
    if (/^(?:add|schedule|create|book|insert)\b.*\b(slot|block|timetable)\b/i.test(lower)) return commands.find((c) => c.intent === 'slot.add') || null;
    if (/^(?:switch|activate|load|swap|apply)\b.*\b(profile|timetable|schedule)\b/i.test(lower)) return commands.find((c) => c.intent === 'profile.switch') || null;
    if (/^(?:start|run|begin|launch)\b.*\b(focus|pomodoro|timer|deep work)\b/i.test(lower)) return commands.find((c) => c.intent === 'focus.start') || null;
    if (/^(?:pause|resume|extend|finish|cancel)\b.*\b(focus|timer|pomodoro)\b/i.test(lower)) return commands.find((c) => c.intent === 'focus.control') || null;
    if (/^(?:add|new|create)\s+(?:a\s+)?(?:task|to-?do)\b|^remind me to\b/i.test(lower)) return commands.find((c) => c.intent === 'task.add') || null;
    if (/^(?:play|pause|stop|skip|next|previous)\b.*\b(music|song|track|audio|playlist)\b|^(?:play music|pause music|stop music|next track|next song)$/i.test(lower)) return commands.find((c) => c.intent === 'media.control') || null;
  }
  return bestIntent;
}

function resolveVerseFromLookup(ref, versesLookup = {}) {
  if (!ref) return null;
  const norm = ref.trim().replace(/[–—]/g, '-').replace(/\s+/g, ' ').replace(/^Psalms\b/, 'Psalm');
  if (versesLookup[norm]) return versesLookup[norm];
  const bkCh = norm.split(':')[0];
  for (const [k, v] of Object.entries(versesLookup)) {
    if (k.startsWith(bkCh + ':')) return v;
  }
  return { ref: norm, en: '', te: '' };
}

function matchEverydayCase(rawText, kb) {
  const lower = normalizeText(rawText).toLowerCase();
  const qTokens = tokenize(lower).filter((w) => w.length > 1);
  if (!qTokens.length) return null;
  let best = null, bestScore = 0;
  for (const entry of kb.everyday) {
    if (entry._exclLower.some((ex) => ex && lower.includes(ex))) continue;
    let score = 0;
    for (const rk of entry._rareLower) { if (rk.length >= 2 && lower.includes(rk)) score += 2.6; }
    for (const qt of qTokens) { if (entry._tokSet.has(qt)) score += (kb.idf.get(qt) || 1.0) * 0.55; }
    let bestUtt = 0;
    for (const u of entry._uttLower) { const s = lexicalScore(lower, u, ''); if (s > bestUtt) bestUtt = s; }
    score += bestUtt * 3.0;
    if (score > bestScore) { bestScore = score; best = entry; }
  }
  return bestScore >= 2.2 ? best : null;
}

function findMatchingStory(storyTag, domain, stories = []) {
  if (!stories.length) return null;
  const tag = (storyTag || '').toLowerCase();
  const dom = (domain || '').toLowerCase();
  return stories.find((s) => (s.themes || []).some((t) => t.toLowerCase() === tag || dom.includes(t.toLowerCase()))) || null;
}

function matchCareCase(rawText, kb) {
  const lower = normalizeText(rawText).toLowerCase();
  let best = null, bestScore = 0;
  for (const item of kb.care) {
    if (item.safety_tier === 'emergency_safety_first') continue;
    const s = lexicalScore(lower, item.keywords, item.name);
    if (s > bestScore) { bestScore = s; best = item; }
  }
  return bestScore >= 0.42 ? best : null;
}

class SemanticBrain {
  constructor(ctx) {
    this.ctx = ctx; this.worker = null; this.reqId = 0; this.pending = new Map();
    this.status = { state: 'standby', progress: 0, message: 'Instant offline search active · Load MiniLM-L6-v2 for deep meaning search' };
    this.listeners = new Set();
  }
  subscribe(fn) { this.listeners.add(fn); fn(this.status); return () => this.listeners.delete(fn); }
  _setStatus(patch) { this.status = { ...this.status, ...patch }; this.listeners.forEach((fn) => fn(this.status)); }
  _ensureWorker() {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL('./semantic-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === 'status') { this._setStatus({ state: msg.state, progress: msg.progress || 0, message: msg.message || '' }); return; }
      const ent = this.pending.get(msg.id);
      if (!ent) return;
      this.pending.delete(msg.id);
      if (msg.type === 'error') ent.reject(new Error(msg.message || 'Worker error'));
      else ent.resolve(msg);
    };
    this.worker.onerror = (err) => {
      this._setStatus({ state: 'error', progress: 0, message: 'Neural worker unavailable — instant offline search active' });
      this.pending.forEach((p) => p.reject(new Error(err.message || 'Worker crashed')));
      this.pending.clear();
    };
    return this.worker;
  }
  _callWorker(type, payload = {}) {
    const w = this._ensureWorker();
    const id = ++this.reqId;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); w.postMessage({ id, type, payload }); });
  }
  async collectDocuments() {
    const { db, STORES } = this.ctx;
    const [diary, word, memories, vault, goals, prayers, tests, bookmarks] = await Promise.all([
      db.getActive(STORES.DIARY), db.getActive(STORES.WORD), db.getActive(STORES.MEMORIES), db.getActive(STORES.VAULT),
      db.getActive(STORES.GOALS), db.getActive(STORES.PRAYERS), db.getActive(STORES.TESTS), db.getActive(STORES.BOOKMARKS)
    ]);
    const docs = [];
    diary.forEach((d) => docs.push({ key: `diary:${d.id}`, sourceType: 'diary', sourceLabel: 'Diary', tab: 'journal', subTab: 'book', docId: d.id, title: d.title || `Diary (${d.date || ''})`, snippet: d.content || '', meta: `${d.date || ''}`, text: `${d.title || ''}. ${d.content || ''}` }));
    word.forEach((w) => docs.push({ key: `word:${w.id}`, sourceType: 'word', sourceLabel: w.type === 'story' ? 'Story' : 'Verse', tab: 'journal', subTab: 'word', docId: w.id, title: w.title || w.reference || 'Word', snippet: w.body || '', meta: w.reference || '', text: `${w.title || ''}. ${w.reference || ''}. ${w.body || ''}` }));
    prayers.forEach((p) => docs.push({ key: `prayers:${p.id}`, sourceType: 'prayers', sourceLabel: 'Prayer', tab: 'journal', subTab: 'prayers', docId: p.id, title: p.title || 'Prayer', snippet: p.notes || '', meta: p.category || '', text: `${p.title || ''}. ${p.notes || ''}` }));
    memories.forEach((m) => docs.push({ key: `memories:${m.id}`, sourceType: 'memories', sourceLabel: 'Memory', tab: 'hub', subTab: 'memories', docId: m.id, title: m.key || 'Memory', snippet: m.fact || '', meta: m.category || '', text: `${m.key || ''}. ${m.fact || ''}` }));
    vault.forEach((v) => docs.push({ key: `vault:${v.id}`, sourceType: 'vault', sourceLabel: 'Vault', tab: 'hub', subTab: 'vault', docId: v.id, title: v.title || v.fileName || 'Vault', snippet: v.content || '', meta: v.tag || '', text: `${v.title || ''}. ${v.tag || ''}. ${v.content || ''}` }));
    goals.forEach((g) => docs.push({ key: `goals:${g.id}`, sourceType: 'goals', sourceLabel: 'Goal', tab: 'progress', subTab: 'goals', docId: g.id, title: g.title || 'Goal', snippet: g.notes || '', meta: `${g.progress || 0}%`, text: `${g.title || ''}. ${g.notes || ''}` }));
    tests.forEach((t) => docs.push({ key: `tests:${t.id}`, sourceType: 'tests', sourceLabel: 'Mock Test', tab: 'exams', subTab: 'library', docId: t.id, title: t.title || 'Mock Test', snippet: `${t.exam || ''} · ${t.subject || ''}`, meta: `${(t.questions || []).length} Qs`, text: `${t.title || ''}. ${t.exam || ''}. ${t.subject || ''}` }));
    bookmarks.forEach((b) => docs.push({ key: `bookmarks:${b.id}`, sourceType: 'bookmarks', sourceLabel: 'Bookmark', tab: 'exams', subTab: 'revision', docId: b.id, title: `Q${b.qId} — ${b.testTitle || ''}`, snippet: b.section || '', meta: b.section || '', text: `${b.testTitle || ''}. ${b.section || ''}. Q${b.qId}` }));
    return docs;
  }
  async initNeuralModelAndIndex() {
    try { await this._callWorker('init'); await this.syncEmbeddings(); await this.ctx.db.setSetting('neural_model_loaded', true); toast('MiniLM-L6-v2 ready!', 'success'); }
    catch (err) { this._setStatus({ state: 'error', progress: 0, message: `Neural model unavailable (${err.message}).` }); }
  }
  async syncEmbeddings() {
    const docs = await this.collectDocuments();
    const existing = await this.ctx.db.getAll(this.ctx.STORES.EMBEDDINGS);
    const exMap = new Map(existing.map((e) => [e.id, e]));
    const activeKeys = new Set(docs.map((d) => d.key));
    for (const r of existing) { if (!activeKeys.has(r.id)) await this.ctx.db.remove(this.ctx.STORES.EMBEDDINGS, r.id); }
    const toEmbed = docs.filter((d) => !exMap.has(d.key) || exMap.get(d.key).hash !== quickHash(d.text)).map((d) => ({ key: d.key, sourceType: d.sourceType, docId: d.docId, hash: quickHash(d.text), text: d.text }));
    if (toEmbed.length) {
      const res = await this._callWorker('embedBatch', { items: toEmbed });
      for (const it of (res.vectors || [])) await this.ctx.db.put(this.ctx.STORES.EMBEDDINGS, { id: it.key, sourceType: it.sourceType, docId: it.docId, hash: it.hash, vector: it.vector });
    }
    this._setStatus({ state: 'ready', progress: 100, message: `MiniLM-L6-v2 ready · ${docs.length} items indexed offline` });
  }
  async search(query, { filterType = 'all', limit = 15 } = {}) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];
    let docs = await this.collectDocuments();
    if (filterType !== 'all') docs = docs.filter((d) => d.sourceType === filterType);
    let qVec = null, embMap = null;
    if (this.status.state === 'ready') {
      try {
        await this.syncEmbeddings();
        qVec = (await this._callWorker('embedQuery', { text: cleanQ })).vector;
        embMap = new Map((await this.ctx.db.getAll(this.ctx.STORES.EMBEDDINGS)).map((r) => [r.id, r.vector]));
      } catch { qVec = null; }
    }
    const scored = docs.map((doc) => {
      const lex = lexicalScore(cleanQ, doc.text, doc.title);
      const score = (qVec && embMap?.has(doc.key)) ? Math.min(0.99, Math.max(0, dotProduct(qVec, embMap.get(doc.key))) * 0.78 + lex * 0.25) : lex;
      return { ...doc, score };
    });
    return scored.filter((r) => r.score >= (qVec ? 0.34 : 0.16)).sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

function openSemanticSearchModal(brain, ctx) {
  let currentFilter = 'all', unsubStatus = null;
  openModal(`
    <div class="card-header">
      <div><h3 class="card-title">Global Semantic Search</h3><div style="font-size:0.74rem; color:var(--text-muted);">Search Exams, Vault, Diary, Word, Goals &amp; Memories</div></div>
      <button id="ss-close" class="btn btn-secondary btn-xs" type="button">✕</button>
    </div>
    <div class="ai-status-bar">
      <div class="ai-status-top"><span id="ss-status-text" style="font-size:0.76rem; font-weight:600; color:var(--text-secondary);"></span><button id="ss-load-neural" class="btn btn-navy btn-xs" type="button">Load MiniLM-L6-v2 (~23MB)</button></div>
      <div id="ss-prog-wrap" class="ai-progress-track hidden"><div id="ss-prog-fill" class="ai-progress-fill"></div></div>
    </div>
    <form id="ss-form" style="display:flex; gap:8px; margin-bottom:10px;"><input id="ss-input" class="input" type="search" placeholder="Search mock tests, formulas, diary, verses..." autocomplete="off" /><button class="btn btn-primary btn-sm" type="submit">Go</button></form>
    <div class="chip-row" id="ss-filters">${[['all', 'All'], ['tests', 'Exams'], ['vault', 'Vault'], ['diary', 'Diary'], ['word', 'Word'], ['memories', 'Memories'], ['goals', 'Goals'], ['prayers', 'Prayers']].map(([v, l]) => `<button class="chip ${v === 'all' ? 'active' : ''}" data-sf="${v}" type="button">${l}</button>`).join('')}</div>
    <div id="ss-results" class="search-result-list"><div class="empty-state">Type a topic, exam, formula, or memory above.</div></div>
  `, {
    wide: true,
    onClose: () => { if (unsubStatus) unsubStatus(); },
    onMount(sheet, close) {
      const statusText = sheet.querySelector('#ss-status-text'), loadBtn = sheet.querySelector('#ss-load-neural'), progWrap = sheet.querySelector('#ss-prog-wrap'), progFill = sheet.querySelector('#ss-prog-fill'), inputEl = sheet.querySelector('#ss-input'), resultsEl = sheet.querySelector('#ss-results');
      unsubStatus = brain.subscribe((st) => {
        statusText.textContent = st.message;
        const busy = st.state === 'loading' || st.state === 'indexing';
        progWrap.classList.toggle('hidden', !busy); progFill.style.width = `${st.progress || 0}%`;
        loadBtn.textContent = st.state === 'ready' ? '↻ Re-Index' : busy ? `${st.progress || 0}%...` : 'Load MiniLM-L6-v2 (~23MB)';
        loadBtn.disabled = busy;
      });
      const runSearch = async () => {
        const q = inputEl.value.trim();
        if (!q) { resultsEl.innerHTML = '<div class="empty-state">Type a topic, exam, formula, or memory above.</div>'; return; }
        const hits = await brain.search(q, { filterType: currentFilter });
        if (!hits.length) { resultsEl.innerHTML = `<div class="empty-state">No matches found for "${escapeHtml(q)}".</div>`; return; }
        resultsEl.innerHTML = hits.map((hit, idx) => `<div class="search-result-card" data-hit-idx="${idx}"><div style="display:flex; justify-content:space-between; gap:8px;"><strong>${escapeHtml(hit.title)}</strong><span class="badge">${escapeHtml(hit.sourceLabel)} · ${Math.round(hit.score * 100)}%</span></div>${hit.snippet ? `<div style="font-size:0.82rem; color:var(--text-secondary);">${escapeHtml(hit.snippet.slice(0, 170))}</div>` : ''}<div style="display:flex; gap:6px; margin-top:4px;"><button class="btn btn-primary btn-xs" data-act="open" type="button">Open</button><button class="btn btn-secondary btn-xs" data-act="speak" type="button">🔊 Read</button></div></div>`).join('');
        resultsEl.querySelectorAll('.search-result-card').forEach((card) => {
          const hit = hits[Number(card.dataset.hitIdx)];
          card.querySelector('[data-act="open"]').addEventListener('click', () => { if (hit.subTab) localStorage.setItem(`jedidiah_${hit.tab}_subtab_v1`, hit.subTab); close(); ctx.navigate(hit.tab); });
          card.querySelector('[data-act="speak"]').addEventListener('click', async () => ctx.nativeBridge.speak(`${hit.title}. ${hit.snippet}`, await ctx.db.getSetting('voice_lang', 'en-IN')));
        });
      };
      sheet.querySelector('#ss-close').addEventListener('click', close);
      sheet.querySelector('#ss-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });
      let t = null; inputEl.addEventListener('input', () => { clearTimeout(t); t = setTimeout(runSearch, 200); });
      sheet.querySelectorAll('#ss-filters .chip').forEach((b) => b.addEventListener('click', () => { currentFilter = b.dataset.sf; sheet.querySelectorAll('#ss-filters .chip').forEach((x) => x.classList.toggle('active', x === b)); runSearch(); }));
      loadBtn.addEventListener('click', async () => { await brain.initNeuralModelAndIndex(); if (inputEl.value.trim()) runSearch(); });
      setTimeout(() => inputEl.focus(), 60);
    }
  });
}

let pendingFollowUp = null;

async function processCompanionTurn(rawText, lang, brain, ctx) {
  const kb = await loadAllKBs(ctx.db, ctx.STORES);
  const text = normalizeText(rawText).replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  const isTe = lang.startsWith('te') || /[\u0C00-\u0C7F]/.test(text);

  const crisisTier = checkExplicitCrisisGate(text, kb.guardrails);
  if (crisisTier) {
    pendingFollowUp = null;
    const numbers = (crisisTier.telangana_india_referral || ['112', '14416 (Tele-MANAS)']).join(' · ');
    return {
      isCrisis: true,
      reply: isTe
        ? `మీరు ఇప్పుడు చాలా కష్టమైన పరిస్థితిలో ఉన్నారు — దయచేసి వెంటనే సురక్షితమైన మనుషుల సహాయం తీసుకోండి.\n\n📞 ఉచిత 24×7 హెల్ప్‌లైన్లు (తెలంగాణ / ఇండియా): ${numbers}`
        : `You do not have to carry this alone — please reach out to real, immediate human support right now.\n\n📞 Free 24×7 Helplines (India / Telangana): ${numbers}`
    };
  }

  if (pendingFollowUp) {
    const pf = pendingFollowUp;
    pendingFollowUp = null;
    if (!/^(cancel|nevermind|stop|వద్దు)$/i.test(text)) {
      const res = await executeIntent(pf.intent, pf.baseText ? `${pf.baseText} ${text}` : text, lang, ctx);
      if (res) { if (res.pendingFollowUp) pendingFollowUp = res.pendingFollowUp; return res; }
    } else return { reply: isTe ? 'సరే, క్యాన్సిల్ చేశాను.' : 'Okay, cancelled that.' };
  }

  const matchedCmd = routeCommandIntent(text, kb.commands);
  if (matchedCmd) {
    const cmdRes = await executeIntent(matchedCmd.intent, text, lang, ctx);
    if (cmdRes) {
      if (cmdRes.pendingFollowUp) pendingFollowUp = cmdRes.pendingFollowUp;
      const edHit = matchEverydayCase(text, kb);
      if (edHit && cmdRes.executed && !cmdRes.closeChat) {
        cmdRes.reply = `${cmdRes.reply}\n\n💙 ${isTe ? (edHit.reply_te || edHit.reply_en) : edHit.reply_en}`;
      }
      return cmdRes;
    }
  }

  if (/^(hi|hello|hey|good morning|good evening|namaste|హాయ్|నమస్తే)\b/i.test(text) && text.split(/\s+/).length <= 4) {
    const name = await ctx.db.getSetting('user_name', 'Srujan');
    return { reply: isTe ? `నమస్తే ${name}! అలారం, షెడ్యూల్ మార్పులు లేదా మీ రోజు గురించి చెప్పండి.` : `Hey ${name}! Tell me to set an alarm, shift your schedule, launch a mock, or share how today is going.` };
  }

  const navMap = [
    { re: /\b(open|go to|show)\s+(exams|mock|tests|library|revision)\b/i, tab: 'exams', label: 'Exams' },
    { re: /\b(open|go to|show)\s+(progress|analytics|goals)\b/i, tab: 'progress', label: 'Progress' },
    { re: /\b(open|go to|show)\s+(diary|journal|word|prayer)\b|డైరీ|వాక్యం/i, tab: 'journal', label: 'Journal' },
    { re: /\b(open|go to|show)\s+(hub|vault|media|memories|settings)\b|మీడియా/i, tab: 'hub', label: 'Hub' },
    { re: /\b(open|go to|show)\s+(today|schedule|alarms|focus)\b/i, tab: 'today', label: 'Today' }
  ];
  for (const r of navMap) {
    if (r.re.test(text)) { ctx.navigate(r.tab); return { closeChat: true, reply: `Opened ${r.label}.` }; }
  }

  const edCase = matchEverydayCase(text, kb);
  if (edCase) {
    const verseObj = resolveVerseFromLookup((edCase.verse_refs || [])[0], kb.verses);
    const story = findMatchingStory(edCase.story_tag, edCase.domain, kb.stories);
    return {
      reply: isTe ? (edCase.reply_te || edCase.reply_en) : edCase.reply_en,
      verse: verseObj,
      storyId: story?.story_id || null,
      storyTitle: story ? (isTe ? story.title_te : story.title_en) : null
    };
  }

  const careHit = matchCareCase(text, kb);
  if (careHit) {
    return { reply: careHit.guidance || `You are not walking through ${careHit.name.toLowerCase()} alone.`, verse: resolveVerseFromLookup((careHit.verses || [])[0], kb.verses) };
  }

  const hits = await brain.search(text, { filterType: 'all', limit: 3 });
  if (hits.length) {
    return { reply: `${isTe ? 'మీ లోకల్ డేటాలో ఇది దొరికింది' : 'Found in your local brain'} (${hits[0].sourceLabel}):\n\n${hits[0].title}\n${hits[0].snippet.slice(0, 220)}` };
  }

  return { reply: isTe ? 'అర్థమైంది. అలారం సెట్ చేయమనొచ్చు, షెడ్యూల్ మార్చమనొచ్చు, లేదా మీ రోజు గురించి మాట్లాడొచ్చు.' : 'Got it. You can ask me to set an alarm, shift your schedule, add a task, launch a mock, or share whatever is on your mind.' };
}

async function getOrCreateSession(db, STORES, sessionId = null) {
  const all = (await db.getAll(STORES.CHAT_SESSIONS)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (sessionId) { const f = all.find((s) => s.id === sessionId); if (f) return { session: f, all }; }
  if (all.length) return { session: all[0], all };
  const name = await db.getSetting('user_name', 'Srujan');
  const fresh = await db.put(STORES.CHAT_SESSIONS, {
    id: db.uid('chat'), title: 'New Companion Chat',
    messages: [{ id: db.uid('msg'), role: 'bot', text: `Hi ${name}! I'm Jedidiah in Companion Mode. Give me any command (alarms, timetable, tasks, exams) or share how your day is going — in English, Telugu, or Tenglish.` }]
  });
  return { session: fresh, all: [fresh] };
}

async function openCompanionChatModal(brain, ctx, forceSessionId = null) {
  let lang = await ctx.db.getSetting('voice_lang', 'en-IN');
  let autoSpeak = await ctx.db.getSetting('voice_autospeak', false);
  let listening = false;
  let { session, all } = await getOrCreateSession(ctx.db, ctx.STORES, forceSessionId);
  const kb = await loadAllKBs(ctx.db, ctx.STORES);

  const companionAvatarSvg = `
    <svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true">
      <defs>
        <linearGradient id="jonBg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#D9ECFF"/>
          <stop offset="100%" stop-color="#FDE3B3"/>
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="24" fill="url(#jonBg)"/>
      <circle cx="24" cy="18" r="7.5" fill="#785038"/>
      <circle cx="24" cy="18.5" r="5.6" fill="#E8B991"/>
      <path d="M11 45 C12 33 17 29 24 29 C31 29 36 33 37 45 Z" fill="#F8FAFC"/>
      <path d="M18 30 L24 41 L30 30" fill="#B91C1C" opacity="0.72"/>
    </svg>
  `;

  openModal(`
    <div class="jonathan-chat-shell">
      <div class="jonathan-chat-header">
        <div style="display:flex; align-items:center; gap:10px; min-width:0;">
          <div class="jonathan-avatar">${companionAvatarSvg}</div>
          <div style="min-width:0;">
            <h3 class="card-title" style="font-size:1.05rem;">Jonathan AI</h3>
            <div style="font-size:0.74rem; color:var(--text-secondary);">Your faithful companion</div>
          </div>
        </div>
        <div style="display:flex; gap:5px; align-items:center;">
          <button id="vc-new" class="btn btn-soft btn-xs" type="button">+ New</button>
          <button id="vc-mute" class="btn btn-secondary btn-xs" type="button" title="Toggle Auto-Speak">${autoSpeak ? '🔊' : '🔇'}</button>
          <button id="vc-lang" class="btn btn-secondary btn-xs" type="button">${lang.startsWith('te') ? 'తెలుగు' : 'EN'}</button>
          <button id="vc-close" class="btn btn-secondary btn-xs" type="button">✕</button>
        </div>
      </div>

      <div style="display:flex; gap:6px; align-items:center; margin-bottom:8px; position:relative; z-index:2;">
        <select id="vc-session-sel" class="select" style="padding:5px 9px; font-size:0.78rem; flex:1; background:rgba(255,255,255,0.85);"></select>
        <button id="vc-del-chat" class="btn btn-danger btn-xs" type="button" title="Delete chat">🗑️</button>
      </div>

      <div class="quick-prompts" style="position:relative; z-index:2;">
        <button class="chip" data-qp="Set an alarm at 5:15 am hard math" type="button">⏰ 5:15 alarm</button>
        <button class="chip" data-qp="What tasks are left for today?" type="button">📋 Pending</button>
        <button class="chip" data-qp="How much did I study today?" type="button">📊 Study stats</button>
        <button class="chip" data-qp="I am bored of studying today" type="button">💙 Feeling bored</button>
      </div>

      <div id="vc-log" class="voice-chat-log jonathan-chat-log"></div>

      <form id="vc-form" class="jonathan-input-bar">
        <button id="vc-mic" class="jonathan-mic-btn" type="button" aria-label="Speak">🎤</button>
        <input id="vc-input" class="jonathan-input" type="text" placeholder="Type a message..." autocomplete="off" />
        <button class="jonathan-send-btn" type="submit" aria-label="Send">➤</button>
      </form>

      <div style="display:flex; justify-content:center; margin-top:8px; position:relative; z-index:2;">
        <button id="vc-stop-tts" class="jonathan-stop-pill" type="button">■ Stop</button>
      </div>
    </div>
  `, {
    wide: true,
    onClose: () => ctx.nativeBridge.stopSpeaking(),
    onMount(sheet, close) {
      sheet.classList.add('modal-sheet--jonathan');
      const logEl = sheet.querySelector('#vc-log'), inputEl = sheet.querySelector('#vc-input'), micBtn = sheet.querySelector('#vc-mic'), muteBtn = sheet.querySelector('#vc-mute'), langBtn = sheet.querySelector('#vc-lang'), selEl = sheet.querySelector('#vc-session-sel');

      const refreshSessions = async () => {
        all = (await ctx.db.getAll(ctx.STORES.CHAT_SESSIONS)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        selEl.innerHTML = all.map((s) => `<option value="${escapeHtml(s.id)}" ${s.id === session.id ? 'selected' : ''}>${escapeHtml(s.title || 'Chat')} (${(s.messages || []).length})</option>`).join('');
      };
      const saveSession = async () => {
        if (session.messages.length > 60) session.messages = session.messages.slice(-60);
        await ctx.db.put(ctx.STORES.CHAT_SESSIONS, session);
        await refreshSessions();
      };

      const renderChat = () => {
        logEl.innerHTML = (session.messages || []).map((m, idx) => `
          <div class="chat-row ${m.role === 'user' ? 'chat-row--user' : 'chat-row--bot'}">
            ${m.role !== 'user' ? `<div class="chat-mini-avatar">${companionAvatarSvg}</div>` : ''}
            <div class="chat-bubble ${m.role === 'user' ? 'chat-bubble--user' : 'chat-bubble--bot'} ${m.isCrisis ? 'chat-bubble--crisis' : ''}" data-midx="${idx}">
              <div>${escapeHtml(m.text)}</div>
              ${m.verse && (m.verse.en || m.verse.te) ? `<div class="chat-verse-box"><div class="chat-verse-ref">📖 ${escapeHtml(m.verse.ref)}</div>${m.verse.en ? `<div style="margin-top:3px;">“${escapeHtml(m.verse.en)}”</div>` : ''}${m.verse.te ? `<div style="margin-top:4px; color:var(--text-secondary);">“${escapeHtml(m.verse.te)}”</div>` : ''}</div>` : ''}
              ${m.undoSnapshot && !m.undone ? `<div style="margin-top:8px;"><button class="btn btn-soft btn-xs" data-act="undo" type="button">↩ Undo</button></div>` : m.undone ? `<div style="margin-top:6px; font-size:0.72rem; color:var(--text-muted);">↩ Undone</div>` : ''}
              ${m.requiresConfirm && !m.confirmDone ? `<div style="margin-top:8px; display:flex; gap:6px;"><button class="btn btn-danger btn-xs" data-act="confirm-yes" type="button">Confirm Delete</button><button class="btn btn-secondary btn-xs" data-act="confirm-no" type="button">Cancel</button></div>` : ''}
              ${m.storyId ? `<div style="margin-top:8px;"><button class="btn btn-soft btn-xs" data-act="read-story" data-sid="${escapeHtml(m.storyId)}" type="button">📖 Read short story: ${escapeHtml(m.storyTitle || 'Analogy')}</button></div>` : ''}
            </div>
          </div>
        `).join('');
        logEl.scrollTop = logEl.scrollHeight;

        logEl.querySelectorAll('[data-act="undo"]').forEach((btn) => btn.addEventListener('click', async () => {
          const msg = session.messages[Number(btn.closest('[data-midx]').dataset.midx)];
          if (!msg?.undoSnapshot || msg.undone) return;
          await executeUndo(msg.undoSnapshot, ctx);
          msg.undone = true;
          await saveSession();
          renderChat();
        }));
        logEl.querySelectorAll('[data-act="confirm-yes"]').forEach((btn) => btn.addEventListener('click', async () => {
          const msg = session.messages[Number(btn.closest('[data-midx]').dataset.midx)];
          if (!msg?.confirmPayload) return;
          msg.confirmDone = true;
          const res = await executeIntent(msg.confirmPayload.intent, msg.confirmPayload.rawText, msg.confirmPayload.lang, ctx, { confirmed: true });
          session.messages.push({ id: ctx.db.uid('msg'), role: 'bot', text: res.reply, undoSnapshot: res.undoSnapshot || null });
          await saveSession(); renderChat();
          if (res.refreshUI) window.dispatchEvent(new CustomEvent('jedidiah:data-updated'));
        }));
        logEl.querySelectorAll('[data-act="confirm-no"]').forEach((btn) => btn.addEventListener('click', async () => {
          session.messages[Number(btn.closest('[data-midx]').dataset.midx)].confirmDone = true;
          session.messages.push({ id: ctx.db.uid('msg'), role: 'bot', text: 'Cancelled — nothing was deleted.' });
          await saveSession(); renderChat();
        }));
        logEl.querySelectorAll('[data-act="read-story"]').forEach((btn) => btn.addEventListener('click', async () => {
          const st = kb.stories.find((x) => x.story_id === btn.dataset.sid);
          if (!st) return;
          const isTeNow = lang.startsWith('te');
          session.messages.push({ id: ctx.db.uid('msg'), role: 'bot', text: isTeNow ? `${st.title_te}\n\n${st.body_te}\n\n— ${st.verse_ref}` : `${st.title_en}\n\n${st.body_en}\n\n💡 ${st.takeaway_en} (${st.verse_ref})` });
          await saveSession(); renderChat();
          if (autoSpeak) ctx.nativeBridge.speak(isTeNow ? st.body_te : st.body_en, lang);
        }));
      };

      const handleInput = async (userText) => {
        const clean = userText.trim();
        if (!clean) return;
        if (session.title === 'New Companion Chat') session.title = clean.slice(0, 34);
        session.messages.push({ id: ctx.db.uid('msg'), role: 'user', text: clean });
        renderChat();
        const res = await processCompanionTurn(clean, lang, brain, ctx);
        session.messages.push({ id: ctx.db.uid('msg'), role: 'bot', text: res.reply || '', verse: res.verse || null, undoSnapshot: res.undoSnapshot || null, requiresConfirm: Boolean(res.requiresConfirm), confirmPayload: res.confirmPayload || null, storyId: res.storyId || null, storyTitle: res.storyTitle || null, isCrisis: Boolean(res.isCrisis) });
        await saveSession(); renderChat();
        if (res.refreshUI) window.dispatchEvent(new CustomEvent('jedidiah:data-updated'));
        if (autoSpeak && res.reply) ctx.nativeBridge.speak(res.reply.slice(0, 320), lang);
        if (res.closeChat) setTimeout(() => close(), 450);
      };

      refreshSessions(); renderChat();
      sheet.querySelector('#vc-close').addEventListener('click', close);
      sheet.querySelector('#vc-stop-tts').addEventListener('click', () => { ctx.nativeBridge.stopSpeaking(); toast('Stopped speaking'); });
      sheet.querySelector('#vc-new').addEventListener('click', async () => {
        pendingFollowUp = null;
        const name = await ctx.db.getSetting('user_name', 'Srujan');
        session = await ctx.db.put(ctx.STORES.CHAT_SESSIONS, { id: ctx.db.uid('chat'), title: 'New Companion Chat', messages: [{ id: ctx.db.uid('msg'), role: 'bot', text: `Hello ${name}! 🙏\nHow can I help you today?` }] });
        await refreshSessions(); renderChat();
      });
      selEl.addEventListener('change', async () => { pendingFollowUp = null; const f = await ctx.db.get(ctx.STORES.CHAT_SESSIONS, selEl.value); if (f) { session = f; renderChat(); } });
      sheet.querySelector('#vc-del-chat').addEventListener('click', async () => {
        await ctx.db.remove(ctx.STORES.CHAT_SESSIONS, session.id);
        session = (await getOrCreateSession(ctx.db, ctx.STORES)).session;
        await refreshSessions(); renderChat();
      });
      muteBtn.addEventListener('click', async () => { autoSpeak = !autoSpeak; await ctx.db.setSetting('voice_autospeak', autoSpeak); muteBtn.textContent = autoSpeak ? '🔊' : '🔇'; if (!autoSpeak) ctx.nativeBridge.stopSpeaking(); });
      langBtn.addEventListener('click', async () => { lang = lang.startsWith('te') ? 'en-IN' : 'te-IN'; await ctx.db.setSetting('voice_lang', lang); langBtn.textContent = lang.startsWith('te') ? 'తెలుగు' : 'EN'; });
      sheet.querySelectorAll('[data-qp]').forEach((b) => b.addEventListener('click', () => handleInput(b.dataset.qp)));
      sheet.querySelector('#vc-form').addEventListener('submit', (e) => { e.preventDefault(); const v = inputEl.value; inputEl.value = ''; handleInput(v); });
      micBtn.addEventListener('click', async () => {
        if (listening) return; listening = true; micBtn.classList.add('is-listening'); ctx.nativeBridge.stopSpeaking();
        try { const tr = await ctx.nativeBridge.listen(lang); if (tr) await handleInput(tr); else toast('Didn’t catch that — try again'); }
        catch (err) { toast(err.message || 'Voice input unavailable', 'warn'); }
        finally { listening = false; micBtn.classList.remove('is-listening'); }
      });
    }
  });
}

export function initCompanion(ctx) {
  const brain = new SemanticBrain(ctx);
  window.addEventListener('jedidiah:open-search', () => openSemanticSearchModal(brain, ctx));
  window.addEventListener('jedidiah:open-voice', () => openCompanionChatModal(brain, ctx));
  document.getElementById('fab-ai-assistant')?.addEventListener('click', () => { ctx.nativeBridge.haptic('LIGHT'); openCompanionChatModal(brain, ctx); });
  loadAllKBs(ctx.db, ctx.STORES).catch(() => {});
  ctx.db.getSetting('neural_model_loaded', false).then((w) => { if (w) brain.initNeuralModelAndIndex().catch(() => {}); });
  return brain;
}
