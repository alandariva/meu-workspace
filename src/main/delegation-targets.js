'use strict';

const defaultPersonas = require('./default-personas.json');

const text = (value) => typeof value === 'string' ? value.trim() : '';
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
    if (key !== 'api' && selection.agents.includes(key)) targets.set(key, { target: key, available: true });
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
    targets.set(`persona:${persona.id}`, {
      ...profile, name: persona.name, description: text(persona.description), instructions: text(persona.instructions),
      target: profile?.target || target,
      model: profile ? profile.model : text(persona.model),
      effort: profile ? profile.effort : text(persona.effort),
      readOnly: !!profile?.readOnly || persona.readOnly === true,
      available: profile ? profile.available : direct.includes(target) && target !== 'api',
    });
  }
  return targets;
}

module.exports = { cleanSelection, configuredTargets };
