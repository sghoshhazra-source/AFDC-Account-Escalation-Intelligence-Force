const statusSummary = document.getElementById('statusSummary');
const org62StatusSummary = document.getElementById('org62StatusSummary');
const orgcsStatusSummary = document.getElementById('orgcsStatusSummary');
const statusLatency = document.getElementById('statusLatency');
const refreshLabel = document.getElementById('refreshLabel');
const testConnectionButton = document.getElementById('testConnection');
const refreshDataButton = document.getElementById('refreshData');
const themeToggle = document.getElementById('themeToggle');
const globalClaudeApiKeyInput = document.getElementById('globalClaudeApiKey');
const issueClustersButton = document.getElementById('issueClusters');
const issueClusterOutput = document.getElementById('issueClusterOutput');
const clusterTrendChart = document.getElementById('clusterTrendChart');
// References to dashboard control elements.
const tabButtons = document.querySelectorAll('.dashboard-tab');
const topButtons = document.querySelectorAll('.top-button');
const scopeButtons = document.querySelectorAll('.scope-button');
const timeRangeSelect = document.getElementById('timeRangeSelect');
const dashboardTableHeader = document.getElementById('dashboardTableHeader');
const dashboardTableBody = document.getElementById('dashboardTableBody');
const drawerOverlay = document.getElementById('drawerOverlay');
const detailDrawer = document.getElementById('detailDrawer');
const drawerTitle = document.getElementById('drawerTitle');
const drawerContent = document.getElementById('drawerContent');
const drawerClose = document.getElementById('drawerClose');

let lastAuthStatus = {};
let lastQueryRecords = [];
let lastQueryMeta = null;

const NON_JP_FILTER = "Preferred_Shift__c != 'JP' AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'";

// The non-JP filter fields (Preferred_Shift__c, support_available_timezone__c)
// exist on the Case object ONLY in orgcs — NOT in org62. Applying them to an
// org62 Case query throws INVALID_FIELD. So the filter is appended only for
// orgcs; org62 Case queries omit it entirely. Returns an AND-prefixed clause
// ready to splice into a WHERE, or '' for org62.
function nonJpAndClause(orgName) {
  return orgName === 'orgcs' ? `\n  AND ${NON_JP_FILTER}` : '';
}

// Max number of IDs inlined into a single IN(...) clause. Larger candidate sets
// are split into batches and queried across multiple round-trips, then the
// results are aggregated in JS — nothing is silently truncated.
const SOQL_IN_BATCH_SIZE = 200;

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function toIdList(ids) {
  return ids.map((id) => `'${id}'`).join(',');
}

// Run an IN(...)-driven query across ID batches and concatenate all records.
// `buildBatchQuery(idList)` receives the quoted, comma-joined ID list for one
// batch and returns the SOQL to run for it.
async function runBatchedInQuery(ids, orgName, buildBatchQuery) {
  const batches = chunkArray(ids, SOQL_IN_BATCH_SIZE);
  const all = [];
  for (const batch of batches) {
    const records = await runQuery(buildBatchQuery(toIdList(batch)), orgName);
    all.push(...records);
  }
  return all;
}

