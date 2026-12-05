/* Direct Yjs CRDT helpers for CanvasX (Step 6: editing canvases together).
 * Runs directly in the browser with no build step, matching NoteX's shared
 * document schema (meta, items, order:<collection>, Y.Text for words).
 */
export const COLLECTIONS = ['areas', 'drawings', 'files', 'links', 'totems', 'tables'];
export const WORDS = { areas: ['textContent'], drawings: ['text'] };

// Runtime UI / interaction state on CanvasX's `state` object that must never enter Y.Doc.
export const TRANSIENT_KEYS = new Set([
  'selectedText', 'draggingArea', 'dragSetAreas', 'dragSetDrawings',
  'linkDraftStart', 'linkAnimOffset', 'selectedDrawings', 'selectedAreaId',
  'isDrawing', 'isPanning', 'currentPolygon', 'shapeStartWorld',
  'shapeEndWorld', 'currentShapeType', 'panStart', 'dragStartWorld',
  'marchingAntsOffset', 'draggingText', 'draggingTotem', 'textStartPos',
  'finalizeInlineText', 'lassoPolygon', 'lassoInitialPolygon', 'graphicsPreset',
  'draggingLasso', 'lassoSelection', 'resizingText', 'editingDashboardId',
]);

// Viewer-local persistent preferences preserved when applying remote updates.
export const LOCAL_META = new Set(['camera', 'mode', 'toolSettings', 'eraserMode']);

const ITEM_TRANSIENT = new Set(['animation']);

let yjsPromise = null;
export function loadYjs() {
  if (!yjsPromise) yjsPromise = import('./vendor/yjs.mjs');
  return yjsPromise;
}

export function toB64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function fromB64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const stable = (v) => JSON.stringify(v, (_k, x) => (
  x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]]))
    : x
));
const same = (a, b) => stable(a) === stable(b);
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/* Minimal prefix/suffix splice on a Y.Text so concurrent edits at different ends merge. */
export function setWords(ytext, next) {
  const now = ytext.toString();
  if (now === next) return 0;
  let start = 0;
  while (start < now.length && start < next.length && now[start] === next[start]) start++;
  let end = 0;
  while (end < now.length - start && end < next.length - start && now[now.length - 1 - end] === next[next.length - 1 - end]) end++;
  const cut = now.length - start - end;
  if (cut) ytext.delete(start, cut);
  const put = next.slice(start, next.length - end);
  if (put) ytext.insert(start, put);
  return 1;
}

function setOrder(list, want) {
  const keep = new Set(want);
  let changes = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (!keep.has(list.get(i))) { list.delete(i, 1); changes++; }
  }
  for (let i = 0; i < want.length; i++) {
    if (list.get(i) === want[i]) continue;
    const at = list.toArray().indexOf(want[i], i);
    if (at >= 0) list.delete(at, 1);
    list.insert(i, [want[i]]);
    changes++;
  }
  while (list.length > want.length) { list.delete(want.length, 1); changes++; }
  return changes;
}

/* Direct Y.Text operation for typing / checklist toggles on an existing item. */
export function writeWords(YLib, doc, collection, id, field, next, origin = 'local') {
  const m = doc.getMap('items').get(String(id));
  if (!m || m.get('_c') !== collection) return false;
  let changed = 0;
  doc.transact(() => {
    const cur = m.get(field);
    if (cur instanceof YLib.Text) changed += setWords(cur, next);
    else { m.set(field, new YLib.Text(next)); changed++; }
  }, origin);
  return changed > 0;
}

function setItemField(YLib, m, words, k, v) {
  if (ITEM_TRANSIENT.has(k) || v === undefined) return 0;
  const cur = m.get(k);
  if (words.includes(k) && typeof v === 'string') {
    if (cur instanceof YLib.Text) return setWords(cur, v);
    m.set(k, new YLib.Text(v));
    return 1;
  }
  if (!m.has(k) || cur instanceof YLib.Text || !same(cur, v)) {
    m.set(k, plain(v));
    return 1;
  }
  return 0;
}

/* Direct Y.Map patch for moving, renaming, or updating fields on existing items. */
export function patchItems(YLib, doc, collection, updates, origin = 'local') {
  if (!updates || !updates.length) return 0;
  const items = doc.getMap('items');
  const words = WORDS[collection] || [];
  let changed = 0;
  doc.transact(() => {
    for (const { id, fields } of updates) {
      const m = items.get(String(id));
      if (!m || m.get('_c') !== collection) continue;
      for (const [k, v] of Object.entries(fields)) changed += setItemField(YLib, m, words, k, v);
    }
  }, origin);
  return changed;
}

