const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// ─── Snippet Expansion ────────────────────────────────────────────────────────
// Replaces ##SnippetName lines with the stored snippet steps (supports nesting).
// Guards against infinite loops with a depth limit.

function expandSnippets(steps, depth) {
  if (depth === undefined) depth = 0;
  if (depth > 10) return steps; // prevent infinite recursion
  const snippetsPath = path.join(__dirname, '../data/snippets.json');
  let snippets = [];
  try { snippets = JSON.parse(fs.readFileSync(snippetsPath, 'utf8')); } catch { return steps; }

  const expanded = [];
  for (const step of steps) {
    const m = step.trim().match(/^##(.+)$/);
    if (m) {
      const name = m[1].trim().toLowerCase();
      const snippet = snippets.find(function(s) { return s.name.toLowerCase() === name; });
      if (snippet && Array.isArray(snippet.steps) && snippet.steps.length > 0) {
        expanded.push('// ── Snippet: ' + snippet.name + ' ──');
        // Recursively expand nested ##References inside the snippet
        expanded.push.apply(expanded, expandSnippets(snippet.steps, depth + 1));
      } else {
        expanded.push('// ⚠️ Snippet "##' + m[1].trim() + '" not found — check Snippets tab');
      }
    } else {
      expanded.push(step);
    }
  }
  return expanded;
}

// ─── Data-Driven Helpers ──────────────────────────────────────────────────────

// Parses CSV string into array of row objects: [{Store:"AMRS", Currency:"Euro"}, ...]
// First row = column headers, subsequent rows = data
function parseTestData(csvString) {
  if (!csvString || !csvString.trim()) return [];
  const lines = csvString.trim().split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map(h => h.trim());
  return lines.slice(1).map(line => {
    const values = line.split(',').map(v => v.trim());
    const row = {};
    headers.forEach((h, i) => { row[h] = values[i] !== undefined ? values[i] : ''; });
    return row;
  });
}

// Replaces {{envVar}} placeholders with config.environment values (Postman-style).
// Only substitutes variables that have enabled !== false.
function substituteEnvVars(step, environment) {
  if (!environment || !Array.isArray(environment)) return step;
  return step.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    const entry = environment.find(function(e) { return e.enabled !== false && e.key === key; });
    return entry ? entry.value : match;
  });
}

// Returns true if a step contains a secret env var reference that was substituted
// Used to decide whether to mask the resolved step in logs
function stepHasSecret(rawStep, environment) {
  if (!environment) return false;
  const refs = [...rawStep.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]);
  return refs.some(function(key) {
    const entry = environment.find(function(e) { return e.key === key; });
    return entry && entry.secret;
  });
}

// Replaces {ColumnName} placeholders in a step string with actual row values
// e.g. "Choose {Store} from Stores" + {Store:"AMRS"} → "Choose AMRS from Stores"
function substituteVars(step, dataRow) {
  if (!dataRow) return step;
  return step.replace(/\{(\w+)\}/g, (match, key) =>
    dataRow[key] !== undefined ? dataRow[key] : match
  );
}

// ─── Natural Language Step Parser ────────────────────────────────────────────
// Converts a plain-English step into a structured action object

