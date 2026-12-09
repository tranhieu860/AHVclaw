// Synthetic catalog for the offline CLI tests.
export const standardCatalog = {
  models: {
    'fixture-default': { displayName: 'Fixture Default' },
    'fixture-grouped': {},
    'fixture-unlisted': {
      model: 'MODEL_FIXTURE_UNLISTED',
      apiProvider: 'API_PROVIDER_FIXTURE',
      supportsThinking: true,
    },
    'tab_fixture-completion': {},
    'chat_fixture-inline': {},
    'fixture-image': { outputModalities: ['IMAGE'] },
    'fixture-audio': { outputModalities: ['AUDIO'] },
  },
  defaultAgentModelId: 'fixture-default',
  agentModelSorts: [{ groups: [{ modelIds: ['models/fixture-grouped'] }] }],
  imageGenerationModelIds: ['models/fixture-image'],
  audioTranscriptionModelIds: ['fixture-audio'],
  commandModelIds: ['fixture-unlisted'],
}
