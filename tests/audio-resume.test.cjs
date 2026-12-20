const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function api({ cached = false, remote = false } = {}) {
  const source = fs.readFileSync(require.resolve('../reader-voice.js'), 'utf8');
  const helpers=source.slice(source.indexOf('  function archiveVoiceCandidates('),source.indexOf('  /**\n   * Synthesizes a 2–5 minute'));
  const methods = source.slice(source.indexOf('    async *editionSources('), source.indexOf('    get archive()'));
  const requests = [], syntheses = [], reflections = [];
  const context = {
    crypto: webcrypto, TextEncoder, DOMException,
    buildActiveBookChapters: () => ({ chapters: [{ id: 'one', index: 0, title: 'الأول', reader: { id: 'voice' }, parts: [{ id: 'p1', text: 'نص' }] }] }),
    generateChapterReflection: async (_chapter, _mode, options) => { reflections.push(options); return null; },
    Core: {
      cleanReplyForSpeech: text => text,
      CHIRP3_VOICES: [{ id: 'voice' }], LIMITS: { TTS_SINGLE_REQUEST_MAX_CHARS: 100 },
      splitForSingleTtsRequest: text => [text], makeAudioCacheKey: () => 'cached',
    },
    settings: { proxyUrl: 'https://storage.test', speakingRate: 1 },
    cachedAudioKeys: new Set(cached ? ['cached'] : []),
    fetch: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ available: true, cached: JSON.parse(options.body).hashes.map(()=>remote) }) }; },
    synthesizeSelectedEngine: async (...args) => { syntheses.push(args); return { blob: 'audio' }; },
  };
  return { voice: vm.runInNewContext(helpers+`({${methods}})`, context), requests, syntheses, reflections };
}

test('inspection reports chapter and paragraph, without generating a missing discussion', async () => {
  const { voice, reflections } = api();
  const sources = [];
  for await (const source of voice.editionSources({ cacheOnly: true, inspect: true })) sources.push(source);
  assert.equal(sources[0].chapterNumber, 1);
  assert.equal(sources[0].paragraphNumber, 1);
  assert.equal(sources[1].missing, true);
  assert.equal(sources[1].kind, 'نقاش');
  assert.equal(reflections[0].cacheOnly, true);
});

test('availability probes use local storage or remote status without synthesis', async () => {
  for (const options of [{ cached: true }, { remote: true }]) {
    const { voice, requests, syntheses } = api(options);
    await voice.synthesizeEditionSource({ text: 'نص', voice: 'voice' }, { cacheOnly: true, probeOnly: true });
    assert.equal(syntheses.length, 0);
    assert.equal(requests.length, options.cached ? 0 : 1);
    if (requests.length) assert.match(requests[0].url, /audio-cache-status$/);
  }
});

test('missing audio returns 404 without asking a synthesis provider', async () => {
  const { voice, syntheses } = api();
  await assert.rejects(voice.synthesizeEditionSource({ text: 'نص', voice: 'voice' }, { cacheOnly: true, probeOnly: true }), error => error.status === 404);
  assert.equal(syntheses.length, 0);
});