function formatLocalTime(timestamp) {
  return new Date(timestamp).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function getSelectedTabName() {
  return document.querySelector('.dashboard-tab.active')?.dataset.tab || 'Agentforce';
}

function getSelectedScope() {
  // Return the currently selected scope button value.
  // Used to apply All Accounts / Momentum / Red Accounts filters.
  return document.querySelector('.scope-button.active')?.dataset.scope || 'allAccounts';
}

function getSelectedLimit() {
  // Return the currently selected top-N limit from the top buttons.
  return Number(document.querySelector('.top-button.active')?.dataset.limit) || 10;
}

function getSelectedTimeRange() {
  // Return the currently selected time range for dynamic queries.
  // This value is used in queries such as Sev1 Leaders to switch
  // between LAST_N_DAYS:7, LAST_N_DAYS:30, and LAST_N_DAYS:90.
  return Number(timeRangeSelect?.value || 7);
}

function getActiveProductClause(tabName, orgName) {
  if (tabName === 'Agentforce') {
    return orgName === 'org62'
      ? "Product_Topic__r.Name LIKE '%Agentforce%'"
      : "(Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')";
  }

  return orgName === 'org62'
    ? "Product_Topic__r.Name LIKE '%Data Cloud%'"
    : "(Cloud__c LIKE '%Data Cloud%' OR Project__c LIKE '%Data Cloud%')";
}

function chooseAuthorizedOrgName(status) {
  if (status?.activeOrg) return status.activeOrg;
  if (status?.org62Status?.authorized) return 'org62';
  if (status?.orgcsStatus?.authorized) return 'orgcs';
  return null;
}

function getOrgBaseUrl(orgName) {
  if (orgName === 'org62') return 'https://org62.lightning.force.com';
  if (orgName === 'orgcs') return 'https://orgcs.lightning.force.com';
  return null;
}

function getScopeFilter(scope, orgName) {
  if (scope === 'momentum') {
    return "Account.AX_Momentum_Account__c = 'Approved'";
  }
  // Red Accounts is NOT a Case WHERE filter — the `Open_Red_Account__c` field
  // does not exist. Red accounts live on the `Red_Account__x` external object and
  // are resolved via a separate two-step flow (see refreshRedAccounts).
  return '';
}

function buildAccountIdsQuery(orgName, tabName) {
  // Step 1 of the Red Accounts flow: collect the AccountIds of cases matching the
  // active product tab (plus the non-JP filter on orgcs). These Ids are then used
  // to look up red-account status on the Red_Account__x external object.
  const filter = getActiveProductClause(tabName, orgName);
  return `SELECT AccountId
FROM Case
WHERE ${filter}${nonJpAndClause(orgName)}`;
}

// ---------------------------------------------------------------------------
// Total Risk Accounts (P1) — load-once account-ID layer
//
// Renewal_Risk_Assessment__c lives ONLY in org62, and its Account_ID__c is a
// plain text field, so it cannot be semi-joined against Case in SOQL. The flow
// is therefore two-step and driven entirely by account IDs collected up front:
//
//   1. Fetch the Agentforce AND Data Cloud case account IDs from org62 in a
//      SINGLE query per time window, and cache them. Switching product tab is
//      then a pure JS filter over that cache — no re-query. The only thing that
//      re-fetches is the time-window dropdown (7 / 30 / 90 days).
//   2. Narrow those IDs by the selected scope (All / Momentum / Red), then feed
//      them into COUNT_DISTINCT against Renewal_Risk_Assessment__c on org62.
//
// Note: Momentum (Account.AX_Momentum_Account__c) and Red (Red_Account__x) are
// OrgCS-only signals, whereas the risk object is org62-only. When one of those
// scopes is active we intersect the org62 risk-case IDs with the OrgCS scope
// IDs; if OrgCS is unavailable the KPI degrades gracefully rather than crashing.
// ---------------------------------------------------------------------------

// Cache of org62 case account IDs keyed by time window. Each entry holds the IDs
// (and account names) split by product tab, so a tab switch never re-queries.
const riskCaseAccountCache = new Map();

function classifyProductTab(productName) {
  const name = (productName || '').toLowerCase();
  if (name.includes('agentforce')) return 'Agentforce';
  if (name.includes('data cloud')) return 'Data Cloud';
  return null;
}

function buildRiskCaseAccountIdsQuery(timeRange) {
  // Single org62 query pulling BOTH product tabs' account IDs (plus names) for
  // the selected time window. Split by product in JS via classifyProductTab.
  // NOTE: runs on org62, so it MUST NOT include the non-JP filter — those Case
  // fields only exist in orgcs and would throw INVALID_FIELD here.
  return `SELECT AccountId, Account.Name, Product_Topic__r.Name
FROM Case
WHERE (Product_Topic__r.Name LIKE '%Agentforce%' OR Product_Topic__r.Name LIKE '%Data Cloud%')
  AND CreatedDate = LAST_N_DAYS:${timeRange}`;
}

async function loadRiskCaseAccounts(timeRange) {
  // Load once per time window, then serve from cache for tab/scope switches.
  if (riskCaseAccountCache.has(timeRange)) {
    return riskCaseAccountCache.get(timeRange);
  }

  const records = await runQuery(buildRiskCaseAccountIdsQuery(timeRange), 'org62');
  const buckets = {
    Agentforce: new Map(),
    'Data Cloud': new Map()
  };

  records.forEach((record) => {
    const accountId = record.AccountId;
    if (!accountId) return;
    const productName = record.Product_Topic__r?.Name;
    const tab = classifyProductTab(productName);
    if (!tab) return;
    // Map keyed by AccountId de-dupes while preserving the account name.
    buckets[tab].set(accountId, record.Account?.Name || '');
  });

  riskCaseAccountCache.set(timeRange, buckets);
  console.log('[dashboard] loaded risk case accounts', {
    timeRange,
    agentforce: buckets.Agentforce.size,
    dataCloud: buckets['Data Cloud'].size
  });
  return buckets;
}

async function resolveMomentumAccountIds(candidateIds) {
  // Momentum is an OrgCS-only signal. Intersect the candidate (org62 risk-case)
  // IDs with OrgCS momentum-approved accounts. Batched across IN(...) chunks so
  // large candidate sets are fully covered, not truncated.
  if (!candidateIds.length) return [];
  const records = await runBatchedInQuery(candidateIds, 'orgcs', (idList) => `SELECT Id
FROM Account
WHERE AX_Momentum_Account__c = 'Approved'
  AND Id IN (${idList})`);
  return records.map((record) => record.Id).filter(Boolean);
}

async function resolveRedAccountIds(candidateIds) {
  // Red accounts live on the OrgCS Red_Account__x external object, keyed by the
  // Account Id in Red_Account__c. Intersect against the candidate IDs, batched
  // across IN(...) chunks.
  if (!candidateIds.length) return [];
  const records = await runBatchedInQuery(candidateIds, 'orgcs', (idList) => `SELECT Red_Account__c
FROM Red_Account__x
WHERE Red_Account__c IN (${idList})`);
  return records.map((record) => record.Red_Account__c).filter(Boolean);
}

async function getScopedRiskAccountIds(tabName, scope, timeRange) {
  // Resolve the final account-ID set for the risk KPI: start from the cached
  // org62 case IDs for the active product tab, then narrow by scope.
  const buckets = await loadRiskCaseAccounts(timeRange);
  const baseIds = [...(buckets[tabName]?.keys() || [])];

  if (scope === 'momentum') {
    return resolveMomentumAccountIds(baseIds);
  }
  if (scope === 'redAccounts') {
    return resolveRedAccountIds(baseIds);
  }
  return baseIds;
}

async function countDistinctRiskAccounts(accountIds) {
  // Step 2: distinct risk accounts across the supplied IDs (org62). Batched:
  // the account-ID batches are disjoint, so each risk account falls in exactly
  // one batch and the per-batch COUNT_DISTINCT values sum to the true total.
  if (!accountIds.length) return 0;
  const records = await runBatchedInQuery(accountIds, 'org62', (idList) => `SELECT COUNT_DISTINCT(Account_ID__c) riskAccts
FROM Renewal_Risk_Assessment__c
WHERE At_Risk_Status__c != null
  AND Account_ID__c IN (${idList})`);
  return records.reduce((sum, r) => sum + (r.riskAccts || 0), 0);
}

async function fetchRiskDetailRows(accountIds, topN) {
  // Drill-down: top-N risk assessment rows for the scoped accounts (org62).
  // Batched over IN(...) chunks, then merged and re-sorted in JS so the global
  // top-N (by Assessment_Date__c desc) is correct across batches. Top N controls
  // only how many rows appear on drill-down — not the KPI number.
  if (!accountIds.length) return [];
  const rows = await runBatchedInQuery(accountIds, 'org62', (idList) => `SELECT Id, Name, Account_ID__c, Account_Name__c,
       At_Risk_Status__c, At_Risk_Attrition_Reason__c,
       Key_Risk_Category__c, Final_Risk_Cat__c,
       Reason_Code__c, Sub_Reason_Code__c,
       Risk_Detail__c, Attrition_Amount__c,
       Assessment_Date__c, Assessment_Status__c
FROM Renewal_Risk_Assessment__c
WHERE Account_ID__c IN (${idList})
  AND At_Risk_Status__c != null
ORDER BY Assessment_Date__c DESC
LIMIT ${topN}`);

  // Each batch is capped at topN; merge and re-sort to get the global topN.
  rows.sort((a, b) => String(b.Assessment_Date__c || '').localeCompare(String(a.Assessment_Date__c || '')));
  return rows.slice(0, topN);
}

async function refreshRiskKpi() {
  // Update the "Total Risk Accounts" KPI card from the current tab / scope /
  // time-window selection. Fails soft: the card shows an em dash on error.
  const valueEl = document.getElementById('riskKpiValue');
  if (!valueEl) return;

  const tabName = getSelectedTabName();
  const scope = getSelectedScope();
  const timeRange = getSelectedTimeRange();

  valueEl.textContent = '…';
  try {
    const accountIds = await getScopedRiskAccountIds(tabName, scope, timeRange);
    if (!accountIds.length) {
      valueEl.textContent = '0';
      return;
    }
    const count = await countDistinctRiskAccounts(accountIds);
    valueEl.textContent = String(count);
    console.log('[dashboard] risk KPI', { tabName, scope, timeRange, count, ids: accountIds.length });
  } catch (error) {
    console.error('[dashboard] refreshRiskKpi error', error);
    valueEl.textContent = '—';
    valueEl.title = `Risk count unavailable: ${error.message}`;
  }
}

async function showRiskDetails() {
  // Drill-down for the Total Risk Accounts card: distinct account count + the
  // top-N risk assessment rows for the current scope.
  const tabName = getSelectedTabName();
  const scope = getSelectedScope();
  const timeRange = getSelectedTimeRange();
  const topN = getSelectedLimit();

  openDetailsDrawer('Total Risk Accounts', '<div class="drawer-section"><p>Loading risk assessment details…</p></div>');
  try {
    const accountIds = await getScopedRiskAccountIds(tabName, scope, timeRange);
    if (!accountIds.length) {
      drawerContent.innerHTML = '<div class="drawer-section"><p>No matching accounts for the current filters.</p></div>';
      return;
    }
    const records = await fetchRiskDetailRows(accountIds, topN);
    const distinctAccounts = new Set(records.map((r) => r.Account_ID__c).filter(Boolean)).size;
    lastQueryRecords = records;
    lastQueryMeta = { queryName: 'totalRiskAccounts', orgName: 'org62' };
    const summary = `<div class="drawer-section"><p class="drawer-text">Distinct risk accounts in view: <strong>${distinctAccounts}</strong> · showing top ${topN} assessments (${tabName} | ${scope}).</p></div>`;
    drawerContent.innerHTML = summary + renderDrawerRecords('Total Risk Accounts', records, lastQueryMeta);
    wireDrawerRows();
  } catch (error) {
    console.error('[dashboard] showRiskDetails error', error);
    drawerContent.innerHTML = `<div class="drawer-section"><p>Could not load risk details: ${error.message}</p></div>`;
  }
}

// ---------------------------------------------------------------------------
// KPI strip (P2–P5) — Case-level counts
//
// Unlike the risk KPI (org62-only), these run against the auto-detected active
// org and use the org-appropriate product clause. Each reacts to the same
// tab / scope / time-window selection:
//   - Open Cases (P2):        distinct accounts with open cases
//   - Sev1 Leaders (P3):      distinct accounts with a Sev1 in the last N days
//   - No Update Cases:        open cases with no email (3d) / comment (2d)
//   - Most Escalated (P5):    distinct accounts currently escalated
//
// Scope (All / Momentum / Red) is applied as an extra Case predicate:
//   - Momentum: Account.AX_Momentum_Account__c = 'Approved' (orgcs-only field)
//   - Red:      two-step — resolve red account IDs on Red_Account__x (orgcs),
//               then filter AccountId IN (...). Cached per org+tab.
// Momentum/Red are orgcs signals; if the active org is org62 those scopes fail
// soft (card shows an em dash with the error in its tooltip).
// ---------------------------------------------------------------------------

// Cache of resolved red-account IDs keyed by `${orgName}:${tabName}`, cleared on
// manual refresh alongside riskCaseAccountCache.
const redAccountIdCache = new Map();

async function getRedAccountIdsForCases(orgName, tabName) {
  const key = `${orgName}:${tabName}`;
  if (redAccountIdCache.has(key)) return redAccountIdCache.get(key);

  // Step 1: active-org case account IDs for the current product tab (full set —
  // resolveRedAccountIds batches its own IN queries, so no truncation here).
  const caseRecords = await runQuery(buildAccountIdsQuery(orgName, tabName), orgName);
  const accountIds = [...new Set(
    caseRecords.map((record) => record.AccountId).filter(Boolean)
  )];

  // Step 2: which of those are red (Red_Account__x lives on orgcs).
  const redIds = accountIds.length ? await resolveRedAccountIds(accountIds) : [];
  redAccountIdCache.set(key, redIds);
  return redIds;
}

// Scope resolution returns an ARRAY of WHERE predicates ("scope batches"). Most
// scopes yield a single predicate; the Red-account scope yields one predicate
// per ID batch so a large red-account set is covered across multiple queries
// rather than truncated. Callers run their query once per batch and aggregate.
// A batch value of '' means "no extra predicate" (All Accounts).
async function resolveScopeBatches(orgName, tabName, scope) {
  if (scope === 'momentum') {
    return ["Account.AX_Momentum_Account__c = 'Approved'"];
  }
  if (scope === 'redAccounts') {
    const redIds = await getRedAccountIdsForCases(orgName, tabName);
    if (!redIds.length) return ['AccountId = null']; // deterministically yields 0
    return chunkArray(redIds, SOQL_IN_BATCH_SIZE)
      .map((batch) => `AccountId IN (${toIdList(batch)})`);
  }
  return [''];
}

function appendScope(clause) {
  return clause ? `\n  AND ${clause}` : '';
}

function buildOpenCasesCountQuery(orgName, tabName, scopeClause) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT COUNT_DISTINCT(AccountId) c
FROM Case
WHERE IsClosed = false
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}`;
}

function buildSev1CountQuery(orgName, tabName, timeRange, scopeClause) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT COUNT_DISTINCT(AccountId) c
FROM Case
WHERE Severity_Level__c = 'Level 1 - Critical'
  AND CreatedDate = LAST_N_DAYS:${timeRange}
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}`;
}

