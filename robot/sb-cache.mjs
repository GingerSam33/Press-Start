// Press Start · copie locale des collections Supabase pour les robots
// Le robot garde entre deux passages (cache GitHub Actions) une copie des documents qu'il a déjà lus.
// À chaque passage, il ne télécharge que les documents modifiés depuis, plus un simple comptage :
// la consommation de « données sortantes » Supabase devient quasi nulle.
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';

export function createStore({SB, SB_AUTH, fetchRetry, dir = '.robot-cache', log = () => {}, fullEveryDays = 7}) {
  const mem = {}, dirty = new Set(), stats = {fetchedRows: 0, fullLists: 0};
  if (!existsSync(dir)) mkdirSync(dir, {recursive: true});
  const file = col => join(dir, col.replace(/[^a-z0-9_-]+/gi, '_') + '.json');

  async function req(path, opts = {}) {
    const r = await fetchRetry(`${SB}/rest/v1/${path}`, {...opts, headers: {...SB_AUTH, 'Content-Type': 'application/json', ...(opts.headers || {})}});
    if (!r.ok) throw new Error(`Supabase ${r.status} : ${await r.text()}`);
    return r;
  }
  async function pages(path) {
    const out = []; let from = 0;
    for (;;) {
      const r = await req(path, {headers: {Range: `${from}-${from + 999}`, Prefer: 'count=none'}});
      const rows = await r.json(); out.push(...rows);
      if (rows.length < 1000) break; from += 1000;
    }
    return out;
  }
  async function count(col) {
    const r = await req(`docs?select=id&col=eq.${encodeURIComponent(col)}`, {method: 'HEAD', headers: {Prefer: 'count=exact', Range: '0-0'}});
    const m = /\/(\d+)\s*$/.exec(r.headers.get('content-range') || '');
    return m ? +m[1] : null;
  }
  const maxOf = rows => Object.values(rows).reduce((m, x) => (x.u && (!m || x.u > m) ? x.u : m), null);

  async function load(col) {
    if (mem[col]) return mem[col];
    let c = null; try { c = JSON.parse(readFileSync(file(col), 'utf8')); } catch { c = null; }
    const enc = encodeURIComponent(col);
    if (c && c.rows && c.max && Date.now() - (c.full || 0) < fullEveryDays * 864e5) {
      // 1) seulement ce qui a changé depuis la dernière fois
      const ch = await pages(`docs?select=id,data,updated_at&col=eq.${enc}&updated_at=gte.${encodeURIComponent(c.max)}&order=id`);
      stats.fetchedRows += ch.length;
      ch.forEach(x => { c.rows[x.id] = {data: x.data || {}, u: x.updated_at}; });
      // 2) un comptage pour repérer les documents supprimés
      const n = await count(col);
      if (n != null && n !== Object.keys(c.rows).length) {
        const ids = await pages(`docs?select=id&col=eq.${enc}&order=id`); stats.fullLists++;
        const keep = new Set(ids.map(x => x.id));
        Object.keys(c.rows).forEach(id => { if (!keep.has(id)) delete c.rows[id]; });
        const miss = ids.map(x => x.id).filter(id => !c.rows[id]);
        for (let i = 0; i < miss.length; i += 100) {
          const part = miss.slice(i, i + 100).map(id => `"${String(id).replace(/"/g, '\\"')}"`).join(',');
          const got = await pages(`docs?select=id,data,updated_at&col=eq.${enc}&id=in.(${encodeURIComponent(part)})`);
          stats.fetchedRows += got.length; got.forEach(x => { c.rows[x.id] = {data: x.data || {}, u: x.updated_at}; });
        }
      }
      if (ch.length) log(`  ${col} : ${ch.length} document(s) mis à jour depuis le dernier passage`);
    } else {
      // première fois (ou vérification complète hebdomadaire) : tout lire une fois
      const all = await pages(`docs?select=id,data,updated_at&col=eq.${enc}&order=id`); stats.fetchedRows += all.length; stats.fullLists++;
      c = {rows: {}, full: Date.now()}; all.forEach(x => { c.rows[x.id] = {data: x.data || {}, u: x.updated_at}; });
      log(`  ${col} : lecture complète (${all.length} documents)`);
    }
    c.max = maxOf(c.rows) || c.max || null;
    mem[col] = c; dirty.add(col);
    return c;
  }

  return {
    stats,
    // même format que l'ancien readCol : [{id, data}]
    async readCol(col) { const c = await load(col); return Object.keys(c.rows).sort().map(id => ({id, data: c.rows[id].data})); },
    // écrit les lignes {col, id, data} et met la copie locale à jour avec la date renvoyée par Supabase
    async upsert(rows, DRY) {
      if (DRY || !rows.length) return;
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const r = await req('docs?on_conflict=col,id&select=col,id,updated_at', {method: 'POST', headers: {Prefer: 'return=representation,resolution=merge-duplicates'}, body: JSON.stringify(part.map(x => ({...x, updated_at: new Date().toISOString()})))});
        const back = await r.json().catch(() => []);
        const when = {}; (back || []).forEach(b => { when[b.col + '\u0000' + b.id] = b.updated_at; });
        part.forEach(x => { const c = mem[x.col]; if (!c) return; const u = when[x.col + '\u0000' + x.id]; c.rows[x.id] = {data: x.data, u: u || c.rows[x.id]?.u || null}; dirty.add(x.col); });
        // c.max reste la date de la lecture : une modification faite dans l'appli pendant le passage sera bien relue la prochaine fois
      }
    },
    save() { dirty.forEach(col => { try { writeFileSync(file(col), JSON.stringify(mem[col])); } catch (e) { log(`  ⚠ cache ${col} : ${e.message}`); } }); dirty.clear(); }
  };
}
