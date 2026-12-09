'use strict';
// Tool Execution Mode: one vocabulary over each CLI's own mechanism for running tools
// directly or from a programmatic (JavaScript) runtime.
//
//   auto       nothing is forced: the CLI and the selected model decide
//   direct     the model calls tools directly, no JavaScript runtime in between
//   hybrid     direct calls and a programmatic runtime side by side
//   code_only  eligible tools are only reachable from the programmatic runtime
//
// The modes are NOT equivalent across providers, and each adapter only offers what its CLI
// version and model support (see codex.js and claude.js for what was verified, and how).
// Every session reports the REQUESTED mode and the EFFECTIVE one, observed from the CLI's own
// output; nothing here is simulated.
//
// State reported to the renderer (event `toolmode`):
//   { provider, requested, supported: [{ id, note? }], predicted, effective, effectiveSource,
//     overriddenBy: 'model' | 'cli' | 'session' | null, notes: [text], locked: text | null,
//     grouping: 'live' | 'exact' | 'unavailable', groupingNote, mechanism, cliVersion }

const { MODES, LABELS, isMode, label } = require('./modes');
const { checkVersion } = require('../validated-versions');

const adapters = {
  codex: require('./codex'),
  claude: require('./claude'),
  // API sessions run their loop in this app, so their modes are implemented here, not by a CLI.
  api: require('./api'),
};

/** The adapter of a provider, or null when the provider has no tool execution modes. */
function adapterFor(provider) {
  return adapters[provider] || null;
}

/**
 * Builds the reported state. `facts` is what the adapter knows right now: requested mode,
 * model, supported list, prediction, observation.
 */
function state(provider, facts) {
  const requested = isMode(facts.requested) ? facts.requested : 'auto';
  const supported = facts.supported || [{ id: 'auto' }];
  const notes = [...(facts.notes || [])];
  const effective = facts.effective || null;
  let overriddenBy = facts.overriddenBy || null;
  const target = requested === 'auto' ? null : requested;
  if (!supported.some((s) => s.id === requested)) {
    notes.unshift(`O modo pedido (${label(requested)}) não é suportado com ${facts.modelLabel || 'este modelo'}; vale o comportamento ${effective ? `observado (${label(effective)})` : 'padrão do agente'}.`);
    overriddenBy = overriddenBy || 'model';
  } else if (target && effective && effective !== target && !overriddenBy) {
    overriddenBy = 'cli';
    const who = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : 'loop do app';
    notes.unshift(`Pedido: ${label(target)}; o ${who} executou em ${label(effective)}.`);
  }
  // Every behaviour above was observed on one CLI version (src/main/validated-versions.js).
  const validation = facts.cliVersion ? checkVersion(provider, facts.cliVersion) : null;
  if (validation && validation.status !== 'validated') notes.push(validation.message);
  return {
    provider, requested, supported, validation,
    predicted: facts.predicted || null, predictedReason: facts.predictedReason || null,
    effective, effectiveSource: facts.effectiveSource || null,
    overriddenBy, notes, locked: facts.locked || null,
    grouping: facts.grouping || 'unavailable', groupingNote: facts.groupingNote || null,
    mechanism: facts.mechanism || null, cliVersion: facts.cliVersion || null,
    model: facts.model || null,
  };
}

module.exports = { MODES, LABELS, isMode, label, adapterFor, state };
