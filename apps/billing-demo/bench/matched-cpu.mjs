import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { join } from 'node:path';

const intervalUs = 500;
const clients = ['apollo', 'tandrove'];
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function sourcePath(url) {
  const path = url.replaceAll('\\', '/');
  if (path.includes('/node_modules/'))
    return path.split('/node_modules/').at(-1);
  const portable = /(?:^|\/)((?:packages|apps)\/.*)/.exec(path);
  return portable?.[1] ?? path.replace(/^(?:\.\.\/)+/, '');
}

function describeFrame(frame, sourceMap, bundleScripts) {
  const symbol = frame.functionName || '(anonymous)';
  if (!bundleScripts.has(frame.scriptId)) {
    return { file: frame.url ? sourcePath(frame.url) : symbol, symbol };
  }
  const entry = sourceMap.findEntry(frame.lineNumber, frame.columnNumber);
  if (!entry.originalSource) return { file: '(unmapped bundle)', symbol };
  return {
    file: sourcePath(entry.originalSource),
    symbol: entry.name ?? symbol,
    line: entry.originalLine + 1,
  };
}

function add(counts, key, amount = 1) {
  counts.set(key, (counts.get(key) ?? 0) + amount);
}

function analyze(profiles, sourceMap) {
  const selfFiles = new Map();
  const selfFrames = new Map();
  const stackFrames = new Map();
  let sampleCount = 0;
  for (const { nodes, samples } of profiles) {
    // V8 can omit a frame's URL while retaining the bundle's script ID.
    const bundleScripts = new Set(
      nodes
        .map((node) => node.callFrame)
        .filter(
          ({ url }) => url === 'matched.js' || url.endsWith('/matched.js'),
        )
        .map(({ scriptId }) => scriptId),
    );
    assert.ok(bundleScripts.size, 'Expected a source-mapped browser bundle');
    const parent = new Map();
    const frames = new Map();
    for (const node of nodes) {
      const { file, line, symbol } = describeFrame(
        node.callFrame,
        sourceMap,
        bundleScripts,
      );
      const label = line === undefined ? symbol : `${file}:${line} ${symbol}`;
      frames.set(node.id, { file, label });
      for (const child of node.children ?? []) parent.set(child, node.id);
    }
    const leafCounts = new Map();
    for (const id of samples) add(leafCounts, id);
    sampleCount += samples.length;
    for (const [leaf, weight] of leafCounts) {
      const { file, label } = frames.get(leaf);
      add(selfFiles, file, weight);
      add(selfFrames, label, weight);
      const seen = new Set();
      for (let id = leaf; id !== undefined; id = parent.get(id)) {
        const site = frames.get(id).label;
        if (!seen.has(site)) add(stackFrames, site, weight);
        seen.add(site);
      }
    }
  }
  const ranked = (counts) =>
    Array.from(counts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([site, samples]) => ({ site, samples }));
  return {
    sampleCount,
    selfFiles: ranked(selfFiles),
    topSelfFrames: ranked(selfFrames).slice(0, 40),
    topInclusiveFrames: ranked(stackFrames).slice(0, 60),
  };
}

/** Chromium emits one console profile per acquisition, between the browser markers. */
export async function collectColdProfiles(
  page,
  outputDir,
  mapPayload,
  warmupPairs,
) {
  const session = await page.context().newCDPSession(page);
  await session.send('Profiler.enable');
  await session.send('Profiler.setSamplingInterval', { interval: intervalUs });
  const captured = [];
  session.on('Profiler.consoleProfileFinished', ({ title, profile }) => {
    captured.push({ client: title, profile });
  });
  return {
    async finish(measuredPairs = 12) {
      // The protocol round trip drains prior events on this CDP session.
      await session.send('Profiler.disable');
      await session.detach();
      const sourceMap = new SourceMap(mapPayload);
      const directory = join(outputDir, 'cpu-raw');
      mkdirSync(directory, { recursive: true });
      const summary = {
        requestedSamplingIntervalUs: intervalUs,
        measuredPairs,
        warmupPairs,
        units:
          'Count of Chromium samples; exclusive counts sum to the sample total. Inclusive counts overlap. Includes idle, GC and unmapped frames.',
        profiles: [],
        clients: {},
      };
      assert.equal(captured.length, 2 * (measuredPairs + warmupPairs));
      for (const client of clients) {
        const all = captured.filter((capture) => capture.client === client);
        assert.equal(all.length, measuredPairs + warmupPairs);
        const measured = all
          .slice(warmupPairs)
          .map((capture) => capture.profile);
        for (const [i, profile] of measured.entries()) {
          assert.ok(profile.samples.length > 0);
          const name = `${client}-${i + 1}.cpuprofile`;
          const json = JSON.stringify(profile);
          writeFileSync(join(directory, name), json);
          summary.profiles.push({
            name,
            sha256: sha256(json),
            samples: profile.samples.length,
          });
        }
        summary.clients[client] = analyze(measured, sourceMap);
      }
      const map = JSON.stringify(mapPayload);
      writeFileSync(join(directory, 'matched.js.map'), map);
      summary.sourceMapSha256 = sha256(map);
      writeFileSync(
        join(outputDir, 'cpu-summary.json'),
        JSON.stringify(summary, null, 2) + '\n',
      );
      return summary;
    },
  };
}