function buildNoUpdateCountQuery(orgName, tabName, scopeClause) {
  // Label says 5 days; the underlying query uses 3 days for emails and 2 for
  // comments, per queries.md.
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT COUNT(Id) c
FROM Case
WHERE IsClosed = false
  AND ${product}${nonJpAndClause(orgName)}
  AND Id NOT IN (SELECT ParentId FROM EmailMessage WHERE MessageDate >= LAST_N_DAYS:3)
  AND Id NOT IN (SELECT ParentId FROM CaseComment WHERE CreatedDate >= LAST_N_DAYS:2)${appendScope(scopeClause)}`;
}

function buildEscalationsCountQuery(orgName, tabName, scopeClause) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT COUNT_DISTINCT(AccountId) c
FROM Case
WHERE IsEscalated = true
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}`;
}

// Drill-down (top-N) queries for each KPI card.
function buildOpenCasesDetailQuery(orgName, tabName, scopeClause, topN) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
WHERE IsClosed = false
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${topN}`;
}

function buildSev1DetailQuery(orgName, tabName, timeRange, scopeClause, topN) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT AccountId, Account.Name, COUNT(Id) sev1Count
FROM Case
WHERE Severity_Level__c = 'Level 1 - Critical'
  AND CreatedDate = LAST_N_DAYS:${timeRange}
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${topN}`;
}

