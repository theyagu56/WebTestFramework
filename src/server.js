const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const { runTest, resolveUserFix, setAbortFlag } = require('./test-runner');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ─── Directory Layout ────────────────────────────────────────────────────────
// src/server.js  →  ROOT = project root (one level up)
const ROOT_DIR      = path.join(__dirname, '..');
const DATA_DIR      = path.join(ROOT_DIR, 'data');
const PUBLIC_DIR    = path.join(ROOT_DIR, 'public');
const REPORTS_DIR   = path.join(ROOT_DIR, 'reports');

const TESTS_FILE    = path.join(DATA_DIR, 'tests.json');
const CONFIG_FILE   = path.join(DATA_DIR, 'config.json');
const SNIPPETS_FILE = path.join(DATA_DIR, 'snippets.json');

// Ensure runtime directories exist on first launch
[DATA_DIR, REPORTS_DIR, path.join(REPORTS_DIR, 'screenshots')].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

// ─── Helpers ────────────────────────────────────────────────────────────────

function loadTests() {
  if (!fs.existsSync(TESTS_FILE)) fs.writeFileSync(TESTS_FILE, '[]');
  return JSON.parse(fs.readFileSync(TESTS_FILE, 'utf8'));
}

function saveTests(tests) {
  fs.writeFileSync(TESTS_FILE, JSON.stringify(tests, null, 2));
}

function loadSnippets() {
  if (!fs.existsSync(SNIPPETS_FILE)) fs.writeFileSync(SNIPPETS_FILE, '[]');
  return JSON.parse(fs.readFileSync(SNIPPETS_FILE, 'utf8'));
}

function saveSnippets(snippets) {
  fs.writeFileSync(SNIPPETS_FILE, JSON.stringify(snippets, null, 2));
}

function loadConfig() {
  const defaults = {
    baseUrl: 'http://localhost:3000',
    globalSetup: [],
    environment: [
      { key: 'email',    value: '', description: 'Login email address', enabled: true,  secret: false },
      { key: 'password', value: '', description: 'Login password',       enabled: true,  secret: true  },
      { key: 'baseUrl',  value: '', description: 'Override base URL',    enabled: false, secret: false },
    ],
  };
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaults, null, 2));
    return defaults;
  }
  const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  return { ...defaults, ...saved, environment: saved.environment || defaults.environment };
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function updateTestStatus(id, patch) {
  const tests = loadTests();
  const idx = tests.findIndex(t => t.id === id);
  if (idx !== -1) { tests[idx] = { ...tests[idx], ...patch }; saveTests(tests); }
}

// ─── Test CRUD ───────────────────────────────────────────────────────────────

app.get('/api/tests', (req, res) => res.json(loadTests()));

app.post('/api/tests', (req, res) => {
  const tests = loadTests();
  const cfg = loadConfig();
  const test = {
    id: Date.now().toString(),
    name: req.body.name || 'Untitled Test',
    description: req.body.description || '',
    baseUrl: req.body.baseUrl || cfg.baseUrl,
    useGlobalSetup: req.body.useGlobalSetup !== false,
    steps: req.body.steps || [],
    tags: req.body.tags || [],
    status: 'pending',
    lastRun: null,
    lastResult: null,
    createdAt: new Date().toISOString()
  };
  tests.push(test);
  saveTests(tests);
  res.json(test);
});

app.put('/api/tests/:id', (req, res) => {
  const tests = loadTests();
  const idx = tests.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  tests[idx] = { ...tests[idx], ...req.body, id: req.params.id };
  saveTests(tests);
  res.json(tests[idx]);
});

app.delete('/api/tests/:id', (req, res) => {
  const tests = loadTests().filter(t => t.id !== req.params.id);
  saveTests(tests);
  res.json({ success: true });
});

// ─── Config ──────────────────────────────────────────────────────────────────

app.get('/api/config', (req, res) => res.json(loadConfig()));

app.put('/api/config', (req, res) => {
  saveConfig(req.body);
  res.json(req.body);
});

// ─── Test Execution ──────────────────────────────────────────────────────────

app.post('/api/tests/:id/run', async (req, res) => {
  const test = loadTests().find(t => t.id === req.params.id);
  if (!test) return res.status(404).json({ error: 'Not found' });
  const cfg = loadConfig();
  res.json({ message: 'Test started', testId: test.id });

  updateTestStatus(test.id, { status: 'running' });
  try {
    await runTest(test, cfg, io, (result) => {
      updateTestStatus(test.id, {
        status: result.passed ? 'passed' : 'failed',
        lastRun: new Date().toISOString(),
        lastResult: result
      });
    });
  } catch (err) {
    updateTestStatus(test.id, { status: 'failed' });
    io.emit('test-error', { testId: test.id, error: err.message });
  }
});

