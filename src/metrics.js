'use strict';

const { dunder } = require('./analyzers');
const { groupOf } = require('./parsers');

const IGNORED_BASES = new Set([
    'object', 'ABC', 'ABCMeta', 'Protocol', 'Generic', 'NamedTuple',
    'TypedDict', 'Enum', 'IntEnum', 'StrEnum', 'Flag'
]);

function ancestors(classes, name) {
    const seen = new Set();
    const stack = [name];
    while (stack.length > 0) {
        const cur = stack.pop();
        const cls = classes[cur];
        if (!cls) continue;
        for (const b of cls.bases) {
            if (classes[b] && !seen.has(b) && b !== name) {
                seen.add(b);
                stack.push(b);
            }
        }
    }
    return seen;
}

function cboMap(classes) {
    const names = new Set(Object.keys(classes));
    const ce = {};
    for (const [n, c] of Object.entries(classes)) {
        const s = new Set();
        for (const r of c.refs) {
            if (names.has(r) && r !== n) s.add(r);
        }
        ce[n] = s;
    }
    return ce;
}

function couplingMetrics(classes) {
    const ce = cboMap(classes);
    const ca = {};
    for (const n of Object.keys(classes)) ca[n] = new Set();
    for (const [n, s] of Object.entries(ce)) {
        for (const m of s) {
            if (ca[m]) ca[m].add(n);
        }
    }
    const instability = {};
    for (const n of Object.keys(classes)) {
        const e = ce[n].size;
        const a = ca[n].size;
        instability[n] = (a + e) > 0 ? e / (a + e) : null;
    }
    return { ce, ca, instability };
}

function lcom(c) {
    if (c.isInterface || c.isStaticClass || c.isEnum || c.isRecord) return null;
    const ms = c.methods.filter((m) => m !== '__init__' && m !== '__new__' && !c.statics.has(m));
    const sets = ms.map((m) => c.mfields.get(m) || new Set());
    let p = 0;
    let q = 0;
    for (let i = 0; i < sets.length; i++) {
        for (let j = i + 1; j < sets.length; j++) {
            let shared = false;
            for (const f of sets[i]) {
                if (sets[j].has(f)) { shared = true; break; }
            }
            if (shared) q += 1;
            else p += 1;
        }
    }
    return Math.max(p - q, 0);
}

function cohesion(c) {
    const ms = c.methods.filter((m) => m !== '__init__' && m !== '__new__');
    if (c.allFields.size === 0 || ms.length === 0) return null;
    let sum = 0;
    for (const m of ms) {
        const mf = c.mfields.get(m) || new Set();
        for (const f of mf) {
            if (c.allFields.has(f)) sum += 1;
        }
    }
    return sum / (ms.length * c.allFields.size);
}

function ditMap(classes) {
    const memo = {};
    function d(n, stack) {
        if (n in memo) return memo[n];
        if (stack.includes(n)) return 0;
        let best = 0;
        for (const b of classes[n].bases) {
            if (IGNORED_BASES.has(b) || classes[n].impls.has(b) || (classes[b] && classes[b].isInterface)) {
                continue;
            }
            const val = classes[b] ? 1 + d(b, [...stack, n]) : 1;
            if (val > best) best = val;
        }
        memo[n] = best;
        return best;
    }
    const res = {};
    for (const n of Object.keys(classes)) res[n] = d(n, []);
    return res;
}

function nocMap(classes) {
    const out = {};
    for (const n of Object.keys(classes)) out[n] = 0;
    for (const c of Object.values(classes)) {
        for (const b of new Set(c.bases)) {
            if (b in out && b !== c.key) out[b] += 1;
        }
    }
    return out;
}

function polymorphismFactor(classes) {
    const anc = {};
    const desc = {};
    for (const n of Object.keys(classes)) {
        anc[n] = ancestors(classes, n);
        desc[n] = 0;
    }
    for (const aSet of Object.values(anc)) {
        for (const x of aSet) desc[x] = (desc[x] || 0) + 1;
    }
    let num = 0;
    let den = 0;
    for (const [n, c] of Object.entries(classes)) {
        const inherited = new Set();
        for (const a of anc[n]) {
            for (const m of classes[a].methods) {
                if (!dunder(m)) inherited.add(m);
            }
        }
        const own = c.methods.filter((m) => !dunder(m));
        const mo = own.filter((m) => inherited.has(m)).length;
        num += mo;
        den += (own.length - mo) * (desc[n] || 0);
    }
    return den ? num / den : null;
}