/* Direct item deletion from items map and order:<collection>. */
export function removeItems(doc, collection, ids, origin = 'local') {
  if (!ids || !ids.length) return 0;
  const drop = new Set(ids.map((id) => String(id)));
  const items = doc.getMap('items');
  const order = doc.getArray(`order:${collection}`);
  let changed = 0;
  doc.transact(() => {
    for (let i = order.length - 1; i >= 0; i--) {
      if (drop.has(String(order.get(i)))) { order.delete(i, 1); changed++; }
    }
    for (const id of drop) {
      const m = items.get(id);
      if (m && m.get('_c') === collection) { items.delete(id); changed++; }
    }
  }, origin);
  return changed;
}

/* The viewer's own settings (LOCAL_META) into the document: only with other
 * changes, on leaving the canvas or when the page is hidden (t-703201188c). */
export function applyLocalMeta(doc, state, origin = 'local') {
  const meta = doc.getMap('meta');
  let changes = 0;
  doc.transact(() => {
    for (const k of LOCAL_META) {
      const v = state[k];
      if (v === undefined) continue;
      if (!meta.has(k) || !same(meta.get(k), v)) { meta.set(k, plain(v)); changes++; }
    }
  }, origin);
  return changes;
}

/* Others' items written into the objects CanvasX already holds, matched by
 * id, so whatever still holds one - a rename, an editor, a menu - edits the
 * item on the canvas (t-838c94f45c). Ids in `skip` (being dragged) are kept
 * as they are. New items come in as they are; gone ones drop out. */
export function reconcileItems(local, remote, skip = new Set()) {
  const byId = new Map((local || []).map((o) => [String(o.id), o]));
  return (remote || []).map((r) => {
    const id = String(r.id);
    const cur = byId.get(id);
    if (!cur || cur === r) return r;
    if (skip.has(id)) return cur;
    for (const k of Object.keys(cur)) if (!(k in r) && !ITEM_TRANSIENT.has(k)) delete cur[k];
    Object.assign(cur, r);
    return cur;
  });
}

/* Reconcile full persistent CanvasX state into Y.Doc, emitting minimal operations.
 * skipMeta: meta keys left out (the viewer's own settings, t-703201188c). */
export function applyCanvasState(YLib, doc, state, origin = 'local', { skipMeta = null } = {}) {
  let changes = 0;
  doc.transact(() => {
    const meta = doc.getMap('meta');
    for (const [k, v] of Object.entries(state)) {
      if (COLLECTIONS.includes(k) || TRANSIENT_KEYS.has(k) || v === undefined) continue;
      if (skipMeta && skipMeta.has(k)) continue;
      if (!meta.has(k) || !same(meta.get(k), v)) { meta.set(k, plain(v)); changes++; }
    }
    const items = doc.getMap('items');
    for (const c of COLLECTIONS) {
      const list = Array.isArray(state[c]) ? state[c].filter((x) => x && x.id != null) : [];
      const ids = list.map((x) => String(x.id));
      const words = WORDS[c] || [];
      for (const item of list) {
        const id = String(item.id);
        let m = items.get(id);
        if (!m) {
          m = new YLib.Map();
          items.set(id, m);
          m.set('_c', c);
          for (const [k, v] of Object.entries(item)) {
            if (ITEM_TRANSIENT.has(k) || v === undefined) continue;
            m.set(k, words.includes(k) && typeof v === 'string' ? new YLib.Text(v) : plain(v));
          }
          changes++;
          continue;
        }
        if (m.get('_c') !== c) { m.set('_c', c); changes++; }
        for (const [k, v] of Object.entries(item)) changes += setItemField(YLib, m, words, k, v);
        for (const k of [...m.keys()]) {
          if (k !== '_c' && (ITEM_TRANSIENT.has(k) || !(k in item))) { m.delete(k); changes++; }
        }
      }
      const keep = new Set(ids);
      for (const [id, m] of [...items.entries()]) {
        if (m.get('_c') === c && !keep.has(id)) { items.delete(id); changes++; }
      }
      changes += setOrder(doc.getArray(`order:${c}`), ids);
    }
  }, origin);
  return changes;
}

/* Extract persistent canvas JSON from Y.Doc. */
export function canvasStateFromDoc(doc) {
  const out = { ...doc.getMap('meta').toJSON() };
  const items = doc.getMap('items');
  for (const c of COLLECTIONS) {
    const seen = new Set();
    const ids = [];
    for (const id of doc.getArray(`order:${c}`).toArray()) {
      const m = items.get(id);
      if (!seen.has(id) && m && m.get('_c') === c) { seen.add(id); ids.push(id); }
    }
    for (const [id, m] of items.entries()) {
      if (m.get('_c') === c && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
    out[c] = ids.map((id) => {
      const { _c, ...rest } = items.get(id).toJSON();
      return rest;
    });
  }
  return out;
}
