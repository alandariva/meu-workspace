'use strict';

const defaultPersonas = require('./default-personas.json');

const text = (value) => typeof value === 'string' ? value.trim() : '';
// Said of every target answered by the manual agent, so whoever delegates writes for it.
const MANUAL_NOTE = 'Answered by the user, who relays it to someone or something without access to this project: make the task self-contained and include what it needs.';
const ids = (values) => Array.isArray(values) ? [...new Set(values.map(text).filter(Boolean))] : [];

function cleanSelection(value) {
  return {
    personas: value?.personas === 'all' ? 'all' : ids(value?.personas),
    agents: ids(value?.agents),
  };
}

function configuredTargets(settings, parent, direct) {
  const selection = cleanSelection(parent.delegationTargets);
  const targets = new Map();
  const profiles = new Map();
  for (const profile of Array.isArray(settings.sessionProfiles) ? settings.sessionProfiles : []) {
    if (!text(profile?.id) || !text(profile.name)) continue;
    if (!['claude', 'codex', 'gemini', 'api'].includes(profile.provider)) continue;
    const target = profile.provider === 'api' ? `api:${text(profile.agentId)}` : profile.provider;
    if (target === 'api:') continue;
    const key = `profile:${profile.id}`;
    profiles.set(key, { name: profile.name, target, model: text(profile.model), effort: text(profile.effort), toolMode: profile.toolMode, readOnly: profile.permissionMode === 'plan', available: direct.includes(target) });
  }
  for (const key of direct) {
    if (key === 'api' || !selection.agents.includes(key)) continue;
    targets.set(key, key === 'manual' ? { target: key, available: true, name: 'Manual', description: MANUAL_NOTE } : { target: key, available: true });
  }
  for (const [key, profile] of profiles) {
    if (selection.agents.includes(key)) targets.set(key, profile);
  }
  const personas = Array.isArray(settings.agentPersonas) ? settings.agentPersonas : defaultPersonas;
  for (const persona of personas) {
    if (!text(persona?.id) || !text(persona.name)) continue;
    if (selection.personas !== 'all' && !selection.personas.includes(persona.id)) continue;
    const source = text(persona.target);
    const profile = profiles.get(source);
    const target = source === 'parent'
      ? (parent.provider === 'api' ? `api:${parent.agentId}` : parent.provider)
      : source;
    const resolved = profile?.target || target;
    targets.set(`persona:${persona.id}`, {
      ...profile, name: persona.name, instructions: text(persona.instructions),
      description: [text(persona.description), resolved === 'manual' ? MANUAL_NOTE : ''].filter(Boolean).join(' '),
      target: resolved,
      model: profile ? profile.model : text(persona.model),
      effort: profile ? profile.effort : text(persona.effort),
      readOnly: !!profile?.readOnly || persona.readOnly === true,
      available: profile ? profile.available : direct.includes(target) && target !== 'api',
    });
  }
  return targets;
}

module.exports = { cleanSelection, configuredTargets };
