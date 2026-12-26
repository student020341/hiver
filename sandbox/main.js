// Sandbox launcher and scenario shell routed by ?scenario=<group>/<name> for static-host compatibility.

const REGISTRY_URL = './scenarios/index.json';
const SCENARIO_ID_RE = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i;

const el = {
  runnerNav: document.getElementById('runner-nav'),
  scenarioId: document.getElementById('scenario-id'),
  btnReload: document.getElementById('btn-reload'),
  launcherView: document.getElementById('launcher-view'),
  scenarioGroups: document.getElementById('scenario-groups'),
  launcherError: document.getElementById('launcher-error'),
  runnerView: document.getElementById('runner-view'),
  scenarioTitle: document.getElementById('scenario-title'),
  scenarioDesc: document.getElementById('scenario-desc'),
  scenarioBadge: document.getElementById('scenario-badge'),
  runnerError: document.getElementById('runner-error'),
  scenarioJson: document.getElementById('scenario-json'),
};

// Display an error message inside the specified banner element.
function showError(target, msg) {
  target.textContent = msg;
  target.classList.remove('hidden');
}

// Group registry entries by their leading folder segment (or "general" if ungrouped).
function groupScenarios(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const slash = entry.id.indexOf('/');
    const group = slash >= 0 ? entry.id.slice(0, slash) : 'general';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(entry);
  }
  return groups;
}

// Render the categorized scenario cards on the launcher page.
async function renderLauncher() {
  el.launcherView.classList.remove('hidden');
  el.runnerView.classList.add('hidden');
  el.runnerNav.classList.add('hidden');

  let registry;
  try {
    const res = await fetch(REGISTRY_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    registry = await res.json();
  } catch (err) {
    showError(el.launcherError, `Failed to load scenario registry (${err.message}).`);
    return;
  }

  const entries = Array.isArray(registry.scenarios) ? registry.scenarios : [];
  if (entries.length === 0) {
    showError(el.launcherError, 'No scenarios listed in scenarios/index.json.');
    return;
  }

  const groups = groupScenarios(entries);
  el.scenarioGroups.innerHTML = '';

  for (const [groupName, items] of groups) {
    const section = document.createElement('section');
    const heading = document.createElement('h2');
    heading.className = 'group-title';
    heading.textContent = groupName;
    section.appendChild(heading);

    const grid = document.createElement('div');
    grid.className = 'card-grid';

    for (const item of items) {
      const card = document.createElement('a');
      card.className = 'scenario-card';
      card.href = `?scenario=${encodeURIComponent(item.id)}`;

      const top = document.createElement('div');
      top.className = 'card-top';

      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = item.title || item.id;
      top.appendChild(title);

      if (item.status) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = item.status;
        top.appendChild(badge);
      }

      const desc = document.createElement('span');
      desc.className = 'card-desc';
      desc.textContent = item.description || '';

      const idLabel = document.createElement('span');
      idLabel.className = 'mono muted';
      idLabel.textContent = item.id;

      card.append(top, desc, idLabel);
      grid.appendChild(card);
    }

    section.appendChild(grid);
    el.scenarioGroups.appendChild(section);
  }
}

// Fetch and inspect a single scenario fixture; scene mounting will plug in once core sim lands.
async function renderRunner(rawId) {
  el.launcherView.classList.add('hidden');
  el.runnerView.classList.remove('hidden');
  el.runnerNav.classList.remove('hidden');
  el.scenarioId.textContent = rawId;
  el.btnReload.onclick = () => window.location.reload();

  if (!SCENARIO_ID_RE.test(rawId)) {
    el.scenarioTitle.textContent = 'Invalid scenario ID';
    el.scenarioJson.textContent = '';
    showError(el.runnerError, `Expected <group>/<name> path segments, got "${rawId}".`);
    return;
  }

  let data;
  try {
    const res = await fetch(`./scenarios/${rawId}.json`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    el.scenarioTitle.textContent = rawId;
    el.scenarioJson.textContent = '';
    showError(el.runnerError, `Could not load ./scenarios/${rawId}.json (${err.message}).`);
    return;
  }

  el.scenarioTitle.textContent = data.title || rawId;
  el.scenarioDesc.textContent = data.description || 'Scenario shell ready for scene runner.';
  el.scenarioBadge.textContent = data.status || 'stub';
  document.title = `hiver — ${el.scenarioTitle.textContent}`;
  el.scenarioJson.textContent = JSON.stringify(data, null, 2);
}

// Dispatch between launcher view and scenario runner based on the ?scenario query param.
const params = new URLSearchParams(window.location.search);
const scenarioId = (params.get('scenario') || '').trim();
if (scenarioId) {
  renderRunner(scenarioId);
} else {
  renderLauncher();
}