function buildNoUpdateDetailQuery(orgName, tabName, scopeClause, topN) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT Id, CaseNumber, Subject, Status, Priority, OwnerId, CreatedDate
FROM Case
WHERE IsClosed = false
  AND ${product}${nonJpAndClause(orgName)}
  AND Id NOT IN (SELECT ParentId FROM EmailMessage WHERE MessageDate >= LAST_N_DAYS:3)
  AND Id NOT IN (SELECT ParentId FROM CaseComment WHERE CreatedDate >= LAST_N_DAYS:2)${appendScope(scopeClause)}
ORDER BY CreatedDate ASC
LIMIT ${topN}`;
}

function buildEscalationsDetailQuery(orgName, tabName, scopeClause, topN) {
  const product = getActiveProductClause(tabName, orgName);
  return `SELECT AccountId, Account.Name, COUNT(Id) escCases
FROM Case
WHERE IsEscalated = true
  AND ${product}${nonJpAndClause(orgName)}${appendScope(scopeClause)}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${topN}`;
}

// Registry tying each KPI card to its count element, count builder, and
// drill-down builder. Keyed by the card's data-detail value.
const CASE_KPI_REGISTRY = {
  'Accounts with Most Open Cases': {
    elId: 'openCasesKpiValue',
    count: (org, tab, scopeClause) => buildOpenCasesCountQuery(org, tab, scopeClause),
    detail: (org, tab, scopeClause, timeRange, topN) => buildOpenCasesDetailQuery(org, tab, scopeClause, topN)
  },
  'Sev1 Leaders': {
    elId: 'sev1KpiValue',
    count: (org, tab, scopeClause, timeRange) => buildSev1CountQuery(org, tab, timeRange, scopeClause),
    detail: (org, tab, scopeClause, timeRange, topN) => buildSev1DetailQuery(org, tab, timeRange, scopeClause, topN)
  },
  'No Update Cases': {
    elId: 'noUpdateKpiValue',
    count: (org, tab, scopeClause) => buildNoUpdateCountQuery(org, tab, scopeClause),
    detail: (org, tab, scopeClause, timeRange, topN) => buildNoUpdateDetailQuery(org, tab, scopeClause, topN)
  },
  'Most Escalated Accounts': {
    elId: 'escalationsKpiValue',
    count: (org, tab, scopeClause) => buildEscalationsCountQuery(org, tab, scopeClause),
    detail: (org, tab, scopeClause, timeRange, topN) => buildEscalationsDetailQuery(org, tab, scopeClause, topN)
  }
};

async function updateCountKpi(elId, orgName, kpi, tabName, scopeBatches, timeRange) {
  // Run the KPI's count query once per scope batch and sum. Scope batches are
  // disjoint AccountId sets (or a single all-accounts batch), so the per-batch
  // counts add up to the true total without double-counting.
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = '…';
  el.title = '';
  try {
    let total = 0;
    for (const scopeClause of scopeBatches) {
      const soql = kpi.count(orgName, tabName, scopeClause, timeRange);
      const records = await runQuery(soql, orgName);
      total += records?.[0]?.c ?? 0;
    }
    el.textContent = String(total);
  } catch (error) {
    console.error('[dashboard] updateCountKpi error', { elId, error });
    el.textContent = '—';
    el.title = error.message;
  }
}

async function refreshKpiStrip() {
  // Refresh every KPI card from the current tab / scope / time-window state.
  refreshRiskKpi();

  const orgName = chooseAuthorizedOrgName(lastAuthStatus);
  if (!orgName) return;

  const tabName = getSelectedTabName();
  const scope = getSelectedScope();
  const timeRange = getSelectedTimeRange();

  // Update the Sev1 card's window label.
  const sev1Meta = document.getElementById('sev1KpiMeta');
  if (sev1Meta) sev1Meta.textContent = `Last ${timeRange} days`;

  // Resolve the scope batches once (red-account IDs are cached), then feed them
  // to every count query. If scope resolution fails, mark the case KPIs unknown.
  let scopeBatches = [''];
  try {
    scopeBatches = await resolveScopeBatches(orgName, tabName, scope);
  } catch (error) {
    console.error('[dashboard] scope resolution failed', error);
    Object.values(CASE_KPI_REGISTRY).forEach(({ elId }) => {
      const el = document.getElementById(elId);
      if (el) { el.textContent = '—'; el.title = error.message; }
    });
    return;
  }

  Object.values(CASE_KPI_REGISTRY).forEach((kpi) => {
    updateCountKpi(kpi.elId, orgName, kpi, tabName, scopeBatches, timeRange);
  });
}

function rankDetailRows(detailKey, rows) {
  // Re-rank merged detail rows so the global top-N is correct after batching.
  // The sort key matches each KPI's ORDER BY.
  if (detailKey === 'Accounts with Most Open Cases') {
    return rows.sort((a, b) => (b.openCases || 0) - (a.openCases || 0));
  }
  if (detailKey === 'Sev1 Leaders') {
    return rows.sort((a, b) => (b.sev1Count || 0) - (a.sev1Count || 0));
  }
  if (detailKey === 'Most Escalated Accounts') {
    return rows.sort((a, b) => (b.escCases || 0) - (a.escCases || 0));
  }
  if (detailKey === 'No Update Cases') {
    // ORDER BY CreatedDate ASC (oldest-stale first).
    return rows.sort((a, b) => String(a.CreatedDate || '').localeCompare(String(b.CreatedDate || '')));
  }
  return rows;
}

async function showCaseKpiDetails(detailKey) {
  // Drill-down for a Case-level KPI card: run its top-N query and render rows.
  const kpi = CASE_KPI_REGISTRY[detailKey];
  const orgName = chooseAuthorizedOrgName(lastAuthStatus);
  if (!kpi || !orgName) {
    openDetailsDrawer(detailKey, '<div class="drawer-section"><p>No authenticated org available. Run the connection test first.</p></div>');
    return;
  }

  const tabName = getSelectedTabName();
  const scope = getSelectedScope();
  const timeRange = getSelectedTimeRange();
  const topN = getSelectedLimit();

  openDetailsDrawer(detailKey, '<div class="drawer-section"><p>Loading details…</p></div>');
  try {
    const scopeBatches = await resolveScopeBatches(orgName, tabName, scope);
    // Run the top-N detail query per scope batch, then merge. Each batch is
    // capped at topN, so we re-rank the merged rows to get the global top-N.
    // Scope batches are disjoint AccountId sets, so grouped rows never collide.
    let merged = [];
    for (const scopeClause of scopeBatches) {
      const soql = kpi.detail(orgName, tabName, scopeClause, timeRange, topN);
      const records = await runQuery(soql, orgName);
      merged.push(...records);
    }
    const ranked = rankDetailRows(detailKey, merged).slice(0, topN);
    lastQueryRecords = ranked;
    lastQueryMeta = { queryName: detailKey, orgName };
    drawerContent.innerHTML = renderDrawerRecords(detailKey, ranked, lastQueryMeta);
    wireDrawerRows();
  } catch (error) {
    console.error('[dashboard] showCaseKpiDetails error', { detailKey, error });
    drawerContent.innerHTML = `<div class="drawer-section"><p>Could not load details: ${error.message}</p></div>`;
  }
}

function buildQuery(orgName, scope, topN, timeRange) {
  // Build the SOQL query from current dashboard state.
  // This query is driven by:
  // - the selected product tab (Agentforce / Data Cloud)
  // - the selected account scope (All Accounts / Momentum / Red Accounts)
  // - the selected time window (Last 7/30/90 days)
  // - the current top-N selection
  // The time range is used to support panels such as "Sev1 Leaders (Past N days)"
  // by switching the LAST_N_DAYS clause based on user choice.
  const tabName = getSelectedTabName();
  const filter = getActiveProductClause(tabName, orgName);
  const scopeFilter = getScopeFilter(scope, orgName);

  const baseWhere = `WHERE IsClosed = false
  AND ${filter}${nonJpAndClause(orgName)}
  AND CreatedDate = LAST_N_DAYS:${timeRange}` + (scopeFilter ? `\n  AND ${scopeFilter}` : '');

  return `SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