function parseStep(rawStep) {
  const step = rawStep.trim();
  const s = step.toLowerCase();

  // ── Comment lines (// or #) — skipped silently during execution ──
  if (step.startsWith('//') || step.startsWith('#')) {
    return { action: 'comment', message: step };
  }

  // ── Navigate ──
  if (/^(navigate to|go to|open|visit)\s+/i.test(step)) {
    const url = step.replace(/^(navigate to|go to|open|visit)\s+/i, '').trim();
    return { action: 'navigate', url };
  }

  // ── Refresh / Reload ──
  if (/^(refresh|reload)(\s+page)?$/i.test(step)) return { action: 'reload' };

  // ── Go Back ──
  if (/^(go back|back|navigate back)$/i.test(step)) return { action: 'go-back' };

  // ── Wait (time) ──
  const waitTimeMatch = step.match(/^wait\s+(\d+)\s*(seconds?|ms|milliseconds?|secs?)?$/i);
  if (waitTimeMatch) {
    const unit = (waitTimeMatch[2] || 'second').toLowerCase();
    const ms = unit.startsWith('ms') || unit.startsWith('milli') ? parseInt(waitTimeMatch[1]) : parseInt(waitTimeMatch[1]) * 1000;
    return { action: 'wait', ms };
  }

  // ── Wait for element ──
  const waitForMatch = step.match(/^wait for\s+(.+)$/i);
  if (waitForMatch) return { action: 'wait-for', target: waitForMatch[1].trim() };

  // ── Repeat / Loop ──
  const repeatMatch = step.match(/^(repeat|loop)\s+(\d+)\s+times?$/i);
  if (repeatMatch) return { action: 'repeat', count: parseInt(repeatMatch[2]) };

  // ── Keyboard Key Press ──
  // Must be checked BEFORE click so "Press Enter" / "Click Enter" don't try to find an element
  const KEY_NAMES = /^(enter|return|tab|escape|esc|backspace|delete|del|space|spacebar|arrowup|arrowdown|arrowleft|arrowright|up|down|left|right|home|end|pageup|pagedown|f1|f2|f3|f4|f5|f6|f7|f8|f9|f10|f11|f12)$/i;
  const pressKeyMatch = step.match(/^press\s+(.+?)\s+key$/i);
  if (pressKeyMatch) return { action: 'key-press', key: pressKeyMatch[1].trim() };

  // "Press Enter" / "Click Enter" / "Tap Tab" when the target is a known key name
  const clickKeyMatch = step.match(/^(click|press|tap)\s+(.+)$/i);
  if (clickKeyMatch && KEY_NAMES.test(clickKeyMatch[2].trim())) {
    return { action: 'key-press', key: clickKeyMatch[2].trim() };
  }

  // ── Click if NOT contains (conditional — skips if element already has the text) ──
  // Syntax: "Click #myEl if not contains Current Value"
  const clickIfNotContainsMatch = step.match(/^(click|press|tap)\s+(.+?)\s+if\s+not\s+contains?\s+["']?(.+?)["']?$/i);
  if (clickIfNotContainsMatch) return { action: 'click-if-not-contains', target: clickIfNotContainsMatch[2].trim(), value: clickIfNotContainsMatch[3].trim() };

  // ── Click if visible (optional/conditional click — skips silently if not found) ──
  // Syntax: "Click Continue if visible"  /  "Click Accept if present"
  const clickIfMatch = step.match(/^(click|press|tap)\s+(.+?)\s+(if visible|if present|if exists?|if found)$/i);
  if (clickIfMatch) return { action: 'click-if-visible', target: clickIfMatch[2].trim() };

  // ── Click ──
  if (/^(click|press|tap)\s+/i.test(step)) {
    const target = step.replace(/^(click|press|tap)\s+/i, '').trim();
    return { action: 'click', target };
  }

  // ── Double Click ──
  const dblClickMatch = step.match(/^double[ -]?click\s+(.+)$/i);
  if (dblClickMatch) return { action: 'dblclick', target: dblClickMatch[1].trim() };

  // ── Right Click ──
  const rightClickMatch = step.match(/^right[ -]?click\s+(.+)$/i);
  if (rightClickMatch) return { action: 'rightclick', target: rightClickMatch[1].trim() };

  // ── Fill if visible: "Fill [field] with [value] if visible" ──
  // Silently skips the fill if the field is not visible (e.g. picker wasn't opened)
  const fillIfVisibleMatch = step.match(/^(fill|set|put|enter|input)\s+(.+?)\s+with\s+["']?(.+?)["']?\s+if\s+(visible|present|exists?)$/i);
  if (fillIfVisibleMatch) return { action: 'fill-if-visible', target: fillIfVisibleMatch[2].trim(), value: fillIfVisibleMatch[3].trim() };

  // ── Fill: "Fill [field] with [value]" ──
  const fillWithMatch = step.match(/^(fill|set|put|enter|input)\s+(.+?)\s+with\s+["']?(.+?)["']?$/i);
  if (fillWithMatch) return { action: 'fill', target: fillWithMatch[2].trim(), value: fillWithMatch[3].trim() };

  // ── Fill: "Type [value] in/into [field]" ──
  const typeInMatch = step.match(/^(type|enter|input)\s+["']?(.+?)["']?\s+(in|into|on)\s+(.+)$/i);
  if (typeInMatch) return { action: 'fill', value: typeInMatch[2].trim(), target: typeInMatch[4].trim() };

  // ── Clear ──
  const clearMatch = step.match(/^clear\s+(.+)$/i);
  if (clearMatch) return { action: 'clear', target: clearMatch[1].trim() };

  // ── Select dropdown (native <select>) ──
  const selectMatch = step.match(/^select\s+["']?(.+?)["']?\s+(from|in)\s+["']?(.+?)["']?$/i);
  if (selectMatch) return { action: 'select', value: selectMatch[1].trim(), target: selectMatch[3].trim() };

  // ── Choose if visible: "Choose [value] from [field] if visible" ──
  const chooseIfVisibleMatch = step.match(/^choose\s+["']?(.+?)["']?\s+(from|in)\s+["']?(.+?)["']?\s+if\s+(visible|present|exists?)$/i);
  if (chooseIfVisibleMatch) return { action: 'choose-if-visible', value: chooseIfVisibleMatch[1].trim(), target: chooseIfVisibleMatch[3].trim() };

  // ── Choose — custom dropdowns (Kendo UI, Select2, React Select, etc.) ──
  // Syntax: "Choose AMRS from Stores"  or  "Choose AMRS in Stores dropdown"
  const chooseMatch = step.match(/^choose\s+["']?(.+?)["']?\s+(from|in)\s+["']?(.+?)["']?$/i);
  if (chooseMatch) return { action: 'choose', value: chooseMatch[1].trim(), target: chooseMatch[3].trim() };

  // ── Pick — Kendo fixed-list dropdown (no typing, just open + force-click item) ──
  // Use this instead of Choose when the dropdown shows a fixed list that typing interferes with.
  // Syntax: "Pick Option A from #dropdownId"
  const pickMatch = step.match(/^pick\s+["']?(.+?)["']?\s+(from|in)\s+["']?(.+?)["']?$/i);
  if (pickMatch) return { action: 'pick', value: pickMatch[1].trim(), target: pickMatch[3].trim() };

  // ── Soft Check assertions (must be before checkbox 'check' rule) ──
  // "Check <element> contains <value>" / "Check <element> equals <value>"
  const _softContains = step.match(/^check\s+(.+?)\s+contains?\s+["']?(.+?)["']?$/i);
  if (_softContains) return { action: 'check-contains', target: _softContains[1].trim(), value: _softContains[2].trim() };

  const _softEquals = step.match(/^check\s+(.+?)\s+(equals?|is)\s+["']?(.+?)["']?$/i);
  if (_softEquals) return { action: 'check-equals', target: _softEquals[1].trim(), value: _softEquals[3].trim() };

  // ── Check / Uncheck (checkbox) ──
  if (/^check\s+/i.test(step) && !/^check (if|that|whether)/i.test(step)) {
    return { action: 'check', target: step.replace(/^check\s+/i, '').trim() };
  }
  if (/^uncheck\s+/i.test(step)) {
    return { action: 'uncheck', target: step.replace(/^uncheck\s+/i, '').trim() };
  }

  // ── Hover ──
  const hoverMatch = step.match(/^hover\s+(over\s+)?(.+)$/i);
  if (hoverMatch) return { action: 'hover', target: hoverMatch[2].trim() };

  // ── Scroll ──
  if (/^scroll\s+to\s+(top|bottom)$/i.test(step)) {
    const dir = s.includes('bottom') ? 'bottom' : 'top';
    return { action: 'scroll-page', direction: dir };
  }
  const scrollToMatch = step.match(/^scroll\s+(to\s+)?(.+)$/i);
  if (scrollToMatch) return { action: 'scroll-to', target: scrollToMatch[2].trim() };

  // ── Screenshot ──
  if (/screenshot|capture screen/i.test(step)) return { action: 'screenshot' };

  // ── Assert / Verify (hard assertions — fail the test on mismatch) ──
  const assertMatch = step.match(/^(assert|verify|expect|confirm|ensure)\s+(.+)$/i);
  if (assertMatch) {
    const rest = assertMatch[2].trim();

    if (/^page title\s+is\s+["']?(.+?)["']?$/i.test(rest)) {
      return { action: 'assert-title', value: rest.replace(/^page title\s+is\s+["']?/i, '').replace(/["']?$/, '').trim() };
    }
    if (/^url\s+contains?\s+["']?(.+?)["']?$/i.test(rest)) {
      return { action: 'assert-url', value: rest.replace(/^url\s+contains?\s+["']?/i, '').replace(/["']?$/, '').trim() };
    }
    const visibleMatch = rest.match(/^(.+?)\s+is\s+visible$/i);
    if (visibleMatch) return { action: 'assert-visible', target: visibleMatch[1].trim() };

    const notVisibleMatch = rest.match(/^(.+?)\s+is\s+not\s+visible$/i);
    if (notVisibleMatch) return { action: 'assert-not-visible', target: notVisibleMatch[1].trim() };

    const enabledMatch = rest.match(/^(.+?)\s+is\s+(enabled|disabled)$/i);
    if (enabledMatch) return { action: enabledMatch[2].toLowerCase() === 'enabled' ? 'assert-enabled' : 'assert-disabled', target: enabledMatch[1].trim() };

    const containsMatch = rest.match(/^(.+?)\s+contains?\s+["']?(.+?)["']?$/i);
    if (containsMatch) return { action: 'assert-contains', target: containsMatch[1].trim(), value: containsMatch[2].trim() };

    const equalsMatch = rest.match(/^(.+?)\s+(equals?|is)\s+["']?(.+?)["']?$/i);
    if (equalsMatch) return { action: 'assert-equals', target: equalsMatch[1].trim(), value: equalsMatch[3].trim() };

    // Generic assertion — try visible check
    return { action: 'assert-visible', target: rest };
  }

  // ── Log / Print (informational step) ──
  const logMatch = step.match(/^(log|print|note)\s+["']?(.+?)["']?$/i);
  if (logMatch) return { action: 'log', message: logMatch[2].trim() };

  return { action: 'unknown', raw: step };
}

// ─── Smart Element Finder ─────────────────────────────────────────────────────
// Strips noise words and tries multiple strategies to locate an element

function cleanTarget(raw) {
  return raw
    .replace(/^(the|a|an)\s+/i, '')
    .replace(/\s+(button|btn|field|input|textbox|link|dropdown|select|menu|checkbox|radio|icon|tab|header|heading|label|item|element|option|text|area)$/i, '')
    .trim();
}

async function findElement(page, targetRaw) {
  const cleaned = cleanTarget(targetRaw);
  const targets = [...new Set([cleaned, targetRaw])];

  for (const t of targets) {
    const candidates = [
      // By role (most reliable)
      () => page.getByRole('button', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('link', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('textbox', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('combobox', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('checkbox', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('menuitem', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('tab', { name: new RegExp(t, 'i') }).first(),
      () => page.getByRole('heading', { name: new RegExp(t, 'i') }).first(),
      // By label / placeholder / title
      () => page.getByLabel(new RegExp(t, 'i')).first(),
      () => page.getByPlaceholder(new RegExp(t, 'i')).first(),
      () => page.locator(`[title*="${t}" i]`).first(),
      () => page.locator(`[aria-label*="${t}" i]`).first(),
      // By name attribute (exact and partial — handles Kendo "Currency_input" style names)
      () => page.locator(`[name="${t}"]`).first(),
      () => page.locator(`[name*="${t}" i]`).first(),
      // By id attribute (exact and partial)
      () => page.locator(`#${t}`).first(),
      () => page.locator(`[id*="${t}" i]`).first(),
      // By text
      () => page.getByText(new RegExp(`^${t}$`, 'i')).first(),
      () => page.locator(`button:has-text("${t}")`).first(),
      () => page.locator(`a:has-text("${t}")`).first(),
      // Raw CSS selector (if it looks like one)
      () => (t.startsWith('.') || t.startsWith('#') || t.startsWith('[')) ? page.locator(t).first() : null,
      // Fallback text
      () => page.locator(`text="${t}"`).first(),
    ];

    for (const strategy of candidates) {
      try {
        const el = strategy();
        if (!el) continue;
        const visible = await el.isVisible().catch(() => false);
        if (visible) return el;
      } catch { /* try next */ }
    }
  }

  // Last resort
  return page.locator(`text=${cleaned}`).first();
}

// ─── Step Executor ────────────────────────────────────────────────────────────

// ─── Custom Dropdown Handler ──────────────────────────────────────────────────
// Handles Kendo UI, Select2, React Select, and similar custom comboboxes.
// Strategy: click to open → clear & type to filter → click matching option.

async function handleCustomDropdown(page, inputEl, value, log) {
  // 1. Click the input to open the dropdown
  await inputEl.click({ timeout: 8000 });
  await page.waitForTimeout(300);

  // 2. Clear existing value and type the search term
  await inputEl.fill('');
  await inputEl.pressSequentially(value, { delay: 80 });
  await page.waitForTimeout(600);

  // 3. Try to find the matching option in the popup list
  //    Kendo uses <li role="option">, Select2 uses .select2-results__option, etc.
  const optionSelectors = [
    `[role="option"]:has-text("${value}")`,
    `[role="listbox"] li:has-text("${value}")`,
    `.k-list li:has-text("${value}")`,
    `.select2-results__option:has-text("${value}")`,
    `ul[id$="_listbox"] li:has-text("${value}")`,
    `li.k-item:has-text("${value}")`,
    `li:has-text("${value}")`,
  ];

  let clicked = false;
  for (const selector of optionSelectors) {
    try {
      const option = page.locator(selector).first();
      // Use force:true to bypass aria-hidden="true" that Kendo sets on the listbox
      // even when the dropdown is visually open on screen
      const exists = await option.count().catch(() => 0);
      if (exists > 0) {
        await option.click({ timeout: 5000, force: true });
        clicked = true;
        log(`  ✅ Picked option "${value}" from dropdown`, 'success');
        break;
      }
    } catch { /* try next selector */ }
  }

  if (!clicked) {
    // Last resort: press Enter and hope the first filtered result is selected
    await inputEl.press('Enter');
    log(`  ⚠️ Option clicked via Enter key (fallback)`, 'warning');
  }

  await page.waitForTimeout(400);
}

// ─── Step Executor ────────────────────────────────────────────────────────────

async function executeStep(page, rawStep, testId, io, stepIndex) {
  const parsed = parseStep(rawStep);
  const { action } = parsed;

  const log = (msg, status = 'info') => io.emit('test-log', {
    testId, stepIndex, message: msg, status, timestamp: new Date().toISOString()
  });

  try {
    switch (action) {

      case 'navigate':
        log(`🌐 Navigating to: ${parsed.url}`);
        await page.goto(parsed.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForTimeout(500);
        break;

      case 'reload':
        log('🔄 Reloading page');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
        break;

      case 'go-back':
        log('⬅️ Navigating back');
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 });
        break;

      case 'click': {
        log(`🖱️ Clicking: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.click({ timeout: 10000 });
        await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
        break;
      }

      case 'click-if-visible': {
        log(`🖱️ Clicking "${parsed.target}" if visible (optional)...`);
        try {
          // Use a short timeout — we don't want to wait long for an optional element
          const el = await findElement(page, parsed.target);
          const visible = await el.isVisible({ timeout: 3000 }).catch(() => false);
          if (visible) {
            await el.click({ timeout: 5000 });
            await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
            log(`  ✅ "${parsed.target}" was visible — clicked`, 'success');
          } else {
            // Try force-click for Kendo/aria-hidden elements that are visually present
            // but hidden from accessibility tree (aria-hidden="true" on the list container)
            const exists = await el.count().catch(() => 0);
            if (exists > 0) {
              await el.click({ timeout: 5000, force: true });
              await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
              log(`  ✅ "${parsed.target}" clicked (force — aria-hidden bypass)`, 'success');
            } else {
              log(`  ⏭️ "${parsed.target}" not found — skipping and continuing`, 'warning');
            }
          }
        } catch {
          log(`  ⏭️ "${parsed.target}" not found — skipping and continuing`, 'warning');
        }
        break;
      }

      case 'click-if-not-contains': {
        // Clicks the element ONLY if its current text does NOT already contain the expected value.
        // Use this when an element might already show the right value (e.g. restored session).
        // Subsequent steps that interact with the opened picker should use "if visible" so they
        // are skipped automatically when the click was bypassed.
        log(`🖱️ Clicking "${parsed.target}" if it does not already contain "${parsed.value}"...`);
        try {
          const el = await findElement(page, parsed.target);
          // Check both inputValue (for <input>/combobox) and textContent (for spans/divs)
          const inputVal = await el.inputValue().catch(() => '');
          const textVal  = await el.textContent().catch(() => '');
          const text = (inputVal || textVal || '').trim();
          if (text?.toLowerCase().includes(parsed.value.toLowerCase())) {
            log(`  ⏭️ Already shows "${parsed.value}" — skipping click`, 'warning');
          } else {
            log(`  ↳ Current text: "${(text || '').trim()}" — clicking to open picker`);
            await el.click({ timeout: 10000 });
            await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
            log(`  ✅ Clicked — picker should now be open`, 'success');
          }
        } catch {
          log(`  ⏭️ Element not found — skipping`, 'warning');
        }
        break;
      }

      case 'dblclick': {
        log(`🖱️ Double-clicking: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.dblclick({ timeout: 10000 });
        break;
      }

      case 'rightclick': {
        log(`🖱️ Right-clicking: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.click({ button: 'right', timeout: 10000 });
        break;
      }

      case 'fill': {
        const isSecret = /password|secret|token|pin|passcode/i.test(parsed.target);
        log(`⌨️ Filling "${parsed.target}" → "${isSecret ? '••••••••' : parsed.value}"`);
        const el = await findElement(page, parsed.target);
        await el.fill(parsed.value, { timeout: 10000 });
        break;
      }

      case 'fill-if-visible': {
        // Silently skips the fill if the target field is not on screen (e.g. picker wasn't opened)
        log(`⌨️ Filling "${parsed.target}" with "${parsed.value}" if visible (optional)...`);
        try {
          const el = await findElement(page, parsed.target);
          const visible = await el.isVisible({ timeout: 3000 }).catch(() => false);
          if (visible) {
            await el.fill(parsed.value, { timeout: 10000 });
            log(`  ✅ Filled "${parsed.target}" with "${parsed.value}"`, 'success');
          } else {
            log(`  ⏭️ "${parsed.target}" not visible — skipping fill`, 'warning');
          }
        } catch {
          log(`  ⏭️ "${parsed.target}" not found — skipping fill`, 'warning');
        }
        break;
      }

      case 'clear': {
        log(`🗑️ Clearing: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.fill('');
        break;
      }

      case 'key-press': {
        const KEY_MAP = {
          'enter': 'Enter', 'return': 'Enter',
          'tab': 'Tab',
          'escape': 'Escape', 'esc': 'Escape',
          'backspace': 'Backspace',
          'delete': 'Delete', 'del': 'Delete',
          'space': 'Space', 'spacebar': 'Space',
          'arrowup': 'ArrowUp',   'up': 'ArrowUp',
          'arrowdown': 'ArrowDown', 'down': 'ArrowDown',
          'arrowleft': 'ArrowLeft', 'left': 'ArrowLeft',
          'arrowright': 'ArrowRight', 'right': 'ArrowRight',
          'home': 'Home', 'end': 'End',
          'pageup': 'PageUp', 'pagedown': 'PageDown',
        };
        const key = KEY_MAP[parsed.key.toLowerCase()] || parsed.key;
        log(`⌨️ Pressing key: ${key}`);
        await page.keyboard.press(key);
        await page.waitForTimeout(300);
        break;
      }

      case 'select': {
        log(`📋 Selecting "${parsed.value}" from "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        // Detect if it's a native <select> or a custom dropdown
        const tagName = await el.evaluate(e => e.tagName.toLowerCase()).catch(() => 'input');
        if (tagName === 'select') {
          await el.selectOption({ label: parsed.value }).catch(async () => {
            await el.selectOption({ value: parsed.value }).catch(async () => {
              await el.selectOption(parsed.value);
            });
          });
        } else {
          // Fall back to custom dropdown handling
          log(`  ↳ Custom dropdown detected — switching to Choose strategy`);
          await handleCustomDropdown(page, el, parsed.value, log);
        }
        break;
      }

      case 'choose': {
        log(`📋 Choosing "${parsed.value}" from custom dropdown "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await handleCustomDropdown(page, el, parsed.value, log);
        break;
      }

      case 'choose-if-visible': {
        // Silently skips if the dropdown field is not on screen (e.g. picker wasn't opened)
        log(`📋 Choosing "${parsed.value}" from "${parsed.target}" if visible (optional)...`);
        try {
          const el = await findElement(page, parsed.target);
          const visible = await el.isVisible({ timeout: 3000 }).catch(() => false);
          if (visible) {
            await handleCustomDropdown(page, el, parsed.value, log);
            log(`  ✅ Chose "${parsed.value}"`, 'success');
          } else {
            log(`  ⏭️ "${parsed.target}" not visible — skipping choose`, 'warning');
          }
        } catch {
          log(`  ⏭️ "${parsed.target}" not found — skipping choose`, 'warning');
        }
        break;
      }

      case 'pick': {
        // ── Pick: open a fixed-list Kendo/custom dropdown and click the item directly ──
        // Unlike Choose, this does NOT type into the input (avoids closing/filtering the list).
        // Built specifically for Kendo ComboBox / DropDownList with aria-hidden="true" on the list.
        log(`📌 Picking "${parsed.value}" from "${parsed.target}"`);
        const inputEl = await findElement(page, parsed.target);
        const targetCss = parsed.target.startsWith('#') || parsed.target.startsWith('.')
          ? parsed.target
          : `#${parsed.target}`;

        // Skip if the input already shows the right value
        const currentVal = await inputEl.inputValue().catch(async () => await inputEl.textContent().catch(() => ''));
        if (currentVal?.toLowerCase().includes(parsed.value.toLowerCase())) {
          log(`  ⏭️ Already shows "${parsed.value}" — skipping`, 'success');
          break;
        }

        // ── Strategy 1: Full JS approach inside the browser ─────────────────────────
        // Handles the Kendo pattern where the visible <input> is a proxy element and
        // the actual Kendo widget is bound to the original <select> whose ID becomes
        // the listbox prefix (e.g. input#myField → widget on #myList → listbox #myList_listbox).
        const jsResult = await page.evaluate(({ targetSel, value }) => {
          const jq = window.jQuery || window.$;
          const logs = [];

          // ── helpers ──────────────────────────────────────────────────────────────
          function getKendoWidget(el) {
            if (!el || !jq) return null;
            const jEl = jq(el);
            return jEl.data('kendoComboBox')
                || jEl.data('kendoDropDownList')
                || jEl.data('kendoAutoComplete')
                || jEl.data('kendoMultiSelect');
          }

          function dispatchClick(item) {
            item.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            item.dispatchEvent(new MouseEvent('mousedown',  { bubbles: true, cancelable: true }));
            item.dispatchEvent(new MouseEvent('mouseup',    { bubbles: true, cancelable: true }));
            item.dispatchEvent(new MouseEvent('click',      { bubbles: true, cancelable: true }));
          }

          function findAndClickInListbox(listbox, valueText) {
            if (!listbox) return false;
            const items = listbox.querySelectorAll('li.k-item, li[role="option"]');
            for (const item of items) {
              if (item.textContent.trim().toLowerCase().includes(valueText.toLowerCase())) {
                dispatchClick(item);
                return true;
              }
            }
            return false;
          }

          try {
            const el = document.querySelector(targetSel);
            if (!el) return { ok: false, reason: 'element-not-found', logs };

            // 1a. Try widget directly on the target element
            let widget = getKendoWidget(el);
            logs.push('direct-widget: ' + (widget ? 'found' : 'none'));

            // 1b. Try traversing up to parent wrapper
            if (!widget) {
              let cur = el.parentElement;
              for (let i = 0; i < 5 && cur; i++) {
                widget = getKendoWidget(cur);
                if (widget) { logs.push('parent-widget found at depth ' + (i+1)); break; }
                cur = cur.parentElement;
              }
            }

            // 1c. Use aria-owns to find the listbox, then derive the widget element ID
            if (!widget) {
              const ariaOwns = el.getAttribute('aria-owns') || el.getAttribute('aria-controls');
              logs.push('aria-owns: ' + ariaOwns);
              if (ariaOwns) {
                const widgetId = ariaOwns.replace(/_listbox$/, '');
                const widgetEl = document.getElementById(widgetId);
                if (widgetEl) widget = getKendoWidget(widgetEl);
                logs.push('aria-derived widget-id: ' + widgetId + ' found: ' + !!widget);
              }
            }

            // 1d. Search all Kendo-initialised elements on the page
            if (!widget && jq) {
              const kdElements = document.querySelectorAll('[data-role]');
              for (const kEl of kdElements) {
                const w = getKendoWidget(kEl);
                if (w) {
                  // Check if this widget's list contains our target input
                  const wrap = kEl.closest('.k-widget, .k-combobox');
                  if (wrap && wrap.contains(el)) { widget = w; logs.push('scan-found widget'); break; }
                }
              }
            }

            // ── If we have a Kendo widget, use its API ────────────────────────────
            if (widget) {
              // Open the popup
              try { widget.open(); } catch(e) { logs.push('open-err: ' + e.message); }

              // Try widget.value() with exact / partial text match
              const ds = widget.dataSource;
              if (ds) {
                const rows = ds.data();
                for (let i = 0; i < rows.length; i++) {
                  const row = rows[i];
                  const text = row.text || row.name || row.label || row.value || Object.values(row)[0];
                  if (String(text).toLowerCase().includes(value.toLowerCase())) {
                    widget.value(text);
                    widget.trigger('change');
                    logs.push('used widget.value(' + text + ')');
                    return { ok: true, reason: 'kendo-api-value', logs };
                  }
                }
              }

              // Try clicking in the open listbox
              const list = widget.list && widget.list[0];
              logs.push('list-el: ' + (list ? list.id : 'none'));
              if (list && findAndClickInListbox(list, value)) {
                return { ok: true, reason: 'kendo-list-click', logs };
              }
            }

            // ── No widget API: open via arrow button then click item ──────────────
            const wrapper = el.closest('.k-widget, .k-combobox, .k-dropdown-wrap') || el.parentElement;
            const arrowBtn = wrapper ? (wrapper.querySelector('.k-select') || wrapper.querySelector('[class*="k-icon"]')) : null;
            logs.push('arrow-btn: ' + (arrowBtn ? arrowBtn.className : 'none'));
            if (arrowBtn) {
              arrowBtn.click();
            } else {
              el.click();
            }

            // Wait for Kendo to render list items then click
            return new Promise(resolve => {
              setTimeout(() => {
                // Try aria-owns listbox first (most specific)
                const ariaOwns = el.getAttribute('aria-owns') || el.getAttribute('aria-controls');
                if (ariaOwns) {
                  const lb = document.getElementById(ariaOwns);
                  if (lb && findAndClickInListbox(lb, value)) {
                    return resolve({ ok: true, reason: 'aria-listbox-click', logs });
                  }
                }
                // Try any visible listbox
                const allListboxes = document.querySelectorAll('ul.k-list, ul[role="listbox"], .k-list-container ul');
                for (const lb of allListboxes) {
                  if (findAndClickInListbox(lb, value)) {
                    return resolve({ ok: true, reason: 'any-listbox-click', logs });
                  }
                }
                resolve({ ok: false, reason: 'no-item-found-after-open', logs });
              }, 700);
            });

          } catch (e) {
            return { ok: false, reason: 'exception: ' + e.message, logs };
          }
        }, { targetSel: targetCss, value: parsed.value });

        log(`  🔍 JS pick result: ${jsResult.reason} | trace: ${(jsResult.logs||[]).join(' → ')}`);

        if (jsResult.ok) {
          log(`  ✅ Picked "${parsed.value}" via JS (${jsResult.reason})`, 'success');
        } else {
          // ── Strategy 2: Playwright force-click fallback ─────────────────────────
          log(`  ↳ JS failed (${jsResult.reason}) — trying Playwright force-click...`);

          // Try clicking the Kendo arrow button to open the popup
          try {
            const arrowLocator = page.locator(`${targetCss} ~ span.k-select, ${targetCss} + span.k-select`).first();
            const arrowCount = await arrowLocator.count().catch(() => 0);
            if (arrowCount > 0) {
              await arrowLocator.click({ force: true, timeout: 3000 });
              log(`  ↳ Clicked Kendo arrow button`);
            } else {
              await inputEl.click({ force: true, timeout: 3000 });
            }
          } catch { await inputEl.click({ force: true, timeout: 3000 }).catch(() => {}); }

          await page.waitForTimeout(800);

          const forceSelectors = [
            `li.k-item:has-text("${parsed.value}")`,
            `[role="option"]:has-text("${parsed.value}")`,
            `ul[id$="_listbox"] li:has-text("${parsed.value}")`,
            `.k-list li:has-text("${parsed.value}")`,
          ];

          let picked = false;
          for (const sel of forceSelectors) {
            try {
              const opt = page.locator(sel).first();
              const cnt = await opt.count().catch(() => 0);
              if (cnt > 0) {
                await opt.click({ force: true, timeout: 5000 });
                picked = true;
                log(`  ✅ Picked "${parsed.value}" via Playwright force-click (${sel})`, 'success');
                break;
              }
            } catch { /* try next */ }
          }

          if (!picked) {
            throw new Error(`Could not pick "${parsed.value}" from "${parsed.target}" — JS: ${jsResult.reason} | Check logs for trace details`);
          }
        }

        await page.waitForTimeout(400);
        break;
      }

      case 'check': {
        log(`☑️ Checking: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.check({ timeout: 10000 });
        break;
      }

      case 'uncheck': {
        log(`⬜ Unchecking: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.uncheck({ timeout: 10000 });
        break;
      }

      case 'hover': {
        log(`🔍 Hovering over: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.hover({ timeout: 10000 });
        break;
      }

      case 'scroll-page':
        log(`📜 Scrolling to ${parsed.direction}`);
        if (parsed.direction === 'bottom') {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        } else {
          await page.evaluate(() => window.scrollTo(0, 0));
        }
        break;

      case 'scroll-to': {
        log(`📜 Scrolling to: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.scrollIntoViewIfNeeded();
        break;
      }

      case 'wait':
        log(`⏳ Waiting ${parsed.ms}ms`);
        await page.waitForTimeout(parsed.ms);
        break;

      case 'wait-for': {
        log(`⏳ Waiting for: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        await el.waitFor({ state: 'visible', timeout: 20000 });
        log(`  → "${parsed.target}" appeared`, 'success');
        break;
      }

      case 'screenshot': {
        log('📸 Taking screenshot');
        const dir = path.join(__dirname, '../reports/screenshots');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const name = `step-${testId}-${stepIndex}-${Date.now()}.png`;
        await page.screenshot({ path: path.join(dir, name), fullPage: true });
        log(`  → Saved: ${name}`, 'success');
        break;
      }

      // ── Assertions ──────────────────────────────────────────────────────────

      case 'assert-visible': {
        log(`🔎 Assert visible: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        const visible = await el.isVisible();
        if (!visible) throw new Error(`"${parsed.target}" is not visible on the page`);
        log(`  ✅ "${parsed.target}" is visible`, 'success');
        break;
      }

      case 'assert-not-visible': {
        log(`🔎 Assert NOT visible: "${parsed.target}"`);
        const el = await findElement(page, parsed.target);
        const visible = await el.isVisible().catch(() => false);
        if (visible) throw new Error(`"${parsed.target}" should NOT be visible but it is`);
        log(`  ✅ "${parsed.target}" is hidden`, 'success');
        break;
      }

      case 'assert-contains': {
        log(`🔎 Assert "${parsed.target}" contains "${parsed.value}"`);
        const el = await findElement(page, parsed.target);
        // inputValue() works for <input>, <select>, <textarea> — textContent() for everything else
        let text;
        try { text = await el.inputValue(); } catch { text = await el.textContent(); }
        if (!text?.toLowerCase().includes(parsed.value.toLowerCase())) {
          throw new Error(`Expected "${parsed.target}" to contain "${parsed.value}" but got: "${text}"`);
        }
        log(`  ✅ Contains "${parsed.value}" (actual: "${text?.trim()}")`, 'success');
        break;
      }

      case 'assert-equals': {
        log(`🔎 Assert "${parsed.target}" equals "${parsed.value}"`);
        const el = await findElement(page, parsed.target);
        // inputValue() works for <input>, <select>, <textarea> — textContent() for everything else
        let text;
        try { text = (await el.inputValue())?.trim(); } catch { text = (await el.textContent())?.trim(); }
        if (text !== parsed.value) {
          throw new Error(`Expected "${parsed.value}" but got "${text}"`);
        }
        log(`  ✅ Equals "${parsed.value}"`, 'success');
        break;
      }

      // ── Soft checks — warn but never fail the test ───────────────────────────
      case 'check-contains': {
        log(`🔍 Check "${parsed.target}" contains "${parsed.value}" (soft)`);
        try {
          const el = await findElement(page, parsed.target);
          let text;
          try { text = await el.inputValue(); } catch { text = await el.textContent(); }
          if (!text?.toLowerCase().includes(parsed.value.toLowerCase())) {
            log(`  ⚠️ Soft check WARN — expected to contain "${parsed.value}" but got: "${text?.trim()}"`, 'warning');
          } else {
            log(`  ✅ Check passed — contains "${parsed.value}" (actual: "${text?.trim()}")`, 'success');
          }
        } catch (err) {
          log(`  ⚠️ Soft check WARN — element "${parsed.target}" not found: ${err.message}`, 'warning');
        }
        break;
      }

      case 'check-equals': {
        log(`🔍 Check "${parsed.target}" equals "${parsed.value}" (soft)`);
        try {
          const el = await findElement(page, parsed.target);
          let text;
          try { text = (await el.inputValue())?.trim(); } catch { text = (await el.textContent())?.trim(); }
          if (text !== parsed.value) {
            log(`  ⚠️ Soft check WARN — expected "${parsed.value}" but got "${text}"`, 'warning');
          } else {
            log(`  ✅ Check passed — equals "${parsed.value}"`, 'success');
          }
        } catch (err) {
          log(`  ⚠️ Soft check WARN — element "${parsed.target}" not found: ${err.message}`, 'warning');
        }
        break;
      }

      case 'assert-title': {
        log(`🔎 Assert page title contains: "${parsed.value}"`);
        const title = await page.title();
        if (!title.toLowerCase().includes(parsed.value.toLowerCase())) {
          throw new Error(`Page title is "${title}", expected to contain "${parsed.value}"`);
        }
        log(`  ✅ Title OK: "${title}"`, 'success');
        break;
      }

      case 'assert-url': {
        log(`🔎 Assert URL contains: "${parsed.value}"`);
        const url = page.url();
        if (!url.toLowerCase().includes(parsed.value.toLowerCase())) {
          throw new Error(`URL is "${url}", expected to contain "${parsed.value}"`);
        }
        log(`  ✅ URL OK`, 'success');
        break;
      }

      case 'assert-enabled': {
        log(`🔎 Assert "${parsed.target}" is enabled`);
        const el = await findElement(page, parsed.target);
        const enabled = await el.isEnabled();
        if (!enabled) throw new Error(`"${parsed.target}" is disabled`);
        log(`  ✅ Enabled`, 'success');
        break;
      }

      case 'assert-disabled': {
        log(`🔎 Assert "${parsed.target}" is disabled`);
        const el = await findElement(page, parsed.target);
        const enabled = await el.isEnabled();
        if (enabled) throw new Error(`"${parsed.target}" is enabled but should be disabled`);
        log(`  ✅ Disabled`, 'success');
        break;
      }

      case 'comment':
        // Comment lines are shown in the log panel as context but never executed
        log(`💬 ${parsed.message}`, 'info');
        break;

      case 'log':
        log(`📝 ${parsed.message}`, 'info');
        break;

      case 'unknown':
      default:
        log(`⚠️ Unrecognised step — skipping: "${parsed.raw || action}"`, 'warning');
        break;
    }

    return { success: true };
  } catch (error) {
    // Auto-screenshot on failure
    try {
      const dir = path.join(__dirname, '../reports/screenshots');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const name = `FAIL-${testId}-step${stepIndex}-${Date.now()}.png`;
      await page.screenshot({ path: path.join(dir, name), fullPage: true });
      log(`  📸 Failure screenshot: ${name}`, 'error');
    } catch { /* ignore */ }
    return { success: false, error: error.message };
  }
}

// ─── Main Test Runner ─────────────────────────────────────────────────────────

async function runTest(test, config, io, onComplete) {
  const emit = (evt, data) => io.emit(evt, data);

  // Clear any leftover abort flag from a previous run
  _abortFlags.delete(test.id);

  emit('test-start', { testId: test.id, name: test.name });
  emit('test-log', {
    testId: test.id, stepIndex: -1,
    message: `═══ Starting: "${test.name}" ═══`, status: 'info',
    timestamp: new Date().toISOString()
  });

  const browser = await chromium.launch({
    headless: process.env.HEADLESS === 'true' || process.env.NODE_ENV === 'production',
    args: ['--start-maximized', '--disable-infobars']
  });

  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();

  const result = {
    testId: test.id,
    name: test.name,
    passed: true,
    steps: [],
    startTime: new Date().toISOString(),
    endTime: null,
    duration: null,
    error: null,
    screenshotOnFail: null
  };

  const startMs = Date.now();

  try {
    // Navigate to base URL
    const baseUrl = test.baseUrl || config.baseUrl;
    emit('test-log', { testId: test.id, stepIndex: -1, message: `🌐 Base URL: ${baseUrl}`, status: 'info', timestamp: new Date().toISOString() });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(800);

    // Run global setup steps (login etc.)
    if (test.useGlobalSetup && config.globalSetup && config.globalSetup.length > 0) {
      emit('test-log', { testId: test.id, stepIndex: -1, message: `⚙️ Running global setup (${config.globalSetup.length} steps)`, status: 'info', timestamp: new Date().toISOString() });
      for (let i = 0; i < config.globalSetup.length; i++) {
        const step = substituteEnvVars(config.globalSetup[i], config.environment);
        const stepResult = await executeStep(page, step, test.id + '-setup', io, i);
        if (!stepResult.success) {
          throw new Error(`Global setup failed at step ${i + 1}: ${stepResult.error}`);
        }
        await page.waitForTimeout(300);
      }
      emit('test-log', { testId: test.id, stepIndex: -1, message: `✅ Global setup complete`, status: 'success', timestamp: new Date().toISOString() });
    }

    // ── Determine iterations ──────────────────────────────────────────────────
    // Expand ##SnippetName references before processing
    let stepsToRun = expandSnippets([...test.steps]);
    const expandedCount = stepsToRun.length - test.steps.length;
    if (expandedCount > 0) {
      emit('test-log', { testId: test.id, stepIndex: -1, message: `📦 Snippets expanded: ${stepsToRun.length} effective steps (${expandedCount} from snippets)`, status: 'info', timestamp: new Date().toISOString() });
    }

    // Priority 1: Data-driven — test has a testData CSV with rows
    const dataRows = parseTestData(test.testData || '');
    let iterations; // array of dataRow objects (or nulls for simple repeat)

    if (dataRows.length > 0) {
      iterations = dataRows;
      emit('test-log', {
        testId: test.id, stepIndex: -1,
        message: `📊 Data-driven mode: ${dataRows.length} rows × ${stepsToRun.length} steps`,
        status: 'info', timestamp: new Date().toISOString()
      });
      // Show column names so user knows which vars are available
      const cols = Object.keys(dataRows[0]).join(', ');
      emit('test-log', { testId: test.id, stepIndex: -1, message: `  → Variables available: {${Object.keys(dataRows[0]).join('}, {')}}`, status: 'info', timestamp: new Date().toISOString() });
    } else {
      // Priority 2: Simple Repeat N times (last step)
      const lastStep = stepsToRun[stepsToRun.length - 1] || '';
      const loopMatch = lastStep.match(/^(repeat|loop)\s+(\d+)\s+times?$/i);
      if (loopMatch) {
        const count = parseInt(loopMatch[2]);
        stepsToRun = stepsToRun.slice(0, -1);
        iterations = Array(count).fill(null);
        emit('test-log', { testId: test.id, stepIndex: -1, message: `🔁 Loop mode: ${count} iterations × ${stepsToRun.length} steps`, status: 'info', timestamp: new Date().toISOString() });
      } else {
        // Priority 3: No loop — run once
        iterations = [null];
        emit('test-log', { testId: test.id, stepIndex: -1, message: `▶️ Executing ${stepsToRun.length} steps...`, status: 'info', timestamp: new Date().toISOString() });
      }
    }

    // ── Execute iterations ────────────────────────────────────────────────────
    const iterationResults = []; // per-row pass/fail tracking

    for (let iter = 0; iter < iterations.length; iter++) {
      const dataRow = iterations[iter];
      const isMulti = iterations.length > 1;

      // Per-row result object
      const iterResult = {
        iteration: iter + 1,
        total: iterations.length,
        dataRow,
        passed: true,
        error: null,
        failedStep: null,
        retried: false,       // true if a retry was attempted
        retriedPassed: false, // true if the row ultimately passed after retrying
      };

      if (isMulti) {
        const label = dataRow
          ? `Row ${iter + 1}/${iterations.length}: ${Object.entries(dataRow).map(([k,v]) => `${k}=${v}`).join(' | ')}`
          : `Iteration ${iter + 1}/${iterations.length}`;
        emit('test-log', { testId: test.id, stepIndex: -1, message: `─── 🔁 ${label} ───`, status: 'info', timestamp: new Date().toISOString() });

        // ── Clear browser session between data rows ───────────────────────────
        // Each row must start unauthenticated so login steps work fresh.
        // Without this, a row that ends logged-in causes the next row's login
        // to silently redirect to the dashboard — making the Email field unfindable.
        if (iter > 0) {
          try {
            await context.clearCookies();
            await page.evaluate(() => {
              try { localStorage.clear(); } catch {}
              try { sessionStorage.clear(); } catch {}
            });
            emit('test-log', { testId: test.id, stepIndex: -1, message: `  🧹 Browser session cleared for Row ${iter + 1}`, status: 'info', timestamp: new Date().toISOString() });
          } catch (e) {
            emit('test-log', { testId: test.id, stepIndex: -1, message: `  ⚠️ Session clear warning: ${e.message}`, status: 'warning', timestamp: new Date().toISOString() });
          }
        }
      }

      let rowAborted = false;

      // ── Retry wrapper: up to 2 attempts for data-driven rows ─────────────────
      const maxAttempts = isMulti ? 2 : 1;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const isRetry = attempt > 0;

        if (isRetry) {
          // Reset iterResult fields for the retry attempt
          iterResult.passed = true;
          iterResult.error = null;
          iterResult.failedStep = null;
          iterResult.retried = true;

          const retryLabel = dataRow
            ? Object.entries(dataRow).map(([k, v]) => `${k}=${v}`).join(' | ')
            : `Iteration ${iter + 1}`;
          emit('test-log', {
            testId: test.id, stepIndex: -1,
            message: `─── 🔄 Retry — Row ${iter + 1}/${iterations.length}: ${retryLabel} ───`,
            status: 'warning', timestamp: new Date().toISOString()
          });
        }

        let rowFailed = false;

        for (let i = 0; i < stepsToRun.length; i++) {
          // Check if user clicked Stop
          if (_abortFlags.has(test.id)) {
            emit('test-log', { testId: test.id, stepIndex: i, message: `🛑 Test aborted by user`, status: 'warning', timestamp: new Date().toISOString() });
            result.passed = false;
            result.error = 'Aborted by user';
            iterResult.passed = false;
            iterResult.error = 'Aborted by user';
            rowAborted = true;
            break;
          }

          // Substitute {{envVar}} then {ColumnName} placeholders
          const rawStep = stepsToRun[i];
          const envResolved = substituteEnvVars(rawStep, config.environment);
          const step = substituteVars(envResolved, dataRow);

          // Mask log message if the step contains a secret env var
          const isSecret = stepHasSecret(rawStep, config.environment);
          const displayStep = isSecret ? rawStep.replace(/\{\{(\w+)\}\}/g, '{{***}}') : step;
          const logMsg = displayStep !== rawStep
            ? `[${i+1}/${stepsToRun.length}] ${displayStep}  ← (${rawStep})`
            : `[${i+1}/${stepsToRun.length}] ${displayStep}`;
          emit('test-log', { testId: test.id, stepIndex: i, message: logMsg, status: 'running', timestamp: new Date().toISOString() });

          const stepResult = await executeStep(page, step, test.id, io, i);

          if (!stepResult.success) {
            const emitLog = (msg, status = 'info') => emit('test-log', {
              testId: test.id, stepIndex: i, message: msg, status,
              timestamp: new Date().toISOString()
            });

            if (isMulti) {
              // ── Data-driven mode: log failure, mark row failed ──────────────
              iterResult.passed = false;
              iterResult.error = `Step ${i + 1}: ${stepResult.error}`;
              iterResult.failedStep = step;
              const attemptSuffix = isRetry ? ' (retry)' : '';
              emitLog(`❌ Row ${iter + 1} failed${attemptSuffix} at step ${i + 1}: ${stepResult.error}`, 'error');
              result.steps.push({ step, rawStep, dataRow, iteration: iter + 1, attempt: attempt + 1, ...stepResult });
              rowFailed = true;
              break; // exit step loop for this attempt

            } else {
              // ── Single run: pause and ask the user how to fix ───────────────
              emitLog(`⏸️ Step ${i + 1} failed — 🤖 AI Diagnostic opening in Logs panel...`, 'warning');
              const userResponse = await waitForUserFix(io, test.id, step, stepResult.error);

              if (userResponse.action === 'fix' && userResponse.fixedSteps && userResponse.fixedSteps.length > 0) {
                patchTestSteps(test.id, step, userResponse.fixedSteps);
                io.emit('test-steps-patched', { testId: test.id });

                let allFixed = true;
                for (const fixedStep of userResponse.fixedSteps) {
                  if (fixedStep.startsWith('//')) continue;
                  emitLog(`🔧 Running fixed step: ${fixedStep}`, 'info');
                  const fixResult = await executeStep(page, fixedStep, test.id, io, i);
                  result.steps.push({ step: fixedStep, rawStep: step, dataRow, iteration: iter + 1, ...fixResult, aiFixed: true });
                  if (!fixResult.success) {
                    result.passed = false;
                    result.error = `Step ${i + 1} (AI-fixed): ${fixResult.error}`;
                    emitLog(`❌ Fixed step also failed — ${result.error}`, 'error');
                    allFixed = false;
                    break;
                  }
                  await page.waitForTimeout(400);
                }
                if (!allFixed) { iterResult.passed = false; break; }
                emitLog(`✅ AI fix applied — continuing test`, 'success');
                continue;

              } else if (userResponse.action === 'skip') {
                emitLog(`⏭️ Step ${i + 1} skipped by user — continuing`, 'warning');
                result.steps.push({ step, rawStep, dataRow, iteration: iter + 1, success: true, skippedByUser: true });
                continue;

              } else {
                // user chose abort
                result.passed = false;
                result.error = `Step ${i + 1}: ${stepResult.error}`;
                emitLog(`❌ FAILED — ${result.error}`, 'error');
                result.steps.push({ step, rawStep, dataRow, iteration: iter + 1, ...stepResult });
                iterResult.passed = false;
                iterResult.error = result.error;
                break;
              }
            }
          }

          result.steps.push({ step, rawStep, dataRow, iteration: iter + 1, ...stepResult });
          await page.waitForTimeout(400);
        } // end step loop

        if (rowAborted) break; // hard abort — stop all attempts

        if (!rowFailed) break; // row passed (or single-run) — no retry needed

        // Row failed on this attempt — if a retry is available, note it and loop
        if (attempt + 1 < maxAttempts) {
          emit('test-log', {
            testId: test.id, stepIndex: -1,
            message: `⚠️ Row ${iter + 1} failed — retrying once...`,
            status: 'warning', timestamp: new Date().toISOString()
          });
        } else {
          // Exhausted all attempts
          const attemptWord = iterResult.retried ? ' after retry' : '';
          emit('test-log', {
            testId: test.id, stepIndex: -1,
            message: `❌ Row ${iter + 1} failed${attemptWord} — skipping to next row`,
            status: 'error', timestamp: new Date().toISOString()
          });
        }
      } // end retry/attempt loop

      // Track whether the row ultimately passed after a retry
      if (iterResult.retried && iterResult.passed) {
        iterResult.retriedPassed = true;
      }

      // ── Record and broadcast this row's result ────────────────────────────
      iterationResults.push(iterResult);

      // Emit per-row status event (UI listens to update live results grid)
      emit('iteration-complete', {
        testId:       test.id,
        iteration:    iter + 1,
        total:        iterations.length,
        passed:       iterResult.passed,
        error:        iterResult.error,
        failedStep:   iterResult.failedStep,
        retried:      iterResult.retried,
        retriedPassed: iterResult.retriedPassed,
        dataRow,
      });

      if (isMulti) {
        let icon;
        if (iterResult.passed && iterResult.retriedPassed) icon = '🔁✅'; // passed on retry
        else if (iterResult.passed)                        icon = '✅';   // passed first try
        else if (iterResult.retried)                       icon = '🔁❌'; // retried but still failed
        else                                               icon = '❌';   // failed first try
        const rowLabel = dataRow ? Object.values(dataRow).join(' | ') : `Iteration ${iter + 1}`;
        const retryNote = iterResult.retriedPassed ? ' (passed on retry)' : iterResult.retried ? ' (retried, still failed)' : '';
        emit('test-log', {
          testId: test.id, stepIndex: -1,
          message: `${icon} Row ${iter + 1}/${iterations.length}: ${rowLabel}${retryNote}${iterResult.error && !iterResult.passed ? ' — ' + iterResult.error : ''}`,
          status: iterResult.passed ? 'success' : 'error',
          timestamp: new Date().toISOString()
        });
      }

      if (rowAborted) break; // stop all iterations on hard abort
    } // end iteration loop

    // ── Overall result + summary ──────────────────────────────────────────────
    if (iterationResults.length > 0) {
      result.passed  = iterationResults.every(r => r.passed);
      result.iterations = iterationResults;

      if (iterations.length > 1) {
        const passCount        = iterationResults.filter(r => r.passed).length;
        const failCount        = iterationResults.filter(r => !r.passed).length;
        const retryPassCount   = iterationResults.filter(r => r.retriedPassed).length;
        const retryNote = retryPassCount > 0 ? `, ${retryPassCount} passed after retry` : '';
        emit('test-log', {
          testId: test.id, stepIndex: -1,
          message: `═══ 📊 Results: ${passCount}/${iterations.length} passed${retryNote}${failCount > 0 ? `, ${failCount} failed` : ' — all rows passed!'} ═══`,
          status: result.passed ? 'success' : 'error',
          timestamp: new Date().toISOString()
        });
      }
    }

  } catch (error) {
    result.passed = false;
    result.error = error.message;
    emit('test-log', { testId: test.id, stepIndex: -1, message: `💥 Unexpected error: ${error.message}`, status: 'error', timestamp: new Date().toISOString() });
  } finally {
    _abortFlags.delete(test.id); // clean up
    result.endTime = new Date().toISOString();
    result.duration = Date.now() - startMs;

    // Save JSON report
    const dir = path.join(__dirname, '../reports');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${test.id}-${Date.now()}.json`), JSON.stringify(result, null, 2));

    await browser.close();

    emit('test-complete', { testId: test.id, name: test.name, passed: result.passed, duration: result.duration });
    emit('test-log', {
      testId: test.id, stepIndex: -1,
      message: result.passed
        ? `✅ TEST PASSED — ${result.duration}ms`
        : `❌ TEST FAILED — ${result.error}`,
      status: result.passed ? 'success' : 'error',
      timestamp: new Date().toISOString()
    });

    if (onComplete) onComplete(result);
  }

  return result;
}

// ─── AI Interactive Fix Engine ────────────────────────────────────────────────
// When a step fails, instead of aborting immediately, the test pauses and emits
// a diagnostic question to the UI. The user picks an answer, the corrected step
// is applied to tests.json (with a comment marking the old line), and execution
// resumes from the next step.

// Holds pending Promise resolvers keyed by testId — one per in-flight interactive fix
const _pendingFixes = new Map();

// Abort flags — set when user clicks the Stop button; checked before each step
const _abortFlags = new Set();

// Called from server.js abort endpoint
function setAbortFlag(testId) {
  _abortFlags.add(testId);
  // Also resolve any waiting AI-fix prompt so the test can exit cleanly
  if (_pendingFixes.has(testId)) {
    resolveUserFix(testId, { action: 'abort' });
  }
}

// Called from server.js socket handler when the user sends their answer
function resolveUserFix(testId, response) {
  const resolve = _pendingFixes.get(testId);
  if (resolve) {
    _pendingFixes.delete(testId);
    resolve(response);
  }
}

// Analyses the failed step + error message and returns a question + fix options
function generateDiagnosticFlow(rawStep, errorMessage) {
  const parsed = parseStep(rawStep);
  const err = (errorMessage || '').toLowerCase();
  const target = (parsed.target || rawStep).trim();
  const value  = (parsed.value  || '').trim();

  // ── Timeout: element could not be found ───────────────────────────────────
  if (err.includes('timeout') || err.includes('waiting for locator')) {
    return {
      type: 'not-found',
      summary: `Cannot find "${target}" on the page`,
      question: `How is "${target}" identified in the HTML? Right-click the element in the browser → Inspect to check.`,
      options: [
        {
          label: `ID attribute  →  use  #${target}`,
          preview: rawStep.replace(target, '#' + target),
          fixedSteps: [rawStep.replace(target, '#' + target)],
        },
        {
          label: `CSS class  →  use  .${target}`,
          preview: rawStep.replace(target, '.' + target),
          fixedSteps: [rawStep.replace(target, '.' + target)],
        },
        {
          label: 'Visible text on screen — let me type the exact text shown',
          fixedSteps: null, custom: true, prefill: rawStep,
        },
        {
          label: 'name attribute (e.g. Currency_input) — spelling may be off',
          fixedSteps: null, custom: true, prefill: rawStep,
        },
      ],
    };
  }

  // ── Not an input: Choose/Fill used on a span or anchor tag ───────────────
  if (err.includes('not an input') || err.includes('is not an input') || err.includes('element is not')) {
    return {
      type: 'not-input',
      summary: `"${target}" is not a fillable input field`,
      question: `Is "${target}" a clickable toggle (span, a, button) that opens a picker when clicked?`,
      options: [
        {
          label: 'Yes — click to open, then click the option from the list',
          preview: `Click ${target}\nClick ${value} if visible`,
          fixedSteps: [`Click ${target}`, `Click ${value} if visible`],
        },
        {
          label: 'Yes — click to open, then type to search in the picker',
          preview: `Click ${target}\nFill search with ${value} if visible\nClick ${value} if visible`,
          fixedSteps: [`Click ${target}`, `Fill search with ${value} if visible`, `Click ${value} if visible`],
        },
        {
          label: 'No — let me type the correct step',
          fixedSteps: null, custom: true, prefill: rawStep,
        },
      ],
    };
  }

  // ── Assert returns empty string: target is likely an input element ────────
  if (err.includes('but got: ""') || err.includes("but got: ''")) {
    return {
      type: 'assert-empty',
      summary: `"${target}" returned empty text (common with input/combobox elements)`,
      question: `Is "${target}" a text input, combobox, or select box rather than a plain div or span?`,
      options: [
        {
          label: 'Yes — it is an input field (already fixed in this version — restart server)',
          preview: rawStep + '  ← should work after server restart',
          fixedSteps: [rawStep],
        },
        {
          label: 'No — it is a div or span, let me write a different assertion',
          fixedSteps: null, custom: true, prefill: rawStep,
        },
      ],
    };
  }

  // ── Unrecognised step: parser didn't understand the command ───────────────
  if (parsed.action === 'unknown') {
    return {
      type: 'unknown',
      summary: `Step not recognised: "${rawStep}"`,
      question: 'What do you want to do with this element?',
      options: [
        {
          label: 'Click it',
          preview: `Click ${rawStep}`,
          fixedSteps: [`Click ${rawStep}`],
        },
        {
          label: 'Assert it is visible',
          preview: `Assert ${rawStep} is visible`,
          fixedSteps: [`Assert ${rawStep} is visible`],
        },
        {
          label: 'Type into it',
          fixedSteps: null, custom: true, prefill: `Fill ${rawStep} with `,
        },
        {
          label: 'Choose from it (custom dropdown)',
          fixedSteps: null, custom: true, prefill: `Choose  from ${rawStep}`,
        },
      ],
    };
  }

  // ── Generic fallback ──────────────────────────────────────────────────────
  return {
    type: 'generic',
    summary: 'Step failed with an unexpected error',
    question: 'How would you like to handle this?',
    options: [
      {
        label: 'Let me type a replacement step',
        fixedSteps: null, custom: true, prefill: rawStep,
      },
    ],
  };
}

// Rewrites tests.json: comments out the old failing step and inserts the fix
function patchTestSteps(testId, rawStep, fixedSteps) {
  try {
    const filePath = path.join(__dirname, '../data/tests.json');
    const tests = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const test = tests.find(t => t.id === testId);
    if (!test) return;
    const idx = test.steps.indexOf(rawStep);
    if (idx === -1) return;
    const date = new Date().toISOString().split('T')[0];
    test.steps.splice(idx, 1,
      `// ❌ Commented by AI (${date}): ${rawStep}`,
      `// ✅ Corrected by AI (${date})`,
      ...fixedSteps
    );
    fs.writeFileSync(filePath, JSON.stringify(tests, null, 2));
  } catch (e) {
    console.error('patchTestSteps error:', e.message);
  }
}

// Pauses execution and waits for the user to respond via the UI
async function waitForUserFix(io, testId, rawStep, errorMessage) {
  const flow = generateDiagnosticFlow(rawStep, errorMessage);
  return new Promise((resolve) => {
    _pendingFixes.set(testId, resolve);
    io.emit('step-failed-interactive', { testId, rawStep, errorMessage, flow });
    // Auto-abort after 10 minutes if user never responds
    setTimeout(() => {
      if (_pendingFixes.has(testId)) {
        _pendingFixes.delete(testId);
        resolve({ action: 'abort' });
      }
    }, 10 * 60 * 1000);
  });
}

module.exports = { runTest, resolveUserFix, setAbortFlag };