function reuseIndex(classes, cboAvg, base) {
    const vals = Object.values(classes);
    const cohs = vals.map(cohesion).filter((x) => x !== null);
    const pubMethods = vals.reduce((acc, c) => acc + c.methods.filter((m) => !m.startsWith('_')).length, 0);
    const comp = {
        coupling: cboAvg,
        cohesion: cohs.length ? cohs.reduce((a, b) => a + b, 0) / cohs.length : 0.0,
        messaging: pubMethods / vals.length,
        design_size: vals.length
    };
    const rel = (k) => {
        const b = base ? base[k] : undefined;
        if (!base || b === undefined || b === null) return comp[k];
        return b ? comp[k] / b : (comp[k] === 0 ? 1.0 : comp[k]);
    };
    const idx = -0.25 * rel('coupling') + 0.25 * rel('cohesion') + 0.5 * rel('messaging') + 0.5 * rel('design_size');
    return { idx, comp };
}

function maintainabilityIndex(stats, ccSum) {
    if (!stats || stats.sloc <= 0 || stats.volume <= 0) {
        return stats && stats.sloc > 0 ? 100.0 : null;
    }
    // Microsoft Visual Studio Maintainability Index (0-100, without comment-weight penalty)
    const raw = 171 - 5.2 * Math.log(stats.volume) - 0.23 * ccSum - 16.2 * Math.log(stats.sloc);
    return Math.max(0.0, Math.min(100.0, (raw * 100) / 171));
}

function fileMaintainabilityIndex(fi) {
    if (!fi) return null;
    const fnMis = [];
    if (Array.isArray(fi.funcs) && fi.funcs.length > 0) {
        for (const fn of fi.funcs) {
            if (fn.stats && fn.stats.sloc > 0) {
                const v = maintainabilityIndex(fn.stats, fn.cc);
                if (v !== null) fnMis.push(v);
            }
        }
    }
    if (fnMis.length > 0) {
        return fnMis.reduce((acc, v) => acc + v, 0) / fnMis.length;
    }
    return maintainabilityIndex(fi.stats, 0);
}