${baseWhere}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${topN}`;
}

function updateRefreshTime() {
  refreshLabel.textContent = formatLocalTime(new Date().toISOString());
}

function updatePanelSummary(topN, timeRange) {
  const panelTitle = document.getElementById('panelTitle');
  const panelFilters = document.getElementById('panelFilters');
  if (!panelTitle || !panelFilters) return;

  const scopeLabelMap = {
    allAccounts: 'All Accounts',
    momentum: 'Momentum',
    redAccounts: 'Red Accounts'
  };

  const scopeLabel = scopeLabelMap[getSelectedScope()] || 'All Accounts';
  panelTitle.textContent = 'Top accounts by open cases — Top ' + topN;
  panelFilters.textContent = `Filters: ${getSelectedTabName()} | ${scopeLabel} | Top ${topN} | ${timeRange}d`;
}

// The dashboard refresh logic uses the currently selected time range
// to generate the SOQL time filter in the query builder.
// This enables panels like "Sev1 Leaders (Past N days)" to adapt
// automatically when the user switches between 7/30/90 days.

function loadSavedClaudeKey() {
  chrome.storage.local.get('claudeApiKey', (data) => {
    if (data?.claudeApiKey) {
      globalClaudeApiKeyInput.value = data.claudeApiKey;
      console.log('[dashboard] loaded saved Claude API key');
    }
  });
}

function saveClaudeKey(value) {
  chrome.storage.local.set({ claudeApiKey: value }, () => {
    console.log('[dashboard] saved Claude API key');
  });
}

function formatValue(value) {
  if (value == null) return '';
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

function setLoadingState(isLoading) {
  if (isLoading) {
    dashboardTableBody.innerHTML = '<tr><td colspan="5">Refreshing data…</td></tr>';
  }
}

function renderClusterTrendChart(clusterData) {
  clusterTrendChart.innerHTML = '';
  if (!Array.isArray(clusterData) || clusterData.length === 0) {
    clusterTrendChart.textContent = 'No cluster trend data available.';
    return;
  }

  const totalCount = clusterData.reduce((sum, item) => sum + (item.count || 0), 0) || 1;
  clusterData.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'cluster-row';

    const label = document.createElement('div');
    label.className = 'cluster-label';
    label.textContent = item.theme || item.label || 'Unknown theme';

    const barWrapper = document.createElement('div');
    barWrapper.className = 'cluster-bar-wrapper';

    const bar = document.createElement('div');
    bar.className = 'cluster-bar';
    const width = Math.max(6, Math.min(100, Math.round(((item.count || 0) / totalCount) * 100)));
    bar.style.width = `${width}%`;

    const countLabel = document.createElement('div');
    countLabel.className = 'cluster-count';
    countLabel.textContent = `${item.count || 0}`;

    barWrapper.appendChild(bar);
    row.appendChild(label);
    row.appendChild(barWrapper);
    row.appendChild(countLabel);
    clusterTrendChart.appendChild(row);
  });
}

function normalizeClusterResult(result) {
  if (!result) return [];
  if (typeof result === 'string') {
    try {
      return JSON.parse(result);
    } catch (err) {
      return [];
    }
  }
  return Array.isArray(result) ? result : [];
}

function getConnectedOrgLabel(status) {
  if (status?.activeOrg) {
    return `Connected to ${status.activeOrg}`;
  }
  if (status?.org62Authorized) return 'Connected to org62';
  if (status?.orgcsAuthorized) return 'Connected to orgcs';
  return 'Not connected to org62/orgcs';
}

function getOrgStatusIcon(orgStatus) {
  if (!orgStatus) {
    return { icon: '⚠️', label: 'unknown', className: 'unknown' };
  }
  if (orgStatus.authorized && orgStatus.tabOpen) {
    return { icon: '🟢', label: `${orgStatus.org} online`, className: 'online' };
  }
  if (orgStatus.authorized && !orgStatus.tabOpen) {
    return { icon: '🟡', label: `${orgStatus.org} auth only`, className: 'authenticated' };
  }
  return { icon: '🔴', label: `${orgStatus.org} offline`, className: 'offline' };
}

function setOrgStatusDisplay(summaryElement, orgStatus) {
  const statusInfo = getOrgStatusIcon(orgStatus);
  if (!summaryElement) return;

  summaryElement.className = `dashboard-status org-status-pill ${statusInfo.className}`;
  summaryElement.innerHTML = `
    <span class="status-icon">${statusInfo.icon}</span>
    <span class="status-label">${statusInfo.label}</span>
  `;
}

function getStatusIcon(status) {
  if (status?.activeOrg) {
    return { icon: '🔗', label: 'Salesforce connected', className: 'connected' };
  }
  if (status?.org62Status?.authorized || status?.orgcsStatus?.authorized) {
    return { icon: '✅', label: 'Salesforce authorized', className: 'online' };
  }
  return { icon: '⚠️', label: 'No Salesforce session', className: 'offline' };
}

function updateAuthStatusDisplay(status, latencyMs) {
  if (!status) return;
  lastAuthStatus = status;
  const statusInfo = getStatusIcon(status);
  statusSummary.className = `dashboard-status status-pill ${statusInfo.className}`;
  statusSummary.innerHTML = `
    <span class="status-icon">${statusInfo.icon}</span>
    <span class="status-label">${statusInfo.label}</span>
  `;
  setOrgStatusDisplay(org62StatusSummary, status.org62Status);
  setOrgStatusDisplay(orgcsStatusSummary, status.orgcsStatus);
  statusLatency.textContent = `Latency: ${latencyMs != null ? `${latencyMs} ms` : '—'}`;
}

function openDetailsDrawer(title, contentHtml) {
  console.log('[dashboard] openDetailsDrawer', title);
  drawerTitle.textContent = title;
  drawerContent.innerHTML = contentHtml;
  drawerOverlay.classList.add('visible');
  detailDrawer.classList.add('visible');
  detailDrawer.setAttribute('aria-hidden', 'false');

  const reloadButton = drawerContent.querySelector('.drawer-action-reload');
  if (reloadButton) {
    reloadButton.addEventListener('click', (event) => {
      event.preventDefault();
      refreshData();
    });
  }

  const closeButton = drawerContent.querySelector('.drawer-action-close');
  if (closeButton) {
    closeButton.addEventListener('click', (event) => {
      event.preventDefault();
      closeDetailsDrawer();
    });
  }

  wireDrawerRows();
}

function wireDrawerRows() {
  // Attach row-click drill-down handlers inside the drawer. Extracted so panels
  // that re-render drawer content after load (e.g. the risk KPI) can re-wire.
  const rowElements = drawerContent.querySelectorAll('.drawer-row');
  rowElements.forEach((row) => {
    row.addEventListener('click', () => {
      const index = Number(row.dataset.index);
      const record = lastQueryRecords[index];
      if (!record) return;
      const detailPanel = drawerContent.querySelector('#drawerRecordDetail');
      if (detailPanel) {
        detailPanel.innerHTML = renderRecordDetails(record);
      }
    });
  });
}

function closeDetailsDrawer() {
  drawerOverlay.classList.remove('visible');
  detailDrawer.classList.remove('visible');
  detailDrawer.setAttribute('aria-hidden', 'true');
}

function renderDrawerRecords(title, records, meta) {
  const queryLabel = meta?.queryName ? `${meta.queryName.replace(/([A-Z])/g, ' $1').trim()}` : 'Current query';
  if (!records || !records.length) {
    return `
      <div class="drawer-section">
        <p>No results are available yet. Run a query to populate the dashboard first.</p>
      </div>
    `;
  }

  const fields = Object.keys(records[0]);
  const rows = records.slice(0, 10).map((record, index) => {
    const rowValues = fields.map((field) => `<td>${formatValue(record[field])}</td>`).join('');
    return `<tr class="drawer-row" data-index="${index}">${rowValues}</tr>`;
  }).join('');

  return `
    <div class="drawer-section">
      <p class="drawer-text">Showing details for <strong>${title}</strong>. Use row selection for record drill-down.</p>
      <div class="drawer-action-group">
        <button type="button" class="primary drawer-action-reload">Re-run current query</button>
        <button type="button" class="secondary drawer-action-close">Close</button>
      </div>
    </div>
    <div class="drawer-section">
      <div class="drawer-table-wrap">
        <table class="drawer-table">
          <thead><tr>${fields.map((field) => `<th>${field}</th>`).join('')}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
    <div class="drawer-section drawer-detail-panel" id="drawerRecordDetail">
      <p>Select a row to inspect details here.</p>
    </div>
  `;
}

function renderRecordDetails(record) {
  return `
    <div class="detail-summary">
      ${Object.entries(record).map(([key, value]) => `
        <div class="detail-line"><span class="detail-key">${key}</span><span class="detail-value">${formatValue(value)}</span></div>
      `).join('')}
    </div>
  `;
}

function renderQueryResult(records) {
  dashboardTableBody.innerHTML = '';

  if (!records || !Array.isArray(records) || records.length === 0) {
    const row = document.createElement('tr');
    row.innerHTML = '<td colspan="5">No results available.</td>';
    dashboardTableBody.appendChild(row);
    return;
  }

  const fields = Object.keys(records[0]);
  dashboardTableHeader.innerHTML = `<tr>${fields.map(field => `<th>${field}</th>`).join('')}</tr>`;

  records.slice(0, 20).forEach((record, index) => {
    const row = document.createElement('tr');
    row.innerHTML = fields.map(field => `<td>${formatValue(record[field])}</td>`).join('');
    row.classList.add('dashboard-row');
    row.dataset.index = index;
    row.addEventListener('click', () => {
      const detailHtml = renderRecordDetails(record);
      openDetailsDrawer(`Row ${index + 1} details`, detailHtml);
    });
    dashboardTableBody.appendChild(row);
  });
}

function getSampleClusterCases() {
  return [
    {
      Id: '5001A00001Example1',
      Subject: 'Authentication failed when connecting to Agentforce API',
      Description: 'Customer cannot sign in, OAuth token refresh errors appear in logs during Agentforce sync.'
    },
    {
      Id: '5001A00001Example2',
      Subject: 'Data Cloud sync lag causes case processing delay',
      Description: 'Large payloads are timing out; case comments are not being ingested into Data Cloud analytics.'
    },
    {
      Id: '5001A00001Example3',
      Subject: 'Agent failures after update release',
      Description: 'Multiple agents are failing with retry loops and internal server errors after the deployment.'
    },
    {
      Id: '5001A00001Example4',
      Subject: 'Latency complaints from active accounts',
      Description: 'Customers report slow dashboard load times and delayed case updates across Data Cloud.'
    },
    {
      Id: '5001A00001Example5',
      Subject: 'Access denied when opening Agentforce cases',
      Description: 'Users receive permission errors for case detail pages and cannot escalate high-priority issues.'
    }
  ];
}

function runIssueClustering() {
  const apiKey = globalClaudeApiKeyInput.value.trim();
  if (!apiKey) {
    issueClusterOutput.textContent = 'Enter Claude API key to run clustering.';
    return;
  }

  issueClustersButton.disabled = true;
  issueClustersButton.textContent = 'Clustering...';
  issueClusterOutput.textContent = 'Sending data to Claude for issue theme clustering...';

  const cases = getSampleClusterCases();
  chrome.runtime.sendMessage({ type: 'clusterIssues', apiKey, cases }, (response) => {
    issueClustersButton.disabled = false;
    issueClustersButton.textContent = 'Run issue clustering';

    if (response?.error) {
      issueClusterOutput.textContent = `Error: ${response.error}`;
      clusterTrendChart.textContent = 'Unable to render cluster trend.';
      return;
    }

    const clusters = normalizeClusterResult(response.result);
    issueClusterOutput.textContent = formatValue(clusters);
    renderClusterTrendChart(clusters);
  });
}

function runQuery(soql, org) {
  // Promise wrapper around the background runQuery message.
  // `org` (optional) pins the query to a specific org (e.g. 'org62' for the
  // Renewal_Risk_Assessment__c object, which only exists there). When omitted
  // the background falls back to the auto-detected active org.
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'runQuery', query: soql, org }, (response) => {
      if (response?.error) {
        reject(new Error(response.error));
        return;
      }
      resolve(response?.result?.records || []);
    });
  });
}

function finishRefresh(records, meta, startTime) {
  const latencyMs = Math.round(performance.now() - startTime);
  statusLatency.textContent = `Latency: ${latencyMs} ms`;
  lastQueryRecords = records;
  lastQueryMeta = meta;
  renderQueryResult(records);
  updateRefreshTime();
}

function failRefresh(error, startTime) {
  const latencyMs = Math.round(performance.now() - startTime);
  statusLatency.textContent = `Latency: ${latencyMs} ms`;
  dashboardTableBody.innerHTML = `<tr><td colspan="5">Query error: ${error.message}</td></tr>`;
  lastQueryRecords = [];
  lastQueryMeta = null;
}

async function refreshRedAccounts(orgName, tabName, topN, startTime) {
  // Two-step Red Accounts flow:
  //   1. Collect AccountIds of matching cases on the active org.
  //   2. Look up red-account status on the orgcs Red_Account__x external object,
  //      batched across IN(...) chunks so no account IDs are dropped.
  console.log('[dashboard] refreshRedAccounts step 1', { orgName, tabName });

  const caseRecords = await runQuery(buildAccountIdsQuery(orgName, tabName), orgName);
  const accountIds = [...new Set(
    caseRecords.map((record) => record.AccountId).filter(Boolean)
  )];

  if (!accountIds.length) {
    finishRefresh([], { queryName: 'redAccounts', orgName }, startTime);
    return;
  }

  console.log('[dashboard] refreshRedAccounts step 2', { accountIdCount: accountIds.length });
  // Red_Account__x lives on orgcs; batch the IN(...) lookups and merge.
  const redRecords = await runBatchedInQuery(accountIds, 'orgcs', (idList) => `SELECT Red_Account__c, Name__c, Days_Red__c, Issue__c, DisplayUrl
