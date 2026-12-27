#!/usr/bin/env node
// Scan sandbox/scenarios/**/*.json (excluding index.json) and rebuild sandbox/scenarios/index.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCENARIOS_DIR = path.join(ROOT, 'sandbox', 'scenarios');
const INDEX_PATH = path.join(SCENARIOS_DIR, 'index.json');

// Recursively collect every .json file path under dir, skipping index.json at the root.
function collectScenarioFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectScenarioFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.json') && full !== INDEX_PATH) {
      out.push(full);
    }
  }
  return out;
}

// Convert an absolute scenario path to its forward-slash ID without the .json extension.
function toScenarioId(filePath) {
  return path.relative(SCENARIOS_DIR, filePath).split(path.sep).join('/').replace(/\.json$/, '');
}

const files = collectScenarioFiles(SCENARIOS_DIR).sort();
const scenarios = files.map((filePath) => {
  const id = toScenarioId(filePath);
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    id,
    title: data.title || id,
    status: data.status || 'stub',
    tier: data.tier || 'dev',
    description: data.description || '',
  };
});

fs.writeFileSync(INDEX_PATH, `${JSON.stringify({ scenarios }, null, 2)}\n`, 'utf8');
console.log(`Wrote ${scenarios.length} scenario(s) to ${path.relative(ROOT, INDEX_PATH)}`);
