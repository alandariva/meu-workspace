'use strict';
// API adapter for the Tool Execution Modes (see index.js). API sessions run on pi
// (providers/api), whose codemode extension (@earendil-works/pi-codemode) is the Code Mode here:
// the model writes JavaScript that runs in a QuickJS sandbox and reaches the other tools as
// tools.<name>(args); only the script's output goes back to the model.
//
//   direct     codemode off: every tool is called directly (the default)
//   hybrid     codemode on ("codemode.mode": "on"): direct tools and scripts side by side
//   code_only  codemode only ("codemode.mode": "only"): the built-in and extension tools are
//              hidden from the model and reached through scripts
//
// The app chooses the active tools when it starts the pi process, so the effective mode is known
// exactly; changing it restarts the process (the conversation resumes). Nothing is refused by
// model: small or local models write JavaScript less reliably — hence opt-in, never the default.

const { label } = require('./modes');

const MECHANISM = 'pi: extensão codemode (@earendil-works/pi-codemode, sandbox QuickJS) ativada pelo app ao iniciar o processo';

function capabilities(model, requested) {
  const modelLabel = model || 'o modelo padrão do agente';
  const notes = ['Os scripts chamam as mesmas ferramentas (read, bash, edit, write, grep, find, ls e as MCP do app) e passam pelas mesmas permissões; cada chamada aparece como filha do script.'];
  if (requested === 'code_only') notes.push('Em "Somente Code Mode" o modelo só vê o codemode: as outras ferramentas ficam acessíveis apenas pelos scripts. Modelos pequenos/locais escrevem JavaScript com menos confiabilidade: prefira Híbrido nesses casos.');
  else if (requested === 'hybrid') notes.push('Híbrido: o modelo chama as ferramentas direto ou por scripts, como couber.');
  return {
    modelLabel,
    supported: [
      { id: 'auto', note: 'sem codemode: chamadas diretas (padrão)' },
      { id: 'direct' },
      { id: 'hybrid', note: 'codemode ao lado das chamadas diretas' },
      { id: 'code_only', note: 'ferramentas só pelo codemode' },
    ],
    predicted: requested === 'hybrid' || requested === 'code_only' ? requested : 'direct',
    predictedReason: requested === 'hybrid' || requested === 'code_only'
      ? `Pedido (${label(requested)}): o app inicia o pi com o codemode exatamente como pedido.`
      : 'Sem pedido explícito, a sessão fica em chamadas diretas (o codemode é opt-in por sessão).',
    notes,
    overriddenBy: null,
  };
}

/** The effective mode for a requested one ('auto' never turns codemode on). */
function effectiveFor(requested) {
  return requested === 'hybrid' || requested === 'code_only' ? requested : 'direct';
}

module.exports = { MECHANISM, capabilities, effectiveFor };
