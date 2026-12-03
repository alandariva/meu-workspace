'use strict';
// Per-session metrics of the Tool Execution Modes, built from the normalized event stream and
// kept in the session metadata (meta.toolModeStats[effectiveMode]), so sessions can be compared
// without loading transcripts. Only what the CLIs report is counted:
//
//   turns, durationMs           turn.end
//   requests                    usage scope 'request' (one per model request, subagents included)
//   inputNew / cacheRead / cacheWrite / output / reasoning
//                               Claude: the turn's usage (result); Codex: sum of its requests
//   direct / programmatic       top-level tool calls / calls made by a program (parent is a
//                               'program' part); subagent activity is not counted
//   programs, programMs         programmatic executions and their duration (Claude: exact count
//                               from the transcript; `programsLive` holds the ones not linked yet)
//   quota[windowId]             percentage points the subscription window grew while a turn of
//                               this session ran (or right after). Account-wide numbers: other
//                               sessions or clients using the same account at the same time are
//                               counted too.
//
// Turns whose effective mode is not known yet go under 'unknown'.

const QUOTA_GRACE_MS = 20000;

const emptyBucket = () => ({
  turns: 0, durationMs: 0, requests: 0, inputNew: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
  direct: 0, programmatic: 0, programs: 0, programsLive: 0, programMs: 0, quota: {},
});

function createTracker() {
  // turn: the running turn's numbers; pending: a finished turn whose effective mode is not
  // known yet (committed when it is, or as 'unknown' when the next turn starts).
  return { seen: new Set(), programs: new Set(), turn: null, pending: null, lastMode: null, turnEndedAt: 0, limits: new Map() };
}

function bucket(meta, mode) {
  meta.toolModeStats = meta.toolModeStats || {};
  const b = meta.toolModeStats[mode] || (meta.toolModeStats[mode] = emptyBucket());
  for (const [k, v] of Object.entries(emptyBucket())) if (b[k] === undefined) b[k] = v;
  return b;
}

function merge(into, from) {
  for (const [k, v] of Object.entries(from)) {
    if (k === 'quota') for (const [w, pp] of Object.entries(v)) into.quota[w] = Math.round(((into.quota[w] || 0) + pp) * 100) / 100;
    else into[k] += v;
  }
}

function commit(tr, meta, b, mode) {
  merge(bucket(meta, mode), b);
  tr.lastMode = mode;
}

/** Where an event's numbers go: the running turn, the turn waiting for its mode, or the last one. */
function target(tr, meta) {
  if (tr.turn) return tr.turn;
  if (tr.pending) return tr.pending;
  return bucket(meta, tr.lastMode || meta.toolModeEffective || 'unknown');
}

const addUsage = (b, u) => { for (const k of ['inputNew', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) b[k] += u[k] || 0; };

/**
 * Applies one event. `adapters` map each provider's usage to the common token vocabulary
 * (tool-modes/<provider>.js). Returns true when the metadata should be written now.
 */
function apply(tr, meta, ev, adapters) {
  switch (ev.kind) {
    case 'toolmode': {
      let dirty = false;
      if (ev.requested && ev.requested !== meta.toolMode) { meta.toolMode = ev.requested; dirty = true; }
      if (ev.effective && ev.effective !== meta.toolModeEffective) { meta.toolModeEffective = ev.effective; dirty = true; }
      if (ev.effective && tr.pending) { commit(tr, meta, tr.pending, ev.effective); tr.pending = null; dirty = true; }
      return dirty;
    }
    case 'turn.start':
      if (tr.pending) { commit(tr, meta, tr.pending, 'unknown'); tr.pending = null; }
      tr.turn = emptyBucket();
      return false;
    case 'turn.end': {
      const t = tr.turn || emptyBucket();
      tr.turn = null;
      t.turns++;
      t.durationMs += ev.durationMs || 0;
      tr.turnEndedAt = ev.ts || Date.now();
      if (meta.toolModeEffective) commit(tr, meta, t, meta.toolModeEffective);
      else tr.pending = t;
      return true;
    }
    case 'usage': {
      if (ev.scope === 'request') {
        const t = target(tr, meta);
        t.requests++;
        if (meta.provider === 'codex' && adapters?.codex) addUsage(t, adapters.codex.normalizeRequestUsage(ev));
      } else if (ev.scope === 'turn' && meta.provider === 'claude' && adapters?.claude) {
        addUsage(target(tr, meta), adapters.claude.normalizeTurnUsage(ev));
      }
      return false;
    }
    case 'tool.start': {
      if (!ev.toolId || tr.seen.has(ev.toolId)) return false; // the CLIs repeat tool.start as input arrives
      tr.seen.add(ev.toolId);
      const t = target(tr, meta);
      if (ev.category === 'program') {
        tr.programs.add(ev.toolId);
        if (ev.programPending) t.programsLive++; else t.programs++;
      } else if (ev.parentToolId && tr.programs.has(ev.parentToolId)) t.programmatic++;
      else if (!ev.parentToolId) t.direct++;
      return false;
    }
    case 'tool.end':
      if (tr.programs.has(ev.toolId) && !ev.programPending && typeof ev.durationMs === 'number') target(tr, meta).programMs += ev.durationMs;
      return false;
    case 'program.link': {
      const t = target(tr, meta);
      if (ev.provisionalId && tr.programs.has(ev.provisionalId)) t.programsLive--;
      for (const p of ev.programs || []) {
        t.programs++;
        if (typeof p.durationMs === 'number') t.programMs += p.durationMs;
        tr.programs.add(p.toolId);
      }
      return true;
    }
    case 'limits': {
      const now = ev.ts || Date.now();
      const counting = !!tr.turn || now - tr.turnEndedAt < QUOTA_GRACE_MS;
      let dirty = false;
      for (const w of ev.windows || []) {
        if (typeof w.usedPercent !== 'number' || !w.id) continue;
        const prev = tr.limits.get(w.id);
        tr.limits.set(w.id, { used: w.usedPercent, resetsAt: w.resetsAt || null });
        if (!counting || !prev || (prev.resetsAt && w.resetsAt && prev.resetsAt !== w.resetsAt)) continue;
        const delta = w.usedPercent - prev.used;
        if (delta > 0) {
          const t = target(tr, meta);
          t.quota[w.id] = Math.round(((t.quota[w.id] || 0) + delta) * 100) / 100;
          dirty = true;
        }
      }
      return dirty;
    }
    default:
      return false;
  }
}

module.exports = { createTracker, apply, emptyBucket, QUOTA_GRACE_MS };
