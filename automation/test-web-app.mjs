import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const TEST_PORT = Number(process.env.TEST_PORT || 3145);
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const SAVE_SHOTS = process.env.SAVE_TEST_SCREENSHOTS === '1';
const SHOT_DIR = SAVE_SHOTS ? path.join(os.tmpdir(), 'reclaim-e2e-shots') : null;

if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

async function waitForServer(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/impact`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server at ${url} did not become ready within ${timeoutMs}ms`);
}

async function apiJson(pathname, options = {}) {
  const res = await fetch(`${BASE_URL}${pathname}`, options);
  const data = await res.json();
  return { status: res.status, data };
}

async function maybeShot(page, name) {
  if (!SHOT_DIR) return;
  await page.screenshot({ path: path.join(SHOT_DIR, name) });
}

const srv = spawn('node', ['app/server.mjs'], {
  env: { ...process.env, PORT: String(TEST_PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
try {
  await waitForServer(BASE_URL);
  console.log(`Server listening on ${BASE_URL}`);

  const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch({
    ...(fs.existsSync(chromePath) ? { executablePath: chromePath } : {}),
    headless: true,
  });

  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Home page impact sync
  console.log('1. Verifying Home page dynamic stats...');
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  const homeKg = (await page.textContent('#homeStatKg')).trim();
  const homeOrgs = (await page.textContent('#homeStatOrgs')).trim();
  assert.equal(homeKg, '2,905 kg', 'Home stat should match computed delivered kg');
  assert.equal(homeOrgs, '7', 'Home verified orgs count should be 7');
  await maybeShot(page, '01-home.png');

  // 2. Browse Materials verification gate, category filter, distance sort, matcher, and details modal
  console.log('2. Verifying Browse Materials filters, verification gate, matcher, and details modal...');
  await page.click('#nav-browse');
  await page.waitForSelector('#materialsGrid .material-card');
  const initialCards = await page.locator('#materialsGrid .material-card').count();
  assert.equal(initialCards, 5, 'Browse should show exactly 5 Verified listings (hiding pending MAT-2026-0006)');

  await page.selectOption('#categoryFilter', 'Metals & Alloys');
  assert.equal(await page.locator('#materialsGrid .material-card').count(), 1, 'Category Metals & Alloys should match 1 item');

  await page.click('button:has-text("Clear Filters")');
  await page.selectOption('#distanceFilter', '25');
  const distances = await page.locator('#materialsGrid .material-card').evaluateAll((els) =>
    els.map((el) => Number(el.dataset.distance))
  );
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b), 'Distance filter should sort nearest first');
  await page.click('button:has-text("Clear Filters")');

  await page.click('button:has-text("Match My Project Needs")');
  await page.selectOption('#matchCategory', 'Metals & Alloys');
  await page.fill('#matchQty', '50');
  await page.selectOption('#matchDistance', '50');
  await page.click('button:has-text("Find Best Matches")');
  await page.waitForFunction(() => document.querySelector('#materialsGrid')?.innerText.includes('Match'));
  await page.click('#materialsGrid button:has-text("View Details")');
  await page.waitForSelector('#materialDetailModal:not(.hidden)');
  assert.ok((await page.textContent('#detailModalBody')).includes('Quality Inspection Record'));
  await page.click('#materialDetailModal button:has-text("Close")');
  await page.click('button:has-text("Clear Filters")');
  await maybeShot(page, '02-browse.png');

  // 3. Add Material form field bindings + Stock 7-column layout + Verification gate
  console.log('3. Verifying Add Material submission and Manage Stock 7-column table...');
  await page.click('#nav-add');
  await page.fill('#matName', 'Galvanized Cable Trays');
  await page.selectOption('#matCategory', 'Electrical & Cables');
  await page.fill('#matQty', '60');
  await page.selectOption('#matUnit', 'pieces');
  await page.fill('#matLocation', 'Whitefield Industrial Area');
  await page.fill('#matNotes', 'Unused perforated cable trays in 3m lengths.');
  await page.click('#addMaterialForm button[type="submit"]');

  await page.waitForSelector('#page-stock:not(.hidden)');
  await page.waitForFunction(() => document.querySelector('#stockTableBody')?.innerText.includes('Galvanized Cable Trays'));
  const stockCellCount = await page.locator('#stockTableBody tr').first().locator('td').count();
  const stockHeaderCount = await page.locator('#page-stock thead th').count();
  assert.equal(stockCellCount, stockHeaderCount, 'Stock table row cells must match 7 header columns');

  // Verify newly added item stays hidden from Browse until inspected
  const browseCheck = await apiJson('/api/materials?q=Galvanized+Cable+Trays');
  assert.equal(browseCheck.data.count, 0, 'Uninspected material must not appear in buyer Browse results');
  await maybeShot(page, '03-stock.png');

  // 4. Admin / Quality Inspector approves new item -> appears in Browse
  console.log('4. Verifying Admin Quality Inspection queue and approval...');
  await page.click('#nav-admin');
  await page.waitForSelector('#adminInspectionQueue button:has-text("Review Material")');
  await page.click('#adminInspectionQueue button:has-text("Review Material")');
  await page.waitForSelector('#inspectMaterialModal:not(.hidden)');
  await page.fill('#inspectNotes', 'Galvanized coating intact; verified count.');
  await page.click('#inspectMaterialModal button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('#adminInspectionQueue')?.innerText.includes('Galvanized Cable Trays'));

  const browseAfterInspect = await apiJson('/api/materials?q=Galvanized+Cable+Trays');
  assert.equal(browseAfterInspect.data.count, 1, 'Inspected & approved material must now appear in Browse');
  await maybeShot(page, '04-admin.png');

  // 5. Requests & Atomic Decrement (BUG-01 proof) + Idempotency guard
  console.log('5. Verifying Request approval atomic decrement & duplicate approval guard...');
  await page.click('#nav-requests');
  await page.waitForFunction(() => document.querySelector('#incomingRequests')?.innerText.includes('REQ-2026-0002'));
  const req2Card = page.locator('#incomingRequests .card', { hasText: 'REQ-2026-0002' });
  await req2Card.locator('button:has-text("Approve Request")').click();
  await page.waitForFunction(() => {
    const cards = Array.from(document.querySelectorAll('#incomingRequests .card'));
    const c = cards.find((el) => el.innerText.includes('REQ-2026-0002'));
    return c && c.innerText.includes('Reserved & Delivery Scheduled');
  });

  const stockAfterApprove = await apiJson('/api/stock');
  const steel = stockAfterApprove.data.items.find((m) => m.id === 'MAT-2026-0001');
  assert.equal(steel.availableQty, 30, 'Steel availableQty must decrement from 100 to 30');
  assert.equal(steel.reservedQty, 70, 'Steel reservedQty must increment from 0 to 70');

  const dupApprove = await apiJson('/api/requests/REQ-2026-0002/approve', { method: 'POST' });
  assert.equal(dupApprove.status, 409, 'Duplicate approval must be rejected with 409');

  await page.click('#tab-outgoing');
  assert.ok((await page.textContent('#outgoingRequests')).includes('REQ-2026-0002'), 'Buyer My Requests tab must show submitted requests');
  await maybeShot(page, '05-requests.png');

  // 6. Deliveries rendering, Mismatch reconciliation & Delivery Confirmation
  console.log('6. Verifying Deliveries tracker, Mismatch stock reconciliation, and Delivery confirm...');
  await page.click('#nav-deliveries');
  await page.waitForSelector('#deliveriesTableBody tr');
  const delRows = await page.locator('#deliveriesTableBody tr').count();
  assert.ok(delRows >= 5, 'Deliveries table should render seeded + newly approved deliveries');

  // Report mismatch on DEL-2026-0004 (Reclaimed Teak Wood Planks, 40 expected -> 38 received)
  const del4Row = page.locator('#deliveriesTableBody tr', { hasText: 'DEL-2026-0004' });
  await del4Row.locator('button:has-text("Report Mismatch")').click();
  await page.waitForSelector('#mismatchModal:not(.hidden)');
  assert.equal(await page.inputValue('#mismatchExpectedQty'), '40', 'Mismatch modal must display expected qty 40');
  await page.fill('#actualReceived', '38');
  await page.selectOption('#mismatchReason', 'shortage');
  await page.fill('#mismatchNotes', '2 planks damaged at loading bay, returned to supplier stock.');
  await page.click('#mismatchModal button[type="submit"]');
  await page.waitForFunction(() => {
    const row = Array.from(document.querySelectorAll('#deliveriesTableBody tr')).find((r) => r.innerText.includes('DEL-2026-0004'));
    return row && row.innerText.includes('Delivered') && row.innerText.includes('38 pieces');
  });

  const stockAfterMismatch = await apiJson('/api/stock');
  const teak = stockAfterMismatch.data.items.find((m) => m.id === 'MAT-2026-0004');
  assert.equal(teak.reservedQty, 0, 'Teak reservedQty must clear to 0');
  assert.equal(teak.deliveredQty, 38, 'Teak deliveredQty must record 38');
  assert.equal(teak.availableQty, 82, 'Teak availableQty must return 2 unshipped units (80 -> 82)');
  assert.equal(teak.listedQty, 120, 'Teak listedQty invariant must hold (82 + 0 + 38 = 120)');
  await maybeShot(page, '06-deliveries.png');

  // 7. Environmental Impact dynamic recalculation & CSV export
  console.log('7. Verifying Environmental Impact page & CSV export...');
  await page.click('#nav-impact');
  await page.waitForFunction(() => document.getElementById('impactStatKg')?.innerText.trim() !== '2,905 kg');
  const impactKgText = (await page.textContent('#impactStatKg')).trim();
  assert.equal(impactKgText, '3,589 kg', 'Impact kg must reflect 2,905 + 38*18 = 3,589 kg');
  assert.ok((await page.locator('#impactCategoryBars > div').count()) >= 4, 'Impact category bars should render dynamically');

  const csvRes = await fetch(`${BASE_URL}/api/impact/export`);
  assert.equal(csvRes.status, 200);
  const csvBody = await csvRes.text();
  assert.ok(csvBody.includes('DEL-2026-0004') && csvBody.includes('Total Reused (kg),3589'));
  await maybeShot(page, '07-impact.png');

  // 8. Scrum & Jira Hub verification (Board, Backlog, Sprints, Bug, Evidence, Audit)
  console.log('8. Verifying Scrum & Jira Hub across all 6 tabs...');
  await page.click('#nav-scrum');
  await page.waitForSelector('#column-todo .issue-card');
  const boardText = await page.textContent('#scrum-tab-board');
  assert.ok(boardText.includes('RECL-24') && boardText.includes('RECL-22'), 'Board cards must show Jira keys');

  // Transition RECL-24 To Do -> In Progress, then reset back to verified snapshot
  const recl24Card = page.locator('#column-todo .issue-card', { hasText: 'RECL-24' });
  await recl24Card.locator('button:has-text("Start")').click();
  await page.waitForFunction(() => document.getElementById('count-inprogress')?.innerText.trim() === '2');
  await page.click('button:has-text("Reset to Jira Snapshot")');
  await page.waitForFunction(() => document.getElementById('count-inprogress')?.innerText.trim() === '1');

  await page.click('#subnav-backlog');
  await page.waitForSelector('#backlogListContainer .backlog-item');
  assert.equal(await page.locator('#backlogListContainer .backlog-item').count(), 17, 'Backlog should list 16 stories + 1 bug');

  await page.click('#subnav-sprints');
  await page.waitForSelector('#sprintsCardsContainer .card');
  assert.ok((await page.textContent('#sprintsCardsContainer')).includes('RECL-22'));

  await page.click('#subnav-bug');
  await page.waitForFunction(() => document.getElementById('bugResolutionBadge')?.innerText.includes('Resolution: Done'));
  await page.fill('#simInitial', '100');
  await page.fill('#simRequested', '70');
  await page.click('button:has-text("Approve Reservation")');
  assert.ok((await page.textContent('#simResult')).includes('30 units'));

  await page.click('#subnav-evidence');
  await page.waitForSelector('#evidenceGridContainer .evidence-card');
  assert.equal(await page.locator('#evidenceGridContainer .evidence-card').count(), 10);
  const evidenceText = await page.textContent('#evidenceGridContainer');
  assert.ok(evidenceText.includes('RECL-25') && evidenceText.includes('Summary - ReClaim - Jira'));

  await page.click('#subnav-audit');
  await page.waitForSelector('#auditTableBody tr');
  await page.waitForFunction(() => document.getElementById('auditModeSummary')?.innerText.includes('PASS'));
  assert.equal(await page.locator('#auditTableBody tr').count(), 10, 'Audit table should show all 10 verified snapshot checks');
  await maybeShot(page, '08-scrum.png');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  console.log('\nALL E2E UI & API VERIFICATION CHECKS PASSED (0 page errors)!');
} finally {
  if (browser) await browser.close();
  srv.kill();
}
