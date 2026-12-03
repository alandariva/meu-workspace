'use strict';
// The four Tool Execution Modes (see index.js). Shared by the adapters.
const MODES = ['auto', 'direct', 'hybrid', 'code_only'];
const LABELS = { auto: 'Automático', direct: 'Direto', hybrid: 'Code Mode (híbrido)', code_only: 'Somente Code Mode' };
const isMode = (m) => MODES.includes(m);
const label = (m) => LABELS[m] || m || '—';
module.exports = { MODES, LABELS, isMode, label };
