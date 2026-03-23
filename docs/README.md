# Web Test Automation Framework

A natural language driven test automation framework for any web application. Write tests in plain English — no coding required.

---

## Quick Start

```bash
# 1. Clone the repo
git clone https://github.com/your-username/web-test-automation.git
cd web-test-automation

# 2. Install dependencies (also installs Playwright browsers)
npm install

# 3. Set up your config
copy data\config.example.json data\config.json   # Windows
cp data/config.example.json data/config.json      # Mac / Linux
# Then open data/config.json and fill in your credentials

# 4. Start the server
npm start

# 5. Open the dashboard
# http://localhost:3001
```

---

## First-Time Setup

### Configure credentials

Open `data/config.json` and fill in your application's login details:

```json
{
  "baseUrl": "https://your-app.example.com",
  "environment": [
    { "key": "email",    "value": "you@example.com" },
    { "key": "password", "value": "YourPassword" }
  ]
}
```

> `data/config.json` is in `.gitignore` — your credentials are never committed.

### Set up Global Setup steps (optional)

Global Setup is a sequence of steps that runs before every test (login, navigation, etc.). Configure it in the **Config** tab of the dashboard.

Example:
```
Navigate to {{baseUrl}}
Fill Email address with {{email}}
Fill Password with {{password}}
Click Sign in
Wait 3 seconds
Assert URL contains /dashboard
```

---

## Writing Tests

Tests are written as plain English steps, one per line.

### Navigation

| Step | Example |
|------|---------|
| `Navigate to [url]` | `Navigate to https://your-app.example.com` |
| `Navigate to [path]` | `Navigate to /settings` |
| `Open [url]` | `Open https://your-app.example.com` |
| `Go back` | `Go back` |
| `Reload page` | `Reload page` |

### Interacting with elements

| Step | Example |
|------|---------|
| `Click [element]` | `Click Login button` |
| `Click [selector]` | `Click #submitBtn` |
| `Fill [field] with [value]` | `Fill Email address with user@example.com` |
| `Type [value] into [field]` | `Type hello into Search` |
| `Select [value] from [field]` | `Select Monthly from Plan` |
| `Choose [value] from [field]` | `Choose Option A from CustomDropdown` |
| `Pick [value] from [selector]` | `Pick Option A from #dropdownId` |
| `Check [checkbox]` | `Check Terms and Conditions` |
| `Uncheck [checkbox]` | `Uncheck Subscribe to newsletter` |
| `Hover over [element]` | `Hover over Profile menu` |
| `Press [key]` | `Press Enter` |

### Conditional steps

| Step | Description | Example |
|------|-------------|---------|
| `Click [element] if exists` | Clicks only if the element is on the page | `Click Continue if exists` |
| `Click [element] if not contains [text]` | Clicks only if element does not already show that text | `Click #statusBadge if not contains Active` |
| `Fill [field] with [value] if visible` | Fills only if the field is visible | `Fill Search with hello if visible` |
| `Choose [value] from [field] if visible` | Chooses only if the field is visible | `Choose Option A from Menu if visible` |

### Assertions

| Step | Example |
|------|---------|
| `Assert [element] is visible` | `Assert Welcome message is visible` |
| `Assert [element] is not visible` | `Assert Error banner is not visible` |
| `Assert [element] contains [text]` | `Assert Status contains Active` |
| `Assert [element] equals [text]` | `Assert #statusLabel equals Completed` |
| `Verify URL contains [text]` | `Verify URL contains /dashboard` |
| `Assert URL contains [text]` | `Assert URL contains /settings` |
| `Assert page title is [text]` | `Assert page title is Dashboard` |
| `Check [field] contains [value]` | `Check Location_input contains New York` |
| `Check [field] equals [value]` | `Check #status equals Active` |

### Waiting

| Step | Example |
|------|---------|
| `Wait [n] seconds` | `Wait 3 seconds` |
| `Wait for [element]` | `Wait for Success message` |
| `Wait for URL contains [text]` | `Wait for URL contains /dashboard` |

### Utilities

| Step | Example |
|------|---------|
| `Take screenshot` | `Take screenshot` |
| `Clear [field]` | `Clear Search` |
| `Focus [element]` | `Focus Email address` |
| `Scroll to [element]` | `Scroll to Footer` |
| `Reload page` | `Reload page` |

---

## Data-Driven Tests

Run the same test steps across multiple rows of data from a CSV file.

### How it works

1. In the **Test Data** tab, upload a CSV or paste data directly
2. Use column names as `{VariableName}` tokens in your steps
3. The runner substitutes each row's values and runs the full step sequence once per row
4. Each row starts with a clean browser session — no state leaks between rows

### Example CSV

```
Username,Role,ExpectedPage
admin@example.com,Admin,/admin-panel
user@example.com,User,/dashboard
guest@example.com,Guest,/limited-view
```

