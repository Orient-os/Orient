'use strict';

const PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'openai',
    endpoint: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5.6-sol'
  }),
  Object.freeze({
    id: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-4-hydrogen'
  }),
  Object.freeze({
    id: 'openrouter',
    endpoint: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-oss-120b'
  }),
  Object.freeze({
    id: 'groq',
    endpoint: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b'
  })
]);

function list() {
  return [...PROVIDERS];
}

function get(providerId) {
  return PROVIDERS.find(provider => provider.id === providerId) || null;
}

module.exports = Object.freeze({ list, get });