app.post('/api/run-all', async (req, res) => {
  const tests = loadTests();
  const cfg = loadConfig();
  res.json({ message: 'Running all tests', count: tests.length });

  for (const test of tests) {
    updateTestStatus(test.id, { status: 'running' });
    try {
      await runTest(test, cfg, io, (result) => {
        updateTestStatus(test.id, {
          status: result.passed ? 'passed' : 'failed',
          lastRun: new Date().toISOString(),
          lastResult: result
        });
      });
    } catch (err) {
      updateTestStatus(test.id, { status: 'failed' });
      io.emit('test-error', { testId: test.id, error: err.message });
    }
  }
  io.emit('all-tests-complete', { tests: loadTests() });
});

// ─── Test Data Template ───────────────────────────────────────────────────────

// Download the default Excel template
app.get('/api/test-data-template', (req, res) => {
  const file = path.join(PUBLIC_DIR, 'test-data-template.xlsx');
  res.download(file, 'test-data-template.xlsx');
});

// Regenerate the template with custom column headers
// POST { columns: ['Store','Currency','Location'] }
app.post('/api/test-data-template/generate', (req, res) => {
  const XLSX = require('xlsx');
  const cols = (req.body.columns || ['Column1', 'Column2']).filter(Boolean);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    cols,
    cols.map(() => ''),
    cols.map(() => ''),
  ]);
  ws['!cols'] = cols.map(() => ({ wch: 20 }));
  XLSX.utils.book_append_sheet(wb, ws, 'Test Data');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="test-data-template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ─── Snippets ────────────────────────────────────────────────────────────────

app.get('/api/snippets', (req, res) => res.json(loadSnippets()));

app.post('/api/snippets', (req, res) => {
  const snippets = loadSnippets();
  const snippet = {
    id: 'snippet-' + Date.now(),
    name: req.body.name || 'Untitled',
    description: req.body.description || '',
    steps: req.body.steps || [],
    createdAt: new Date().toISOString(),
  };
  snippets.push(snippet);
  saveSnippets(snippets);
  res.json(snippet);
});

app.put('/api/snippets/:id', (req, res) => {
  const snippets = loadSnippets();
  const idx = snippets.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  snippets[idx] = { ...snippets[idx], ...req.body, id: req.params.id };
  saveSnippets(snippets);
  res.json(snippets[idx]);
});

app.delete('/api/snippets/:id', (req, res) => {
  const snippets = loadSnippets().filter(s => s.id !== req.params.id);
  saveSnippets(snippets);
  res.json({ success: true });
});

// ─── Abort ───────────────────────────────────────────────────────────────────

app.post('/api/tests/:id/abort', (req, res) => {
  setAbortFlag(req.params.id);
  res.json({ success: true });
});

// Abort all currently running tests
app.post('/api/abort-all', (req, res) => {
  const tests = loadTests();
  tests.filter(t => t.status === 'running').forEach(t => setAbortFlag(t.id));
  res.json({ success: true });
});

// ─── Reports ─────────────────────────────────────────────────────────────────

app.get('/api/reports', (req, res) => {
  const dir = REPORTS_DIR;
  if (!fs.existsSync(dir)) return res.json([]);
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const reports = files
    .map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => new Date(b.endTime || 0) - new Date(a.endTime || 0))
    .slice(0, 50);
  res.json(reports);
});

// ─── Socket ──────────────────────────────────────────────────────────────────

io.on('connection', socket => {
  console.log('  Dashboard connected');
  socket.emit('connected', { message: 'Test framework ready' });

  // User responded to an AI diagnostic question — resolve the paused test
  socket.on('user-fix-response', ({ testId, action, fixedSteps }) => {
    resolveUserFix(testId, { action, fixedSteps });
  });

  socket.on('disconnect', () => console.log('  Dashboard disconnected'));
});

// ─── Start ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || '0.0.0.0';  // 0.0.0.0 = listen on all interfaces (LAN access)
server.listen(PORT, HOST, () => {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  const ips = Object.values(nets).flat().filter(n => n.family === 'IPv4' && !n.internal).map(n => n.address);
  const lanUrl = ips.length ? `http://${ips[0]}:${PORT}` : `http://<your-ip>:${PORT}`;
  console.log('\n╔════════════════════════════════════════╗');
  console.log('║   🧪 Web Test Automation Framework     ║');
  console.log('╠════════════════════════════════════════╣');
  console.log(`║   Local:  http://localhost:${PORT}          ║`);
  console.log(`║   LAN:    ${lanUrl.padEnd(36)}║`);
  console.log('╚════════════════════════════════════════╝\n');
});