FROM Red_Account__x
WHERE Red_Account__c IN (${idList})`);
  // Global top-N by Days_Red__c desc after merging batches.
  redRecords.sort((a, b) => (b.Days_Red__c || 0) - (a.Days_Red__c || 0));
  finishRefresh(redRecords.slice(0, topN), { queryName: 'redAccounts', orgName }, startTime);
}

// Guards against multiple overlapping "open tab + poll for login" loops.
let awaitingLogin = false;

function openOrgTabs(orgs) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'openOrgTabs', orgs }, (response) => {
      resolve(response || {});
    });
  });
}

function ensureOrgTabsAndRetry(orgs, attempts = 20) {
  // Ask the background to open the given org tab(s), then poll the connection
  // test until a session becomes authorized (user finished logging in) and
  // re-run refreshData. Bounded so it stops if the user never logs in.
  if (awaitingLogin) return;
  awaitingLogin = true;

  openOrgTabs(orgs).then(() => {
    let remaining = attempts;
    const poll = () => {
      chrome.runtime.sendMessage({ type: 'runConnectionTest' }, (status) => {
        if (status && !status.error) {
          updateAuthStatusDisplay(status);
        }
        if (status && chooseAuthorizedOrgName(status)) {
          awaitingLogin = false;
          refreshData();
          return;
        }
        remaining -= 1;
        if (remaining <= 0) {
          awaitingLogin = false;
          dashboardTableBody.innerHTML = '<tr><td colspan="5">Still no session. Log in to org62 / orgcs, then click Refresh data.</td></tr>';
          return;
        }
        setTimeout(poll, 3000);
      });
    };
    setTimeout(poll, 3000);
  });
}

function refreshData() {
  const startTime = performance.now();

  const orgName = chooseAuthorizedOrgName(lastAuthStatus);
  if (!orgName) {
    // No authenticated org — open both org tabs so the user can log in, then
    // retry automatically once a session appears.
    dashboardTableBody.innerHTML = '<tr><td colspan="5">No authenticated org. Opening org62 / orgcs — log in, then this will retry automatically…</td></tr>';
    ensureOrgTabsAndRetry(['org62', 'orgcs']);
    return;
  }

  const scope = getSelectedScope();
  const tabName = getSelectedTabName();
  const topN = getSelectedLimit();
  const timeRange = getSelectedTimeRange();
  updatePanelSummary(topN, timeRange);
  setLoadingState(true);

  // Refresh the whole KPI strip (risk + case counts). Each card reacts to the
  // same tab / scope / time-window selection.
  refreshKpiStrip();

  if (scope === 'redAccounts') {
    refreshRedAccounts(orgName, tabName, topN, startTime).catch((error) => {
      console.error('[dashboard] refreshRedAccounts error', error);
      failRefresh(error, startTime);
    });
    return;
  }

  const soql = buildQuery(orgName, scope, topN, timeRange);
  console.log('[dashboard] refreshData', { orgName, scope, topN, timeRange, soqlPreview: soql.slice(0, 120) });

  runQuery(soql)
    .then((records) => finishRefresh(records, { queryName: scope, orgName }, startTime))
    .catch((error) => {
      console.error('[dashboard] refreshData error', error);
      failRefresh(error, startTime);
    });
}

function setupEventHandlers() {
  testConnectionButton.addEventListener('click', () => {
    console.log('[dashboard] testConnection clicked');
    const startTime = performance.now();
    chrome.runtime.sendMessage({ type: 'runConnectionTest' }, (response) => {
      const latencyMs = Math.round(performance.now() - startTime);
      console.log('[dashboard] runConnectionTest response', response, 'latencyMs', latencyMs);
      updateAuthStatusDisplay(response || {}, latencyMs);
      updateRefreshTime();
    });
  });

  refreshDataButton.addEventListener('click', () => {
    console.log('[dashboard] refreshData clicked');
    // Manual refresh should bypass the load-once caches and re-pull.
    riskCaseAccountCache.clear();
    redAccountIdCache.clear();
    refreshData();
  });

  globalClaudeApiKeyInput.addEventListener('input', () => {
    const key = globalClaudeApiKeyInput.value.trim();
    saveClaudeKey(key);
  });

  issueClustersButton.addEventListener('click', () => {
    console.log('[dashboard] issueClusters clicked');
    runIssueClustering();
  });

  const detailButtons = document.querySelectorAll('.view-details-button');
  detailButtons.forEach((button) => {
    button.addEventListener('click', () => {
      const detailKey = button.dataset.detail;
      console.log('[dashboard] detail button clicked', detailKey);

      // Total Risk Accounts has its own org62 two-step drill-down.
      if (detailKey === 'Total Risk Accounts') {
        showRiskDetails();
        return;
      }

      // Case-level KPI cards each run their own top-N drill-down query.
      if (CASE_KPI_REGISTRY[detailKey]) {
        showCaseKpiDetails(detailKey);
        return;
      }

      const records = lastQueryRecords.length ? lastQueryRecords : [];
      const contentHtml = records.length
        ? renderDrawerRecords(detailKey, records, lastQueryMeta)
        : `
            <div class="drawer-section">
              <p class="drawer-text">No query results are loaded yet. Run a query first, then retry this drill-down panel.</p>
              <div class="drawer-action-group">
                <button type="button" class="primary drawer-action-reload">Run current query</button>
                <button type="button" class="secondary drawer-action-close">Close</button>
              </div>
            </div>
          `;
      openDetailsDrawer(detailKey, contentHtml);
    });
  });

  themeToggle.addEventListener('click', () => {
    document.body.classList.toggle('dark-mode');
    updateThemeToggleLabel();
  });

  drawerClose.addEventListener('click', () => {
    console.log('[dashboard] drawerClose clicked');
    closeDetailsDrawer();
  });

  drawerOverlay.addEventListener('click', () => {
    closeDetailsDrawer();
  });

  tabButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] tab clicked', button.dataset.tab);
      tabButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });

  scopeButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] scope clicked', button.dataset.scope);
      scopeButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });

  timeRangeSelect?.addEventListener('change', () => {
    console.log('[dashboard] time range changed', timeRangeSelect.value);
    refreshData();
  });

  topButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] top button clicked', button.dataset.limit);
      topButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });
}

function updateThemeToggleLabel() {
  const isDark = document.body.classList.contains('dark-mode');
  themeToggle.textContent = isDark ? '☀️ Light mode' : '🌙 Dark mode';
}

window.addEventListener('DOMContentLoaded', () => {
  console.log('[dashboard] DOMContentLoaded');
  setupEventHandlers();
  loadSavedClaudeKey();
  updateThemeToggleLabel();
  chrome.runtime.sendMessage({ type: 'getAuthStatus' }, (response) => {
    console.log('[dashboard] getAuthStatus response', response);
    if (response) {
      updateAuthStatusDisplay(response);
      // If a session is already authorized, load data immediately so the KPI
      // strip and table populate without waiting for a manual refresh.
      if (chooseAuthorizedOrgName(response)) {
        refreshData();
      }
    }
  });
  updateRefreshTime();
});