function codeDuplication(infos, opts = {}) {
    const W = opts.minTokens || 50;
    const MIN_LINES = opts.minLines || 6;
    const totalSloc = infos.reduce((acc, fi) => acc + (fi.stats ? fi.stats.sloc : 0), 0);
    if (totalSloc <= 0) {
        return { pct: null, duplicatedLines: 0, totalSloc: 0, blocks: [] };
    }

    const M1 = 67108859;
    const M2 = 67108879;
    const B1 = 257;
    const B2 = 263;

    let pow1 = 1;
    let pow2 = 1;
    for (let k = 0; k < W - 1; k++) {
        pow1 = (pow1 * B1) % M1;
        pow2 = (pow2 * B2) % M2;
    }

    const byGroup = new Map();
    for (const fi of infos) {
        if (!fi.tokens || fi.tokens.length < W) continue;
        const g = groupOf(fi.lang);
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(fi);
    }

    const dupRowsByFile = new Map();
    const markRows = (rel, tokens, startIdx, len) => {
        let s = dupRowsByFile.get(rel);
        if (!s) { s = new Set(); dupRowsByFile.set(rel, s); }
        for (let k = startIdx; k < startIdx + len; k++) s.add(tokens[k].row);
    };

    const blocks = [];
    const seenBlocks = new Set();

    for (const groupFiles of byGroup.values()) {
        const tokToId = new Map();
        let nextId = 1;
        const fileIds = [];
        const buckets = new Map();

        for (let f = 0; f < groupFiles.length; f++) {
            const toks = groupFiles[f].tokens;
            const ids = new Int32Array(toks.length);
            for (let i = 0; i < toks.length; i++) {
                let id = tokToId.get(toks[i].tok);
                if (id === undefined) {
                    id = nextId++;
                    tokToId.set(toks[i].tok, id);
                }
                ids[i] = id;
            }
            fileIds.push(ids);

            let h1 = 0;
            let h2 = 0;
            for (let i = 0; i < W; i++) {
                h1 = (h1 * B1 + ids[i]) % M1;
                h2 = (h2 * B2 + ids[i]) % M2;
            }
            const addOcc = (idx, key) => {
                let arr = buckets.get(key);
                if (!arr) { arr = []; buckets.set(key, arr); }
                arr.push({ f, i: idx });
            };
            addOcc(0, h1 * M2 + h2);

            for (let i = 1; i <= ids.length - W; i++) {
                h1 = ((h1 - (ids[i - 1] * pow1) % M1 + M1) * B1 + ids[i + W - 1]) % M1;
                h2 = ((h2 - (ids[i - 1] * pow2) % M2 + M2) * B2 + ids[i + W - 1]) % M2;
                addOcc(i, h1 * M2 + h2);
            }
        }

        for (const occ of buckets.values()) {
            if (occ.length < 2) continue;
            const pairCap = occ.length > 20 ? 1 : occ.length;
            for (let aIdx = 0; aIdx < pairCap; aIdx++) {
                const a = occ[aIdx];
                const idsA = fileIds[a.f];
                const toksA = groupFiles[a.f].tokens;
                for (let bIdx = aIdx + 1; bIdx < occ.length; bIdx++) {
                    const b = occ[bIdx];
                    if (a.f === b.f && Math.abs(a.i - b.i) < W) continue;
                    const idsB = fileIds[b.f];
                    const toksB = groupFiles[b.f].tokens;

                    // Left-maximality: only extend from the start of a maximal clone
                    if (a.i > 0 && b.i > 0 && idsA[a.i - 1] === idsB[b.i - 1]) continue;

                    // Verify exact W-token match
                    let match = true;
                    for (let k = 0; k < W; k++) {
                        if (idsA[a.i + k] !== idsB[b.i + k]) { match = false; break; }
                    }
                    if (!match) continue;

                    // Extend right maximally
                    let len = W;
                    const maxLen = a.f === b.f ? Math.min(b.i - a.i, idsB.length - b.i) : Math.min(idsA.length - a.i, idsB.length - b.i);
                    while (len < maxLen && idsA[a.i + len] === idsB[b.i + len]) {
                        len++;
                    }
                    if (len < W) continue;

                    const startA = toksA[a.i].row;
                    const endA = toksA[a.i + len - 1].row;
                    const startB = toksB[b.i].row;
                    const endB = toksB[b.i + len - 1].row;
                    const linesA = endA - startA + 1;
                    const linesB = endB - startB + 1;
                    if (Math.min(linesA, linesB) < MIN_LINES) continue;

                    const fileA = groupFiles[a.f].rel;
                    const fileB = groupFiles[b.f].rel;
                    markRows(fileA, toksA, a.i, len);
                    markRows(fileB, toksB, b.i, len);

                    const bKey = `${fileA}:${startA}-${endA}|${fileB}:${startB}-${endB}`;
                    if (!seenBlocks.has(bKey)) {
                        seenBlocks.add(bKey);
                        blocks.push({
                            lines: Math.max(linesA, linesB),
                            tokens: len,
                            fileA, startA, endA,
                            fileB, startB, endB
                        });
                    }
                }
            }
        }
    }

    let duplicatedLines = 0;
    for (const s of dupRowsByFile.values()) duplicatedLines += s.size;
    const pct = Math.min(100.0, (duplicatedLines / totalSloc) * 100.0);
    blocks.sort((x, y) => y.lines - x.lines || y.tokens - x.tokens);

    return { pct, duplicatedLines, totalSloc, blocks };
}

module.exports = {
    IGNORED_BASES,
    ancestors,
    cboMap,
    couplingMetrics,
    lcom,
    cohesion,
    ditMap,
    nocMap,
    polymorphismFactor,
    reuseIndex,
    maintainabilityIndex,
    fileMaintainabilityIndex,
    codeDuplication
};