### Steps using the variables

```
Navigate to /login
Fill Email address with {Username}
Fill Password with {{password}}
Click Sign in
Wait 3 seconds
Assert URL contains {ExpectedPage}
```

The test runs 3 times — once per row — substituting `{Username}`, `{Role}`, and `{ExpectedPage}` automatically.

### Variable token types

| Token | Source | Example |
|-------|--------|---------|
| `{ColumnName}` | Current CSV row | `{Username}`, `{Region}` |
| `{{email}}` | Environment variable (Config tab) | Login credentials |
| `{{password}}` | Environment variable (Config tab) | Login credentials |
| `{{baseUrl}}` | Base URL from Config tab | App root URL |

---

## Snippets

Snippets are reusable blocks of steps. Define them once, reference them with `##SnippetName`.

### Example

Define a **Login** snippet:
```
Navigate to {{baseUrl}}
Fill Email address with {{email}}
Fill Password with {{password}}
Click Sign in
Wait 3 seconds
Assert URL contains /dashboard
```

Use it in any test:
```
##Login
Navigate to /settings
Assert Account Settings is visible
```

Snippets can reference other snippets (up to 10 levels deep).

### Suggested snippets to create for your app

| Snippet name | What it does |
|---|---|
| `##Login` | Navigate to app → fill credentials → sign in → wait for dashboard |
| `##Logout` | Click user menu → click Sign out → wait |
| `##App Setup` | Login + configure any required dropdowns or context |

---

## Selectors

The framework finds elements using multiple strategies in this order:

1. **CSS selectors** — `#id`, `.class`, `[attribute=value]`
2. **Text content** — `Login button`, `Sign in`
3. **Labels** — `Email address` finds the input associated with that label
4. **Placeholders** — `Search...` finds the input with that placeholder
5. **ARIA roles** — `button`, `link`, `checkbox`

### Tips

- Prefer `#id` selectors when elements have stable IDs — they are fastest and most reliable
- For custom dropdowns (Kendo, Select2, etc.) use `Choose` instead of `Select`
- For fixed-list dropdowns where typing breaks the filter use `Pick`
- Passwords and secrets are automatically masked in logs for any field whose name contains `password`, `secret`, `token`, or `pin`

---

## Environment Variables

Set in the **Config** tab under **Environment Variables**. Referenced in steps as `{{variableName}}`.

| Variable | Purpose |
|---|---|
| `email` | Login email — `{{email}}` |
| `password` | Login password — `{{password}}` |
| `baseUrl` | Override the default base URL — `{{baseUrl}}` |

Add any variable you need (e.g. `{{apiKey}}`, `{{tenant}}`) and reference it the same way.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| Element not found | Wrong selector or element not loaded | Add `Wait 2 seconds` before the step, or use `Wait for [element]` |
| Assertions pass before page loads | Page still rendering | Add `Wait 3 seconds` after navigation before asserting |
| Login fails on row 2+ of data-driven test | Previous row left browser logged in | The framework clears cookies and storage between rows automatically |
| Password visible in logs | Field name doesn't contain "password" | Rename the field to include "password" or "secret" |
| Custom dropdown not selecting | Typing closes the dropdown | Use `Pick` instead of `Choose` |
| `Choose` not filtering correctly | Dropdown requires exact match | Try `Select` (native) or `Pick` (fixed list) |

---

## Project Structure

```
web-test-automation/
├── src/
│   ├── server.js              # Express + Socket.IO server
│   └── test-runner.js         # Playwright test execution engine
├── data/                      # Your local data — gitignored
│   ├── config.json            # Your credentials and base URL  (gitignored)
│   ├── tests.json             # Your saved tests               (gitignored)
│   ├── snippets.json          # Your saved snippets            (gitignored)
│   ├── config.example.json    # Template — copy to config.json
│   ├── tests.example.json     # Template — copy to tests.json
│   └── snippets.example.json  # Template — copy to snippets.json
├── public/
│   └── index.html             # React dashboard UI
├── reports/                   # Generated test output — gitignored
│   └── screenshots/           # Failure screenshots
├── docs/
│   └── README.md
├── server.js                  # Entry point shortcut
├── package.json
└── .gitignore
```

---

## Getting Started on a New Machine

```bash
git clone https://github.com/your-username/web-test-automation.git
cd web-test-automation
npm install

# Windows
copy data\config.example.json data\config.json
copy data\tests.example.json data\tests.json
copy data\snippets.example.json data\snippets.json

# Mac / Linux
cp data/config.example.json data/config.json
cp data/tests.example.json data/tests.json
cp data/snippets.example.json data/snippets.json

# Edit data/config.json — add your app URL and credentials
npm start
# Open http://localhost:3001
```
